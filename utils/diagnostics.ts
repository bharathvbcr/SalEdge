import { getOutboxActiveUser, getOutboxMetadata, OutboxEntryMetadata } from './offlineOutbox.ts';
import type { HealthInfo, NetworkInfo } from './api.ts';

const SENSITIVE_KEY_PATTERN = /(token|jwt|secret|password|passwd|authorization|cookie|apikey|api_key|credential|private.?key|session|rawpayload|value)/i;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function sanitizeString(input: string): string {
    return input
        .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
        .replace(JWT_PATTERN, '[REDACTED_JWT]');
}

export function sanitizeDiagnosticsValue(input: unknown, depth = 0): unknown {
    if (depth > 8) return '[TRUNCATED]';
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') return sanitizeString(input);
    if (typeof input === 'number' || typeof input === 'boolean') return input;

    if (Array.isArray(input)) {
        return input.slice(0, 100).map(item => sanitizeDiagnosticsValue(item, depth + 1));
    }

    if (typeof input === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
            if (SENSITIVE_KEY_PATTERN.test(k)) {
                out[k] = '[REDACTED]';
            } else {
                out[k] = sanitizeDiagnosticsValue(v, depth + 1);
            }
        }
        return out;
    }

    return String(input);
}

export interface DiagnosticsBundle {
    schemaVersion: 1;
    generatedAt: string;
    app: {
        name: string;
        origin: string;
        activePage?: string;
        userRole?: string | null;
    };
    environment: {
        online: boolean;
        userAgent: string;
        language: string;
        viewport?: { width: number; height: number };
    };
    probes: {
        health: { ok: boolean; latencyMs?: number; data?: HealthInfo; error?: string };
        networkInfo: { ok: boolean; latencyMs?: number; data?: NetworkInfo; error?: string };
    };
    outbox: {
        pendingCount: number;
        totalBytes: number;
        maxTotalBytes: number;
        entries: OutboxEntryMetadata[];
    };
    errorReport?: {
        name: string;
        message: string;
        stack?: string;
        componentStack?: string;
    };
}

export interface BuildDiagnosticsOptions {
    activePage?: string;
    userRole?: string | null;
    userId?: number | null;
    healthProbe?: { ok: boolean; latencyMs?: number; data?: HealthInfo; error?: string };
    networkProbe?: { ok: boolean; latencyMs?: number; data?: NetworkInfo; error?: string };
    error?: Error | null;
    componentStack?: string | null;
    fetchHealth?: () => Promise<HealthInfo>;
    fetchNetworkInfo?: () => Promise<NetworkInfo>;
}

async function runProbe<T>(
    fn?: () => Promise<T>,
    fallbackUrl?: string,
): Promise<{ ok: boolean; latencyMs?: number; data?: T; error?: string }> {
    const start = Date.now();
    try {
        if (fn) {
            const data = await fn();
            return { ok: true, latencyMs: Date.now() - start, data };
        }
        if (fallbackUrl && typeof fetch !== 'undefined') {
            const res = await fetch(fallbackUrl, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) {
                return { ok: false, latencyMs: Date.now() - start, error: `HTTP ${res.status}` };
            }
            const data = (await res.json()) as T;
            return { ok: true, latencyMs: Date.now() - start, data };
        }
        return { ok: false, error: 'Probe unavailable' };
    } catch (err) {
        return {
            ok: false,
            latencyMs: Date.now() - start,
            error: sanitizeString(err instanceof Error ? err.message : 'Request failed'),
        };
    }
}

export async function buildDiagnosticsBundle(options: BuildDiagnosticsOptions = {}): Promise<DiagnosticsBundle> {
    const userId = options.userId !== undefined ? options.userId : getOutboxActiveUser();
    const [outboxMeta, healthResult, networkResult] = await Promise.all([
        getOutboxMetadata(userId).catch(() => ({
            count: 0,
            totalBytes: 0,
            maxTotalBytes: 0,
            entries: [] as OutboxEntryMetadata[],
        })),
        options.healthProbe
            ? Promise.resolve(options.healthProbe)
            : runProbe<HealthInfo>(options.fetchHealth, '/api/health'),
        options.networkProbe
            ? Promise.resolve(options.networkProbe)
            : runProbe<NetworkInfo>(options.fetchNetworkInfo),
    ]);

    const bundle: DiagnosticsBundle = {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        app: {
            name: 'SalEdge',
            origin: typeof window !== 'undefined' ? window.location.origin : 'node',
            activePage: options.activePage,
            userRole: options.userRole ?? null,
        },
        environment: {
            online: typeof navigator !== 'undefined' ? navigator.onLine : true,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
            language: typeof navigator !== 'undefined' ? navigator.language : 'en',
            viewport: typeof window !== 'undefined'
                ? { width: window.innerWidth, height: window.innerHeight }
                : undefined,
        },
        probes: {
            health: healthResult,
            networkInfo: networkResult,
        },
        outbox: {
            pendingCount: outboxMeta.count,
            totalBytes: outboxMeta.totalBytes,
            maxTotalBytes: outboxMeta.maxTotalBytes,
            entries: outboxMeta.entries,
        },
    };

    if (options.error) {
        bundle.errorReport = {
            name: sanitizeString(options.error.name || 'Error'),
            message: sanitizeString(options.error.message || 'Unknown error'),
            stack: options.error.stack ? sanitizeString(options.error.stack).slice(0, 2000) : undefined,
            componentStack: options.componentStack
                ? sanitizeString(options.componentStack).slice(0, 2000)
                : undefined,
        };
    }

    return sanitizeDiagnosticsValue(bundle) as DiagnosticsBundle;
}

export async function downloadDiagnosticsBundle(options: BuildDiagnosticsOptions = {}): Promise<DiagnosticsBundle> {
    const bundle = await buildDiagnosticsBundle(options);
    if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
        const json = JSON.stringify(bundle, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const link = document.createElement('a');
        link.href = url;
        link.download = `saledge-diagnostics-${stamp}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return bundle;
}
