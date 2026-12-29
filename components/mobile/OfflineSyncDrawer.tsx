import React from 'react';
import { MAX_OFFLINE_STOCK_QUEUE, PendingOfflineStockItem } from '../../utils/offlineDraftStore.ts';
import { IconAlertTriangle, IconTrash, IconX } from '../icons.tsx';

interface OfflineSyncDrawerProps {
    items: PendingOfflineStockItem[];
    isOnline: boolean;
    isSyncing: boolean;
    currencySymbol: string;
    onSyncAll: () => void;
    onRetryItem: (item: PendingOfflineStockItem) => void;
    onRemoveItem: (id: string) => void;
    onClearAll: () => void;
    onClose: () => void;
}

export const OfflineSyncDrawer: React.FC<OfflineSyncDrawerProps> = ({
    items,
    isOnline,
    isSyncing,
    currencySymbol,
    onSyncAll,
    onRetryItem,
    onRemoveItem,
    onClearAll,
    onClose,
}) => {
    const conflictCount = items.filter(i => i.status === 'conflict').length;
    const failedCount = items.filter(i => i.status === 'failed').length;
    const pendingCount = items.filter(i => i.status === 'pending').length;

    return (
        <section
            aria-label="Offline sync queue"
            className="bg-bg-secondary border border-border-color rounded-xl p-4 space-y-3 shadow-sm"
        >
            <div className="flex items-start justify-between gap-2">
                <div>
                    <h2 className="text-sm font-bold text-text-primary flex items-center gap-2">
                        Offline Sync Queue
                        <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-bg-tertiary text-text-secondary">
                            {items.length}/{MAX_OFFLINE_STOCK_QUEUE}
                        </span>
                    </h2>
                    <p className="text-xs text-text-muted mt-0.5">
                        {pendingCount} pending
                        {conflictCount > 0 ? ` · ${conflictCount} duplicate conflict${conflictCount === 1 ? '' : 's'}` : ''}
                        {failedCount > 0 ? ` · ${failedCount} failed` : ''}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    className="btn-icon p-1.5"
                    aria-label="Close sync queue drawer"
                >
                    <IconX className="h-4 w-4" />
                </button>
            </div>

            {items.length === 0 ? (
                <p className="text-xs text-text-muted py-2">
                    No queued offline inventory entries. Entries added while offline appear here until synced.
                </p>
            ) : (
                <>
                    <div className="flex flex-wrap gap-2">
                        <button
                            type="button"
                            onClick={onSyncAll}
                            disabled={!isOnline || isSyncing}
                            className="btn-primary btn-sm flex-1"
                        >
                            {isSyncing ? 'Syncing…' : isOnline ? 'Sync now' : 'Waiting for connection'}
                        </button>
                        <button
                            type="button"
                            onClick={onClearAll}
                            disabled={isSyncing}
                            className="btn-secondary btn-sm"
                        >
                            Clear queue
                        </button>
                    </div>

                    <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5">
                        {items.map(item => {
                            const statusBadge =
                                item.status === 'conflict'
                                    ? { label: 'Duplicate conflict', className: 'bg-status-yellow-bg text-status-yellow-text' }
                                    : item.status === 'failed'
                                        ? { label: 'Sync failed', className: 'bg-status-red-bg text-status-red-text' }
                                        : { label: 'Pending', className: 'bg-bg-tertiary text-text-secondary' };

                            return (
                                <div
                                    key={item.id}
                                    className="rounded-lg border border-border-color bg-bg-tertiary/60 p-3 space-y-2"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="text-sm font-semibold text-text-primary truncate">
                                                {item.productName}
                                            </p>
                                            <p className="text-xs font-mono text-text-secondary truncate">
                                                SN: {item.serialNumber}
                                                {item.batchNumber ? ` · Batch: ${item.batchNumber}` : ''}
                                            </p>
                                            <p className="text-[11px] text-text-muted mt-0.5">
                                                Cost {currencySymbol}{item.purchasePrice.toLocaleString()} · MRP {currencySymbol}{item.mrp.toLocaleString()}
                                            </p>
                                        </div>
                                        <span className={`text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full flex-shrink-0 ${statusBadge.className}`}>
                                            {statusBadge.label}
                                        </span>
                                    </div>

                                    {item.errorMessage && (
                                        <p
                                            role="alert"
                                            className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md px-2.5 py-1.5 flex items-start gap-1.5"
                                        >
                                            <IconAlertTriangle className="h-3.5 w-3.5 flex-shrink-0 mt-0.5" />
                                            <span>{item.errorMessage}</span>
                                        </p>
                                    )}

                                    <div className="flex items-center justify-end gap-2">
                                        <button
                                            type="button"
                                            onClick={() => onRetryItem(item)}
                                            disabled={!isOnline || isSyncing}
                                            className="btn-secondary btn-sm text-xs py-1 px-2.5"
                                        >
                                            Retry
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => onRemoveItem(item.id)}
                                            disabled={isSyncing}
                                            className="btn-icon text-status-red-text p-1.5"
                                            aria-label={`Remove queued serial ${item.serialNumber}`}
                                        >
                                            <IconTrash className="h-4 w-4" />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </>
            )}
        </section>
    );
};
