import React, { useCallback, useEffect, useState } from 'react';
import { Page } from '../types.ts';
import { api, HealthInfo, NetworkInfo } from '../utils/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useOfflineOutbox } from '../context/OfflineOutboxContext.tsx';
import { SHORTCUT_GROUPS } from '../utils/shortcuts.ts';
import { downloadDiagnosticsBundle } from '../utils/diagnostics.ts';
import { formatBytes, getCollectionLabel } from '../utils/offlineOutbox.ts';
import {
    IconAlertTriangle,
    IconCheckCircle,
    IconCloudOff,
    IconDownload,
    IconHelpCircle,
    IconRefresh,
    IconShieldCheck,
    IconTrash,
} from './icons.tsx';

interface ProbeState<T> {
    status: 'idle' | 'loading' | 'ok' | 'error';
    latencyMs?: number;
    data?: T;
    error?: string;
    checkedAt?: number;
}

interface TroubleshootingGuide {
    id: string;
    title: string;
    subtitle: string;
    steps: Array<{ id: string; text: string }>;
}

const TROUBLESHOOTING_GUIDES: TroubleshootingGuide[] = [
    {
        id: 'server-restart',
        title: 'Local Server Restart & Outbox Recovery',
        subtitle: 'Use when saves fail or the app reports the local server is unreachable.',
        steps: [
            { id: 'sr-1', text: 'Confirm SalEdge desktop app or local Node server is running on the shop workstation.' },
            { id: 'sr-2', text: 'Click "Run Connectivity Check" above and verify /api/health returns status "ok" with SQLite storage.' },
            { id: 'sr-3', text: 'If another program occupies port 3001, restart SalEdge so PORT=auto binds the next free port.' },
            { id: 'sr-4', text: 'Click "Sync Pending Changes" to flush your local offline outbox and review any version conflicts.' },
        ],
    },
    {
        id: 'backup-verify',
        title: 'Database Backup & Integrity Verification',
        subtitle: 'Verify SQLite books are safely backed up before end-of-day or system updates.',
        steps: [
            { id: 'bv-1', text: 'Ensure the offline outbox shows 0 pending writes so all recent invoices are committed to SQLite.' },
            { id: 'bv-2', text: 'Open Settings → Data & Backups (Admin) and run an on-demand SQLite backup.' },
            { id: 'bv-3', text: 'Confirm the newest timestamped snapshot appears in data/backups/ (SalEdge retains the latest 10).' },
            { id: 'bv-4', text: 'Download a sanitized Diagnostics JSON bundle before reporting any database or sync issue.' },
        ],
    },
    {
        id: 'lan-pairing',
        title: 'LAN Mobile Companion Pairing',
        subtitle: 'Fix QR pairing or camera scanner connection issues on shop smartphones.',
        steps: [
            { id: 'lp-1', text: 'Confirm the desktop workstation and smartphone are connected to the same shop Wi-Fi router.' },
            { id: 'lp-2', text: 'Check the LAN Host IPs reported by /api/network-info above (avoid 127.0.0.1 for phone access).' },
            { id: 'lp-3', text: 'Verify HTTPS is enabled and accept the local self-signed certificate warning on the phone browser.' },
            { id: 'lp-4', text: 'Allow the SalEdge API/frontend port through your workstation firewall if the phone times out.' },
        ],
    },
];

interface SupportDiagnosticsPageProps {
    onNavigate: (page: Page) => void;
}

export const SupportDiagnosticsPage: React.FC<SupportDiagnosticsPageProps> = ({ onNavigate }) => {
    const { user, userRole } = useAuth();
    const { addToast } = useToast();
    const {
        entries,
        pendingCount,
        totalBytes,
        maxTotalBytes,
        isOnline,
        isSyncing,
        conflicts,
        syncAll,
        openConflictModal,
        discardEntry,
        discardAll,
    } = useOfflineOutbox();

    const [healthProbe, setHealthProbe] = useState<ProbeState<HealthInfo>>({ status: 'idle' });
    const [networkProbe, setNetworkProbe] = useState<ProbeState<NetworkInfo>>({ status: 'idle' });
    const [isDownloading, setIsDownloading] = useState(false);
    const [checkedSteps, setCheckedSteps] = useState<Record<string, boolean>>({});

    const runConnectivityChecks = useCallback(async () => {
        setHealthProbe(prev => ({ ...prev, status: 'loading' }));
        setNetworkProbe(prev => ({ ...prev, status: 'loading' }));

        const healthStart = Date.now();
        const healthPromise = api.getHealth()
            .then(data => {
                setHealthProbe({
                    status: 'ok',
                    latencyMs: Date.now() - healthStart,
                    data,
                    checkedAt: Date.now(),
                });
            })
            .catch(err => {
                setHealthProbe({
                    status: 'error',
                    latencyMs: Date.now() - healthStart,
                    error: err instanceof Error ? err.message : 'Unable to reach /api/health',
                    checkedAt: Date.now(),
                });
            });

        const netStart = Date.now();
        const netPromise = api.getNetworkInfo()
            .then(data => {
                setNetworkProbe({
                    status: 'ok',
                    latencyMs: Date.now() - netStart,
                    data,
                    checkedAt: Date.now(),
                });
            })
            .catch(err => {
                setNetworkProbe({
                    status: 'error',
                    latencyMs: Date.now() - netStart,
                    error: err instanceof Error ? err.message : 'Unable to reach /api/network-info',
                    checkedAt: Date.now(),
                });
            });

        await Promise.all([healthPromise, netPromise]);
    }, []);

    useEffect(() => {
        void runConnectivityChecks();
    }, [runConnectivityChecks]);

    const handleDownloadDiagnostics = async () => {
        setIsDownloading(true);
        try {
            await downloadDiagnosticsBundle({
                activePage: 'Support',
                userRole,
                userId: user?.id ?? null,
                healthProbe:
                    healthProbe.status === 'ok'
                        ? { ok: true, latencyMs: healthProbe.latencyMs, data: healthProbe.data }
                        : healthProbe.status === 'error'
                            ? { ok: false, latencyMs: healthProbe.latencyMs, error: healthProbe.error }
                            : undefined,
                networkProbe:
                    networkProbe.status === 'ok'
                        ? { ok: true, latencyMs: networkProbe.latencyMs, data: networkProbe.data }
                        : networkProbe.status === 'error'
                            ? { ok: false, latencyMs: networkProbe.latencyMs, error: networkProbe.error }
                            : undefined,
                fetchHealth: () => api.getHealth(),
                fetchNetworkInfo: () => api.getNetworkInfo(),
            });
            addToast('Sanitized diagnostics JSON downloaded.', 'success');
        } catch {
            addToast('Could not generate diagnostics bundle.', 'error');
        } finally {
            setIsDownloading(false);
        }
    };

    const toggleStep = (stepId: string) => {
        setCheckedSteps(prev => ({ ...prev, [stepId]: !prev[stepId] }));
    };

    const quotaPercent = maxTotalBytes > 0 ? Math.min(100, Math.round((totalBytes / maxTotalBytes) * 100)) : 0;

    return (
        <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <div className="flex items-start gap-3">
                    <div className="rounded-xl bg-brand-red/10 p-2.5 text-brand-red">
                        <IconHelpCircle className="h-6 w-6" />
                    </div>
                    <div>
                        <h1 className="text-2xl font-bold text-text-primary">Support &amp; Diagnostics</h1>
                        <p className="text-sm text-text-secondary">
                            Inspect live server &amp; LAN health, recover offline edits, and follow guided troubleshooting steps.
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => void runConnectivityChecks()}
                        disabled={healthProbe.status === 'loading' || networkProbe.status === 'loading'}
                        className="btn-secondary inline-flex items-center gap-2 text-sm"
                    >
                        <IconRefresh
                            className={`h-4 w-4 ${
                                healthProbe.status === 'loading' || networkProbe.status === 'loading'
                                    ? 'animate-spin'
                                    : ''
                            }`}
                        />
                        Run Connectivity Check
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleDownloadDiagnostics()}
                        disabled={isDownloading}
                        className="btn-primary inline-flex items-center gap-2 text-sm"
                    >
                        <IconDownload className="h-4 w-4" />
                        {isDownloading ? 'Preparing…' : 'Download Diagnostics JSON'}
                    </button>
                </div>
            </div>

            {/* Live Connectivity & Server Probes */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* /api/health card */}
                <div className="rounded-xl border border-border-color bg-bg-secondary p-5 space-y-3 shadow-sm">
                    <div className="flex items-center justify-between">
                        <div>
                            <h2 className="font-bold text-text-primary">Local Server &amp; SQLite Health</h2>
                            <p className="text-xs text-text-muted font-mono">GET /api/health</p>
                        </div>
                        {healthProbe.status === 'ok' ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-green-bg px-2.5 py-1 text-xs font-semibold text-status-green-text">
                                <IconCheckCircle className="h-3.5 w-3.5" />
                                Healthy
                            </span>
                        ) : healthProbe.status === 'error' ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-red-bg px-2.5 py-1 text-xs font-semibold text-status-red-text">
                                <IconAlertTriangle className="h-3.5 w-3.5" />
                                Unreachable
                            </span>
                        ) : (
                            <span className="rounded-full bg-bg-tertiary px-2.5 py-1 text-xs text-text-muted">
                                Checking…
                            </span>
                        )}
                    </div>

                    {healthProbe.status === 'ok' && healthProbe.data ? (
                        <dl className="grid grid-cols-2 gap-2 text-sm pt-1">
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">Status</dt>
                                <dd className="font-semibold text-text-primary uppercase">{healthProbe.data.status}</dd>
                            </div>
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">Storage Engine</dt>
                                <dd className="font-semibold text-text-primary">{healthProbe.data.storage}</dd>
                            </div>
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">API Port</dt>
                                <dd className="font-mono font-semibold text-text-primary">{healthProbe.data.port}</dd>
                            </div>
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">Latency</dt>
                                <dd className="font-mono font-semibold text-text-primary">{healthProbe.latencyMs ?? 0} ms</dd>
                            </div>
                        </dl>
                    ) : healthProbe.status === 'error' ? (
                        <div className="rounded-lg border border-red-200 dark:border-red-800/60 bg-red-50 dark:bg-red-950/40 p-3 text-xs text-red-800 dark:text-red-300">
                            {healthProbe.error}
                        </div>
                    ) : null}
                </div>

                {/* /api/network-info card */}
                <div className="rounded-xl border border-border-color bg-bg-secondary p-5 space-y-3 shadow-sm">
                    <div className="flex items-center justify-between">
                        <div>
                            <h2 className="font-bold text-text-primary">LAN &amp; Mobile Companion Network</h2>
                            <p className="text-xs text-text-muted font-mono">GET /api/network-info</p>
                        </div>
                        {networkProbe.status === 'ok' ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-green-bg px-2.5 py-1 text-xs font-semibold text-status-green-text">
                                <IconCheckCircle className="h-3.5 w-3.5" />
                                Ready
                            </span>
                        ) : networkProbe.status === 'error' ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-red-bg px-2.5 py-1 text-xs font-semibold text-status-red-text">
                                <IconAlertTriangle className="h-3.5 w-3.5" />
                                Unavailable
                            </span>
                        ) : (
                            <span className="rounded-full bg-bg-tertiary px-2.5 py-1 text-xs text-text-muted">
                                Checking…
                            </span>
                        )}
                    </div>

                    {networkProbe.status === 'ok' && networkProbe.data ? (
                        <dl className="grid grid-cols-2 gap-2 text-sm pt-1">
                            <div className="col-span-2 rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">LAN Host Addresses</dt>
                                <dd className="font-mono text-xs font-semibold text-text-primary mt-0.5 break-all">
                                    {networkProbe.data.lanHosts.length > 0
                                        ? networkProbe.data.lanHosts.join(', ')
                                        : 'No LAN IPv4 address detected'}
                                </dd>
                            </div>
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">Frontend / API Port</dt>
                                <dd className="font-mono font-semibold text-text-primary">
                                    {networkProbe.data.frontendPort} / {networkProbe.data.apiPort}
                                </dd>
                            </div>
                            <div className="rounded-lg bg-bg-tertiary/60 p-2.5">
                                <dt className="text-xs text-text-muted">Protocol &amp; HTTPS</dt>
                                <dd className="font-semibold text-text-primary uppercase">
                                    {networkProbe.data.protocol} ({networkProbe.data.httpsAvailable ? 'TLS Ready' : 'HTTP Only'})
                                </dd>
                            </div>
                        </dl>
                    ) : networkProbe.status === 'error' ? (
                        <div className="rounded-lg border border-red-200 dark:border-red-800/60 bg-red-50 dark:bg-red-950/40 p-3 text-xs text-red-800 dark:text-red-300">
                            {networkProbe.error}
                        </div>
                    ) : null}
                </div>
            </div>

            {/* Offline Outbox Status */}
            <div className="rounded-xl border border-border-color bg-bg-secondary p-5 space-y-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                        <IconCloudOff className={`h-5 w-5 ${pendingCount > 0 ? 'text-amber-500' : 'text-text-muted'}`} />
                        <div>
                            <h2 className="font-bold text-text-primary">Local Offline Write Outbox</h2>
                            <p className="text-xs text-text-secondary">
                                Browser status: <span className="font-semibold">{isOnline ? 'Online' : 'Offline'}</span> · User-scoped IndexedDB queue · Cleared automatically on logout.
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        {conflicts.length > 0 && (
                            <button
                                type="button"
                                onClick={openConflictModal}
                                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
                            >
                                Review Conflicts ({conflicts.length})
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => void syncAll()}
                            disabled={isSyncing || pendingCount === 0}
                            className="btn-primary text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
                        >
                            <IconRefresh className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                            {isSyncing ? 'Syncing…' : `Sync Pending Changes (${pendingCount})`}
                        </button>
                        {pendingCount > 0 && (
                            <button
                                type="button"
                                onClick={() => void discardAll()}
                                disabled={isSyncing}
                                className="btn-secondary text-xs"
                            >
                                Discard All
                            </button>
                        )}
                    </div>
                </div>

                {/* Quota Meter */}
                <div className="space-y-1">
                    <div className="flex justify-between text-xs text-text-muted">
                        <span>Outbox storage usage</span>
                        <span className="font-mono">
                            {formatBytes(totalBytes)} / {formatBytes(maxTotalBytes)} ({quotaPercent}%)
                        </span>
                    </div>
                    <div className="h-2 w-full rounded-full bg-bg-tertiary overflow-hidden">
                        <div
                            className={`h-full rounded-full transition-all ${
                                quotaPercent > 80 ? 'bg-red-500' : quotaPercent > 50 ? 'bg-amber-500' : 'bg-green-500'
                            }`}
                            style={{ width: `${quotaPercent}%` }}
                        />
                    </div>
                </div>

                {entries.length === 0 ? (
                    <div className="rounded-lg border border-border-color bg-bg-tertiary/40 p-4 text-sm text-text-secondary flex items-center gap-2">
                        <IconCheckCircle className="h-4 w-4 text-green-600 dark:text-green-400 shrink-0" />
                        <span>All changes are synced to SQLite. No pending offline writes.</span>
                    </div>
                ) : (
                    <ul className="divide-y divide-border-color rounded-lg border border-border-color overflow-hidden">
                        {entries.map(entry => (
                            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-bg-tertiary/30 text-sm">
                                <div className="min-w-0">
                                    <p className="font-semibold text-text-primary">
                                        {getCollectionLabel(entry.key)}
                                        <span className="ml-2 font-mono text-xs text-text-muted">
                                            base v{entry.baseVersion ?? 'new'} · {formatBytes(entry.sizeBytes)}
                                        </span>
                                    </p>
                                    <p className="text-xs text-text-muted">
                                        Queued {new Date(entry.timestamp).toLocaleString()}
                                        {entry.lastError ? ` · ${entry.lastError}` : ''}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => void discardEntry(entry.key)}
                                    className="btn-icon text-text-muted hover:text-red-600"
                                    title={`Discard pending edit for ${getCollectionLabel(entry.key)}`}
                                    aria-label={`Discard pending edit for ${getCollectionLabel(entry.key)}`}
                                >
                                    <IconTrash className="h-4 w-4" />
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
            </div>

            {/* Guided Troubleshooting Checklists & Keyboard Shortcuts */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                {/* Checklists (2 cols) */}
                <div className="lg:col-span-2 space-y-4">
                    <h2 className="text-lg font-bold text-text-primary">Guided Troubleshooting Checklists</h2>
                    {TROUBLESHOOTING_GUIDES.map(guide => {
                        const completed = guide.steps.filter(s => checkedSteps[s.id]).length;
                        return (
                            <div
                                key={guide.id}
                                className="rounded-xl border border-border-color bg-bg-secondary p-4 space-y-3 shadow-sm"
                            >
                                <div className="flex items-start justify-between gap-2">
                                    <div>
                                        <h3 className="font-bold text-text-primary">{guide.title}</h3>
                                        <p className="text-xs text-text-secondary">{guide.subtitle}</p>
                                    </div>
                                    <span className="text-xs font-mono text-text-muted shrink-0">
                                        {completed}/{guide.steps.length}
                                    </span>
                                </div>
                                <ul className="space-y-2">
                                    {guide.steps.map(step => (
                                        <li key={step.id}>
                                            <label className="flex items-start gap-2.5 cursor-pointer text-sm text-text-secondary hover:text-text-primary">
                                                <input
                                                    type="checkbox"
                                                    checked={!!checkedSteps[step.id]}
                                                    onChange={() => toggleStep(step.id)}
                                                    className="mt-1 rounded border-border-color text-brand-red focus:ring-brand-red"
                                                />
                                                <span className={checkedSteps[step.id] ? 'line-through opacity-65' : ''}>
                                                    {step.text}
                                                </span>
                                            </label>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        );
                    })}
                </div>

                {/* Unified Keyboard Shortcuts & Privacy Note (1 col) */}
                <div className="space-y-4">
                    <h2 className="text-lg font-bold text-text-primary">Keyboard Shortcuts</h2>
                    <div className="rounded-xl border border-border-color bg-bg-secondary p-4 space-y-4 shadow-sm">
                        {SHORTCUT_GROUPS.map(group => (
                            <div key={group.id} className="space-y-2">
                                <h3 className="text-xs font-bold uppercase tracking-wider text-text-muted">
                                    {group.title}
                                </h3>
                                <ul className="space-y-1.5">
                                    {group.shortcuts.map(shortcut => (
                                        <li
                                            key={`${group.id}-${shortcut.keys}`}
                                            className="flex items-center justify-between gap-2 text-sm"
                                        >
                                            <span className="text-text-secondary">{shortcut.description}</span>
                                            <kbd className="font-mono text-xs bg-bg-tertiary border border-border-color px-2 py-0.5 rounded text-text-primary shrink-0">
                                                {shortcut.keys}
                                            </kbd>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        ))}
                    </div>

                    <div className="rounded-xl border border-border-color bg-bg-secondary p-4 space-y-2 shadow-sm">
                        <div className="flex items-center gap-2 text-text-primary font-semibold text-sm">
                            <IconShieldCheck className="h-4 w-4 text-green-600 dark:text-green-400" />
                            <span>Diagnostics Privacy Guarantee</span>
                        </div>
                        <p className="text-xs text-text-secondary leading-relaxed">
                            Exported diagnostics bundles automatically strip JWT tokens, passwords, API secrets, and raw invoice or customer records. Only connectivity probes, error summaries, and outbox metadata are included.
                        </p>
                        <div className="pt-1 flex flex-wrap gap-2">
                            {userRole === 'admin' && (
                                <button
                                    type="button"
                                    onClick={() => onNavigate('Settings')}
                                    className="text-xs font-semibold text-brand-red hover:underline"
                                >
                                    Open Settings &amp; Backups →
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => onNavigate('Mobile')}
                                className="text-xs font-semibold text-brand-red hover:underline"
                            >
                                Open Mobile Companion →
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};
