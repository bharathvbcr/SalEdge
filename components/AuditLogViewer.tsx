import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type AuditVerifyResult } from '../utils/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { AuditLog } from '../types.ts';
import { isRestorableEntityType, parseAuditSnapshot, toAuditLog } from '../utils/auditRestore.ts';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';

const PAGE_SIZE = 50;

interface InspectedSnapshot {
    log: AuditLog;
    rawSnapshot: string | null;
    parsedData: Record<string, unknown> | null;
    parseError: string | null;
    loading: boolean;
    fetchError: string | null;
    restoreError: string | null;
}

function getActionBadgeClass(action: string): string {
    if (action === 'CANCEL') return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
    if (action === 'RESTORE') return 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300';
    if (action.includes('DELETE') || action.includes('RESET') || action.includes('FAILED')) {
        return 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300';
    }
    if (action.includes('STOCK_REVERSAL') || action.includes('SECRET') || action.includes('PASSWORD')) {
        return 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300';
    }
    if (action.includes('EXPORT') || action.includes('BACKUP')) {
        return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300';
    }
    return 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300';
}

export const AuditLogViewer: React.FC = () => {
    const { userRole } = useAuth();
    const { addToast } = useToast();
    const { transactions, purchases, expenses, paymentVouchers, restoreFromAuditSnapshot } = useAppData();

    const [entries, setEntries] = useState<AuditLog[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(0);
    const [sourceFilter, setSourceFilter] = useState<'' | 'server' | 'client'>('');
    const [searchInput, setSearchInput] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const [verifying, setVerifying] = useState(false);
    const [verifyResult, setVerifyResult] = useState<AuditVerifyResult | null>(null);
    const [exporting, setExporting] = useState<'csv' | 'jsonl' | null>(null);

    const [inspected, setInspected] = useState<InspectedSnapshot | null>(null);
    const [restoringId, setRestoringId] = useState<string | null>(null);

    const existingIdsByType = useMemo(() => ({
        Transaction: new Set(transactions.map(t => t.id)),
        Purchase: new Set(purchases.map(p => p.id)),
        Expense: new Set(expenses.map(e => e.id)),
        PaymentVoucher: new Set(paymentVouchers.map(v => v.id)),
    }), [transactions, purchases, expenses, paymentVouchers]);

    const fetchPage = useCallback(async (pageIdx: number, source: '' | 'server' | 'client', search: string) => {
        setLoading(true);
        setError(null);
        try {
            const res = await api.getAuditLogs({
                limit: PAGE_SIZE,
                offset: pageIdx * PAGE_SIZE,
                source: source || undefined,
                search: search || undefined,
            });
            setEntries(res.entries.map(toAuditLog));
            setTotal(res.total);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load audit log');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (userRole !== 'admin') return;
        void fetchPage(page, sourceFilter, searchQuery);
    }, [userRole, page, sourceFilter, searchQuery, fetchPage]);

    if (userRole !== 'admin') {
        return null;
    }

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const rangeStart = total === 0 ? 0 : page * PAGE_SIZE + 1;
    const rangeEnd = Math.min((page + 1) * PAGE_SIZE, total);

    const isRecordAlreadyPresent = (log: AuditLog): boolean => {
        if (!isRestorableEntityType(log.entityType)) return false;
        return existingIdsByType[log.entityType].has(log.entityId);
    };

    const canInspectOrRestore = (log: AuditLog): boolean => {
        if (log.action !== 'DELETE') return false;
        if (!isRestorableEntityType(log.entityType)) return false;
        return Boolean(log.hasSnapshot || log.snapshot);
    };

    const fetchSnapshotForLog = async (log: AuditLog): Promise<string | null> => {
        if (log.id.startsWith('SRV-')) {
            const res = await api.getAuditLogSnapshot(log.id);
            return res.snapshot ?? null;
        }
        return log.snapshot ?? null;
    };

    const handleInspect = async (log: AuditLog) => {
        setInspected({
            log,
            rawSnapshot: log.snapshot ?? null,
            parsedData: null,
            parseError: null,
            loading: true,
            fetchError: null,
            restoreError: null,
        });

        try {
            const raw = await fetchSnapshotForLog(log);
            const parsed = parseAuditSnapshot(raw);
            if (parsed.ok) {
                setInspected({
                    log,
                    rawSnapshot: raw,
                    parsedData: parsed.data,
                    parseError: null,
                    loading: false,
                    fetchError: null,
                    restoreError: null,
                });
            } else {
                const errMsg = (parsed as { ok: false; error: string }).error;
                setInspected({
                    log,
                    rawSnapshot: raw,
                    parsedData: null,
                    parseError: errMsg,
                    loading: false,
                    fetchError: null,
                    restoreError: null,
                });
            }
        } catch (err) {
            setInspected({
                log,
                rawSnapshot: null,
                parsedData: null,
                parseError: null,
                loading: false,
                fetchError: err instanceof Error ? err.message : 'Failed to load snapshot from server.',
                restoreError: null,
            });
        }
    };

    const handleQuickRestore = async (log: AuditLog) => {
        if (isRecordAlreadyPresent(log)) return;
        setRestoringId(log.id);
        try {
            const raw = await fetchSnapshotForLog(log);
            if (!raw) {
                await handleInspect(log);
                return;
            }
            const result = restoreFromAuditSnapshot(log, raw);
            if (!result.ok) {
                const parsed = parseAuditSnapshot(raw);
                setInspected({
                    log,
                    rawSnapshot: raw,
                    parsedData: parsed.ok ? parsed.data : null,
                    parseError: parsed.ok ? null : (parsed as { ok: false; error: string }).error,
                    loading: false,
                    fetchError: null,
                    restoreError: result.error || 'Failed to restore record.',
                });
            }
        } catch (err) {
            setInspected({
                log,
                rawSnapshot: null,
                parsedData: null,
                parseError: null,
                loading: false,
                fetchError: err instanceof Error ? err.message : 'Failed to load snapshot from server.',
                restoreError: null,
            });
        } finally {
            setRestoringId(null);
        }
    };

    const handleModalRestore = () => {
        if (!inspected || !inspected.rawSnapshot || inspected.parseError) return;
        const result = restoreFromAuditSnapshot(inspected.log, inspected.rawSnapshot);
        if (result.ok) {
            setInspected(null);
        } else {
            setInspected(prev => prev ? { ...prev, restoreError: result.error || 'Restore blocked.' } : null);
        }
    };

    const handleSearchSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        setPage(0);
        setSearchQuery(searchInput.trim());
    };

    const handleSourceChange = (next: '' | 'server' | 'client') => {
        setSourceFilter(next);
        setPage(0);
    };

    const handleVerifyChain = async () => {
        setVerifying(true);
        try {
            const result = await api.verifyAuditLogs();
            setVerifyResult(result);
            if (result.valid) {
                addToast(`Audit chain verified (${result.checkedCount} chained entries intact).`, 'success');
            } else {
                addToast(
                    result.firstBrokenId !== null
                        ? `Integrity failure detected at entry #${result.firstBrokenId}!`
                        : 'Integrity failure detected in audit log!',
                    'error',
                );
            }
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to verify audit chain.', 'error');
        } finally {
            setVerifying(false);
        }
    };

    const handleExport = async (format: 'csv' | 'jsonl') => {
        setExporting(format);
        try {
            const { blob, filename } = await api.exportAuditLogs(format, {
                source: sourceFilter || undefined,
                search: searchQuery || undefined,
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            addToast(`Exported audit log as ${format.toUpperCase()}.`, 'success');
            void fetchPage(page, sourceFilter, searchQuery);
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Export failed.', 'error');
        } finally {
            setExporting(null);
        }
    };

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-2">
                    <input
                        type="text"
                        value={searchInput}
                        onChange={e => setSearchInput(e.target.value)}
                        placeholder="Filter by user, action, details..."
                        className="form-input !w-48 text-sm !py-1.5 !px-3"
                    />
                    <select
                        value={sourceFilter}
                        onChange={e => handleSourceChange(e.target.value as '' | 'server' | 'client')}
                        className="form-input !w-auto text-sm !py-1.5 !px-2.5"
                        aria-label="Filter by audit source"
                    >
                        <option value="">All Sources</option>
                        <option value="server">Server</option>
                        <option value="client">Client</option>
                    </select>
                    <button type="submit" className="btn-secondary btn-sm">
                        Filter
                    </button>
                </form>

                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={handleVerifyChain}
                        disabled={verifying}
                        className="btn-primary btn-sm"
                    >
                        {verifying ? 'Verifying...' : 'Verify Chain'}
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExport('csv')}
                        disabled={exporting !== null}
                        className="btn-secondary btn-sm"
                    >
                        {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExport('jsonl')}
                        disabled={exporting !== null}
                        className="btn-secondary btn-sm"
                    >
                        {exporting === 'jsonl' ? 'Exporting...' : 'Export JSONL'}
                    </button>
                </div>
            </div>

            {verifyResult && (
                <div
                    className={`p-3 rounded-lg border text-sm flex flex-wrap items-center justify-between gap-2 ${
                        verifyResult.valid
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                            : 'bg-red-500/10 border-red-500/30 text-red-400'
                    }`}
                >
                    <div className="flex items-center gap-2 font-medium">
                        <span
                            className={`inline-block px-2 py-0.5 rounded text-xs font-bold ${
                                verifyResult.valid
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-red-600 text-white'
                            }`}
                        >
                            {verifyResult.valid ? 'VERIFIED' : 'TAMPERED'}
                        </span>
                        <span>
                            {verifyResult.valid
                                ? `${verifyResult.checkedCount} chained entries verified${verifyResult.legacyCount > 0 ? ` (${verifyResult.legacyCount} pre-migration legacy)` : ''}`
                                : verifyResult.firstBrokenId !== null
                                    ? `Chain broken at entry #${verifyResult.firstBrokenId} after checking ${verifyResult.checkedCount} entries`
                                    : 'Audit log append-only triggers missing or integrity check failed'}
                        </span>
                    </div>
                    {verifyResult.headHash && (
                        <span className="font-mono text-xs opacity-90" title={verifyResult.headHash}>
                            Head: {verifyResult.headHash.slice(0, 16)}…
                        </span>
                    )}
                </div>
            )}

            {error && (
                <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-600 dark:text-red-300">
                    {error}
                </div>
            )}

            {!loading && entries.length === 0 ? (
                <p className="text-sm text-text-muted">No audit entries match the current filter.</p>
            ) : (
                <div className="overflow-x-auto max-h-96 overflow-y-auto border border-border-color rounded-lg">
                    <table className="w-full text-sm text-left">
                        <thead className="bg-bg-tertiary text-text-muted font-semibold sticky top-0">
                            <tr>
                                <th className="p-2">Date</th>
                                <th className="p-2">Source</th>
                                <th className="p-2">Action</th>
                                <th className="p-2">Entity</th>
                                <th className="p-2">User</th>
                                <th className="p-2">Details</th>
                                <th className="p-2 text-right">Recovery</th>
                            </tr>
                        </thead>
                        <tbody>
                            {entries.map(log => {
                                const restorable = canInspectOrRestore(log);
                                const alreadyExists = restorable && isRecordAlreadyPresent(log);
                                return (
                                <tr key={log.id} className="border-b border-border-color last:border-b-0">
                                    <td className="p-2 whitespace-nowrap text-text-muted">
                                        {new Date(log.date).toLocaleString('en-IN')}
                                    </td>
                                    <td className="p-2 whitespace-nowrap">
                                        <span
                                            className={`px-2 py-0.5 rounded text-xs font-semibold uppercase ${
                                                log.source === 'client'
                                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                                    : 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-200'
                                            }`}
                                        >
                                            {log.source || 'server'}
                                        </span>
                                    </td>
                                    <td className="p-2 whitespace-nowrap">
                                        <span className={`px-2 py-0.5 rounded text-xs font-bold ${getActionBadgeClass(log.action)}`}>
                                            {log.action}
                                        </span>
                                    </td>
                                    <td className="p-2 whitespace-nowrap">
                                        {log.entityType || '—'}{' '}
                                        {log.entityId && <span className="font-mono text-xs text-text-muted">{log.entityId}</span>}
                                    </td>
                                    <td className="p-2 whitespace-nowrap">
                                        <span className="font-medium text-text-primary">{log.username || 'unknown'}</span>{' '}
                                        <span className="text-xs text-text-muted capitalize">({log.userRole})</span>
                                    </td>
                                    <td className="p-2 text-text-secondary max-w-xs truncate" title={log.details || ''}>
                                        {log.details || '—'}
                                    </td>
                                    <td className="p-2 text-right whitespace-nowrap">
                                        {restorable ? (
                                            <div className="inline-flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    onClick={() => void handleInspect(log)}
                                                    className="btn-secondary btn-sm text-xs px-2 py-1"
                                                >
                                                    Inspect
                                                </button>
                                                {alreadyExists ? (
                                                    <span className="px-2 py-1 rounded text-xs font-semibold bg-bg-tertiary text-text-muted" title="A record with this ID already exists in live data">
                                                        Restored
                                                    </span>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        onClick={() => void handleQuickRestore(log)}
                                                        disabled={restoringId === log.id}
                                                        className="btn-success btn-sm text-xs px-2 py-1 disabled:opacity-50"
                                                    >
                                                        {restoringId === log.id ? 'Restoring...' : 'Restore'}
                                                    </button>
                                                )}
                                            </div>
                                        ) : (
                                            <span className="text-xs text-text-muted">—</span>
                                        )}
                                    </td>
                                </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            <div className="flex items-center justify-between text-xs text-text-muted pt-1">
                <span>
                    {loading
                        ? 'Loading audit log...'
                        : `Showing ${rangeStart}–${rangeEnd} of ${total} entr${total === 1 ? 'y' : 'ies'}`}
                </span>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => setPage(p => Math.max(0, p - 1))}
                        disabled={page === 0 || loading}
                        className="btn-secondary btn-sm disabled:opacity-40"
                    >
                        Previous
                    </button>
                    <span>
                        Page {page + 1} of {totalPages}
                    </span>
                    <button
                        type="button"
                        onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                        disabled={page + 1 >= totalPages || loading}
                        className="btn-secondary btn-sm disabled:opacity-40"
                    >
                        Next
                    </button>
                </div>
            </div>

            {inspected && (
                <Modal
                    onClose={() => setInspected(null)}
                    size="lg"
                    ariaLabel="Audit Snapshot Preview"
                >
                    <ModalHeader
                        title={`Audit Snapshot — ${inspected.log.entityType} ${inspected.log.entityId}`}
                        onClose={() => setInspected(null)}
                    />
                    <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs bg-bg-tertiary p-3 rounded-lg">
                            <div>
                                <span className="text-text-muted font-semibold">Audit ID:</span>{' '}
                                <span className="font-mono text-text-primary">{inspected.log.id}</span>
                            </div>
                            <div>
                                <span className="text-text-muted font-semibold">Deleted At:</span>{' '}
                                <span className="text-text-primary">{new Date(inspected.log.date).toLocaleString('en-IN')}</span>
                            </div>
                            <div>
                                <span className="text-text-muted font-semibold">Actor:</span>{' '}
                                <span className="text-text-primary capitalize">
                                    {inspected.log.username ? `${inspected.log.username} (${inspected.log.userRole})` : inspected.log.userRole}
                                </span>
                            </div>
                            <div>
                                <span className="text-text-muted font-semibold">Entity:</span>{' '}
                                <span className="text-text-primary">{inspected.log.entityType}</span>
                            </div>
                            <div className="sm:col-span-2">
                                <span className="text-text-muted font-semibold">Details:</span>{' '}
                                <span className="text-text-secondary">{inspected.log.details}</span>
                            </div>
                        </div>

                        {inspected.loading && (
                            <p className="text-sm text-text-muted py-6 text-center">Loading snapshot from server...</p>
                        )}

                        {inspected.fetchError && (
                            <div className="p-3 rounded-lg bg-status-red-bg text-status-red-text text-sm">
                                {inspected.fetchError}
                            </div>
                        )}

                        {inspected.parseError && (
                            <div className="p-3 rounded-lg bg-status-red-bg text-status-red-text text-sm">
                                <p className="font-bold">Snapshot Cannot Be Restored</p>
                                <p className="mt-1">{inspected.parseError}</p>
                            </div>
                        )}

                        {inspected.restoreError && (
                            <div className="p-3 rounded-lg bg-status-red-bg text-status-red-text text-sm">
                                <p className="font-bold">Restore Blocked</p>
                                <p className="mt-1">{inspected.restoreError}</p>
                            </div>
                        )}

                        {!inspected.loading && inspected.parsedData && (
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wide text-text-muted mb-2">
                                    Saved JSON Snapshot
                                </p>
                                <pre className="p-3 rounded-lg bg-bg-tertiary border border-border-color text-xs font-mono text-text-primary overflow-x-auto max-h-80 whitespace-pre-wrap break-words">
                                    {JSON.stringify(inspected.parsedData, null, 2)}
                                </pre>
                            </div>
                        )}

                        {!inspected.loading && !inspected.parsedData && inspected.rawSnapshot && (
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wide text-text-muted mb-2">
                                    Raw Stored Payload
                                </p>
                                <pre className="p-3 rounded-lg bg-bg-tertiary border border-border-color text-xs font-mono text-text-muted overflow-x-auto max-h-60 whitespace-pre-wrap break-words">
                                    {inspected.rawSnapshot}
                                </pre>
                            </div>
                        )}
                    </div>
                    <ModalFooter>
                        <button type="button" onClick={() => setInspected(null)} className="btn-secondary">
                            Close
                        </button>
                        {(
                            <button
                                type="button"
                                onClick={handleModalRestore}
                                disabled={
                                    inspected.loading ||
                                    !inspected.parsedData ||
                                    Boolean(inspected.parseError) ||
                                    isRecordAlreadyPresent(inspected.log)
                                }
                                className="btn-success disabled:opacity-50"
                            >
                                {isRecordAlreadyPresent(inspected.log) ? 'Already Restored' : 'Restore Record'}
                            </button>
                        )}
                    </ModalFooter>
                </Modal>
            )}
        </div>
    );
};
