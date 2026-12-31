import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { useAuth } from './AuthContext.tsx';
import { useToast } from './ToastContext.tsx';
import { api, ApiError } from '../utils/api.ts';
import {
    clearUserOutbox,
    dispatchOutboxReconciled,
    getCollectionLabel,
    getOutboxConfig,
    listUserOutbox,
    mergeOfflineValue,
    OutboxConflict,
    OutboxEntry,
    removeOutboxEntry,
    replayOutboxEntries,
    subscribeOutboxChanges,
} from '../utils/offlineOutbox.ts';

interface OfflineOutboxContextType {
    entries: OutboxEntry[];
    pendingCount: number;
    totalBytes: number;
    maxTotalBytes: number;
    isOnline: boolean;
    isSyncing: boolean;
    conflicts: OutboxConflict[];
    conflictModalOpen: boolean;
    lastSyncError: string | null;
    lastSyncAt: number | null;
    openConflictModal: () => void;
    closeConflictModal: () => void;
    refreshOutbox: () => Promise<void>;
    syncAll: () => Promise<{ synced: number; conflicts: number; failed: number }>;
    resolveConflict: (key: string, resolution: 'keep_server' | 'apply_local') => Promise<void>;
    discardEntry: (key: string) => Promise<void>;
    discardAll: () => Promise<void>;
}

const OfflineOutboxContext = createContext<OfflineOutboxContextType | undefined>(undefined);

function broadcastSyncedVersion(key: string, version: number): void {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
        const ch = new BroadcastChannel('bsms-data-sync');
        ch.postMessage({ key, version, tabId: 'outbox-replay' });
        ch.close();
    } catch {
        // Ignore broadcast errors
    }
}

export const OfflineOutboxProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { user } = useAuth();
    const { addToast } = useToast();
    const [entries, setEntries] = useState<OutboxEntry[]>([]);
    const [conflicts, setConflicts] = useState<OutboxConflict[]>([]);
    const [conflictModalOpen, setConflictModalOpen] = useState(false);
    const [isOnline, setIsOnline] = useState<boolean>(
        typeof navigator !== 'undefined' ? navigator.onLine : true,
    );
    const [isSyncing, setIsSyncing] = useState(false);
    const [lastSyncError, setLastSyncError] = useState<string | null>(null);
    const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);

    const userId = user?.id ?? null;

    const refreshOutbox = useCallback(async () => {
        if (userId === null) {
            setEntries([]);
            setConflicts([]);
            return;
        }
        try {
            const list = await listUserOutbox(userId);
            setEntries(list);
            const activeKeys = new Set(list.map(e => e.key));
            setConflicts(prev => prev.filter(c => activeKeys.has(c.entry.key)));
        } catch {
            // Keep current list if IndexedDB read fails transiently
        }
    }, [userId]);

    useEffect(() => {
        void refreshOutbox();
        return subscribeOutboxChanges(() => {
            void refreshOutbox();
        });
    }, [refreshOutbox]);

    useEffect(() => {
        const handleOnline = () => setIsOnline(true);
        const handleOffline = () => setIsOnline(false);
        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);
        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, []);

    const syncAll = useCallback(async () => {
        if (userId === null || isSyncing) {
            return { synced: 0, conflicts: 0, failed: 0 };
        }
        setIsSyncing(true);
        setLastSyncError(null);
        try {
            const summary = await replayOutboxEntries({
                userId,
                // Base version 0 means the key did not exist, which is an unversioned create.
                putData: (key, value, version) => api.putData(key, value, version || undefined),
            });

            for (const synced of summary.syncedResults) {
                dispatchOutboxReconciled({
                    key: synced.key,
                    data: synced.value,
                    version: synced.version,
                });
                broadcastSyncedVersion(synced.key, synced.version);
            }

            if (summary.syncedKeys.length > 0) {
                setIsOnline(true);
                setLastSyncAt(Date.now());
            }

            setConflicts(summary.conflicts);
            if (summary.conflicts.length > 0) {
                setConflictModalOpen(true);
                addToast(
                    `${summary.conflicts.length} queued change(s) need conflict review before saving.`,
                    'warning',
                );
            } else if (summary.failed.length > 0) {
                setIsOnline(false);
                setLastSyncError(summary.failed[0].error);
                addToast(
                    `Could not reach server to sync ${summary.failed.length} pending change(s).`,
                    'error',
                );
            } else if (summary.syncedKeys.length > 0) {
                addToast(
                    `Synced ${summary.syncedKeys.length} pending change(s) to the server.`,
                    'success',
                );
            }

            await refreshOutbox();
            return {
                synced: summary.syncedKeys.length,
                conflicts: summary.conflicts.length,
                failed: summary.failed.length,
            };
        } finally {
            setIsSyncing(false);
        }
    }, [userId, isSyncing, addToast, refreshOutbox]);

    const resolveConflict = useCallback(
        async (key: string, resolution: 'keep_server' | 'apply_local') => {
            if (userId === null) return;
            const conflict = conflicts.find(c => c.entry.key === key);
            if (!conflict) return;

            if (resolution === 'keep_server') {
                await removeOutboxEntry(userId, key);
                try {
                    const fresh = await api.refetchData(key);
                    if (fresh) {
                        dispatchOutboxReconciled({
                            key,
                            data: fresh.data,
                            version: fresh.version,
                            discardLocal: true,
                        });
                        broadcastSyncedVersion(key, fresh.version);
                    } else if (conflict.serverData !== undefined && conflict.serverVersion !== undefined) {
                        dispatchOutboxReconciled({
                            key,
                            data: conflict.serverData,
                            version: conflict.serverVersion,
                            discardLocal: true,
                        });
                    }
                } catch {
                    // Best-effort refresh
                }
                setConflicts(prev => prev.filter(c => c.entry.key !== key));
                await refreshOutbox();
                addToast(`Kept latest server data for ${getCollectionLabel(key)}.`, 'info');
                return;
            }

            // Explicit user confirmation to reapply local changes on top of the current server version
            try {
                const merged = mergeOfflineValue(conflict.serverData, conflict.entry.value);
                const result = await api.putData(key, merged, conflict.serverVersion);
                await removeOutboxEntry(userId, key);
                dispatchOutboxReconciled({
                    key,
                    data: merged,
                    version: result.version,
                    discardLocal: true,
                });
                broadcastSyncedVersion(key, result.version);
                setConflicts(prev => prev.filter(c => c.entry.key !== key));
                setLastSyncAt(Date.now());
                await refreshOutbox();
                addToast(`Applied your local changes for ${getCollectionLabel(key)}.`, 'success');
            } catch (err) {
                if (err instanceof ApiError && err.status === 409) {
                    setConflicts(prev =>
                        prev.map(c =>
                            c.entry.key === key
                                ? {
                                    ...c,
                                    serverVersion: err.conflictVersion,
                                    serverData: err.conflictData,
                                    message: err.message || 'Server version advanced again. Please review.',
                                }
                                : c,
                        ),
                    );
                    addToast(`Server updated ${getCollectionLabel(key)} again. Please review.`, 'warning');
                } else {
                    const msg = err instanceof Error ? err.message : 'Failed to apply local changes';
                    setLastSyncError(msg);
                    addToast(msg, 'error');
                }
            }
        },
        [userId, conflicts, addToast, refreshOutbox],
    );

    /** Put the server copy back on screen, else the next edit would save the discarded one. */
    const reloadFromServer = useCallback(async (keys: string[]) => {
        await Promise.all(keys.map(async key => {
            try {
                const fresh = await api.refetchData(key);
                if (fresh) dispatchOutboxReconciled({ key, data: fresh.data, version: fresh.version, discardLocal: true });
            } catch { /* still offline: local state stays until the next reload */ }
        }));
    }, []);

    const discardEntry = useCallback(
        async (key: string) => {
            if (userId === null) return;
            await removeOutboxEntry(userId, key);
            setConflicts(prev => prev.filter(c => c.entry.key !== key));
            await refreshOutbox();
            await reloadFromServer([key]);
            addToast(`Discarded pending offline edit for ${getCollectionLabel(key)}.`, 'info');
        },
        [userId, addToast, refreshOutbox, reloadFromServer],
    );

    const discardAll = useCallback(async () => {
        if (userId === null) return;
        const keys = (await listUserOutbox(userId)).map(e => e.key);
        await clearUserOutbox(userId);
        setConflicts([]);
        setConflictModalOpen(false);
        setLastSyncError(null);
        await refreshOutbox();
        await reloadFromServer(keys);
        addToast('Cleared all pending offline edits.', 'info');
    }, [userId, addToast, refreshOutbox, reloadFromServer]);

    const totalBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    const maxTotalBytes = getOutboxConfig().maxTotalBytes;

    return (
        <OfflineOutboxContext.Provider
            value={{
                entries,
                pendingCount: entries.length,
                totalBytes,
                maxTotalBytes,
                isOnline,
                isSyncing,
                conflicts,
                conflictModalOpen,
                lastSyncError,
                lastSyncAt,
                openConflictModal: () => setConflictModalOpen(true),
                closeConflictModal: () => setConflictModalOpen(false),
                refreshOutbox,
                syncAll,
                resolveConflict,
                discardEntry,
                discardAll,
            }}
        >
            {children}
        </OfflineOutboxContext.Provider>
    );
};

export function useOfflineOutbox(): OfflineOutboxContextType {
    const ctx = useContext(OfflineOutboxContext);
    if (!ctx) {
        throw new Error('useOfflineOutbox must be used within an OfflineOutboxProvider');
    }
    return ctx;
}
