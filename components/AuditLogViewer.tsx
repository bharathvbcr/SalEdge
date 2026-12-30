import React, { useMemo, useState } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { AuditLog } from '../types.ts';
import { api } from '../utils/api.ts';
import { isRestorableEntityType, parseAuditSnapshot } from '../utils/auditRestore.ts';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';

interface InspectedSnapshot {
    log: AuditLog;
    rawSnapshot: string | null;
    parsedData: Record<string, unknown> | null;
    parseError: string | null;
    loading: boolean;
    fetchError: string | null;
    restoreError: string | null;
}

export const AuditLogViewer: React.FC = () => {
    const {
        auditLogs,
        transactions,
        purchases,
        expenses,
        paymentVouchers,
        restoreFromAuditSnapshot,
    } = useAppData();
    const { userRole } = useAuth();
    const isAdmin = userRole === 'admin';

    const [inspected, setInspected] = useState<InspectedSnapshot | null>(null);
    const [restoringId, setRestoringId] = useState<string | null>(null);

    const existingIdsByType = useMemo(() => ({
        Transaction: new Set(transactions.map(t => t.id)),
        Purchase: new Set(purchases.map(p => p.id)),
        Expense: new Set(expenses.map(e => e.id)),
        PaymentVoucher: new Set(paymentVouchers.map(v => v.id)),
    }), [transactions, purchases, expenses, paymentVouchers]);

    const isRecordAlreadyPresent = (log: AuditLog): boolean => {
        if (!isRestorableEntityType(log.entityType)) return false;
        return existingIdsByType[log.entityType].has(log.entityId);
    };

    const canInspectOrRestore = (log: AuditLog): boolean => {
        if (!isAdmin) return false;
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
        if (!isAdmin || isRecordAlreadyPresent(log)) return;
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

    if (auditLogs.length === 0) {
        return <p className="text-sm text-text-muted">No audit entries yet. Deletes, cancellations, and critical actions are logged here.</p>;
    }

    const actionBadgeClass = (action: AuditLog['action']) => {
        switch (action) {
            case 'DELETE':
                return 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300';
            case 'CANCEL':
                return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
            case 'RESTORE':
                return 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300';
            case 'STOCK_REVERSAL':
                return 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300';
            default:
                return 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300';
        }
    };

    return (
        <>
            <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table className="w-full text-sm text-left">
                    <thead className="bg-bg-tertiary text-text-muted font-semibold sticky top-0 z-10">
                        <tr>
                            <th className="p-2">Date</th>
                            <th className="p-2">Action</th>
                            <th className="p-2">Entity</th>
                            <th className="p-2">User</th>
                            <th className="p-2">Details</th>
                            {isAdmin && <th className="p-2 text-right">Recovery</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {auditLogs.map(log => {
                            const restorable = canInspectOrRestore(log);
                            const alreadyExists = restorable && isRecordAlreadyPresent(log);
                            return (
                                <tr key={log.id} className="border-b border-border-color">
                                    <td className="p-2 whitespace-nowrap text-text-muted">
                                        {new Date(log.date).toLocaleString('en-IN')}
                                    </td>
                                    <td className="p-2">
                                        <span className={`px-2 py-0.5 rounded text-xs font-bold ${actionBadgeClass(log.action)}`}>
                                            {log.action}
                                        </span>
                                    </td>
                                    <td className="p-2 whitespace-nowrap">
                                        {log.entityType} <span className="font-mono text-xs">{log.entityId}</span>
                                    </td>
                                    <td className="p-2 capitalize">
                                        {log.username ? `${log.username} (${log.userRole})` : log.userRole}
                                    </td>
                                    <td className="p-2 text-text-secondary max-w-xs truncate" title={log.details}>
                                        {log.details}
                                    </td>
                                    {isAdmin && (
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
                                    )}
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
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
                        {isAdmin && (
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
        </>
    );
};
