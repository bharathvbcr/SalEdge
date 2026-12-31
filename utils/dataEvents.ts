import { getActiveWorkspaceId, getToken, notifyWorkspaceChanged } from './api.ts';

type VersionListener = (versions: Record<string, number>) => void;

const listeners = new Set<VersionListener>();
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];

let activeController: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let running = false;

function scheduleReconnect(): void {
    if (!running || listeners.size === 0 || reconnectTimer) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (running && listeners.size > 0) {
            void connect();
        }
    }, delay);
}

function dispatchFrame(rawFrame: string): void {
    const lines = rawFrame.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
        }
    }
    if (dataLines.length === 0) return;

    try {
        const parsed = JSON.parse(dataLines.join('\n')) as {
            versions?: Record<string, number>;
            reset?: boolean;
            workspace?: string;
        };
        if (parsed?.reset || (parsed?.workspace && parsed.workspace !== getActiveWorkspaceId())) {
            // The books were replaced as a whole: local versions no longer apply.
            notifyWorkspaceChanged();
            return;
        }
        if (!parsed?.versions || typeof parsed.versions !== 'object') return;
        for (const listener of [...listeners]) {
            listener(parsed.versions);
        }
    } catch {
        // Ignore malformed frames
    }
}

async function connect(): Promise<void> {
    if (!running || listeners.size === 0) return;
    if (typeof window === 'undefined' || typeof fetch === 'undefined' || document.hidden) return;

    const token = getToken();
    if (!token) {
        scheduleReconnect();
        return;
    }

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    try {
        const res = await fetch('/api/data/events', {
            method: 'GET',
            headers: {
                Accept: 'text/event-stream',
                Authorization: `Bearer ${token}`,
            },
            cache: 'no-store',
            signal: controller.signal,
        });

        if (res.status === 401 || res.status === 403) {
            // Do not hammer the server with an invalid/expired token.
            return;
        }

        if (!res.ok || !res.body) {
            scheduleReconnect();
            return;
        }

        reconnectAttempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (running && !controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let sepIndex = buffer.indexOf('\n\n');
            while (sepIndex !== -1) {
                const frame = buffer.slice(0, sepIndex);
                buffer = buffer.slice(sepIndex + 2);
                dispatchFrame(frame);
                sepIndex = buffer.indexOf('\n\n');
            }
        }
    } catch {
        if (controller.signal.aborted) return;
    } finally {
        if (activeController === controller) {
            activeController = null;
        }
    }

    if (running && listeners.size > 0) {
        scheduleReconnect();
    }
}

// Browsers allow about six HTTP/1.1 connections per host across all tabs, so
// hidden tabs give theirs up; the first event after reconnecting resyncs them.
function handleVisibilityChange(): void {
    if (document.hidden) {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        activeController?.abort();
        activeController = null;
    } else if (running && !activeController && !reconnectTimer) {
        reconnectAttempt = 0;
        void connect();
    }
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
}

/**
 * Subscribe to server-sent collection version broadcasts (`GET /api/data/events`).
 * A single shared connection is maintained while at least one subscriber is active.
 */
export function subscribeDataVersionEvents(listener: VersionListener): () => void {
    listeners.add(listener);
    if (!running) {
        running = true;
        reconnectAttempt = 0;
        void connect();
    }

    return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
            running = false;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            activeController?.abort();
            activeController = null;
        }
    };
}
