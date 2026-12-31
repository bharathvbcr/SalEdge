import React, { useState } from 'react';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';
import { useOfflineOutbox } from '../context/OfflineOutboxContext.tsx';
import { formatBytes, getCollectionLabel } from '../utils/offlineOutbox.ts';
import { IconAlertTriangle } from './icons.tsx';

function describeCollectionSummary(data: unknown): string {
    if (Array.isArray(data)) {
        return `${data.length} record${data.length === 1 ? '' : 's'}`;
    }
    if (data && typeof data === 'object') {
        const keys = Object.keys(data as Record<string, unknown>);
        return `${keys.length} field${keys.length === 1 ? '' : 's'}`;
    }
    if (data === undefined || data === null) {
        return 'Unavailable';
    }
    return typeof data;
}

export const OutboxConflictModal: React.FC = () => {
    const {
        conflicts,
        conflictModalOpen,
        closeConflictModal,
        resolveConflict,
    } = useOfflineOutbox();
    const [busyKey, setBusyKey] = useState<string | null>(null);

    if (!conflictModalOpen || conflicts.length === 0) {
        return null;
    }

    const handleResolve = async (key: string, choice: 'keep_server' | 'apply_local') => {
        setBusyKey(key);
        try {
            await resolveConflict(key, choice);
        } finally {
            setBusyKey(null);
        }
    };

    return (
        <Modal
            onClose={closeConflictModal}
            size="lg"
            ariaLabel="Resolve offline sync conflicts"
            overlayClassName="!z-[110]"
        >
            <ModalHeader
                title="Sync Conflict Review (HTTP 409)"
                subtitle="Another user updated the server while your edits were queued offline. Choose how to resolve each collection."
                onClose={closeConflictModal}
            />

            <div className="p-4 max-h-[65vh] overflow-y-auto space-y-4">
                {conflicts.map(conflict => {
                    const { entry, serverVersion, serverData, message } = conflict;
                    const isBusy = busyKey === entry.key;

                    return (
                        <div
                            key={entry.key}
                            className="rounded-xl border border-red-200 dark:border-red-800/70 bg-bg-secondary p-4 space-y-3"
                        >
                            <div className="flex items-start gap-3">
                                <div className="mt-0.5 rounded-lg bg-red-100 dark:bg-red-900/40 p-2 text-red-600 dark:text-red-400">
                                    <IconAlertTriangle className="h-5 w-5" />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <h3 className="font-bold text-text-primary">
                                        {getCollectionLabel(entry.key)}
                                    </h3>
                                    <p className="text-xs text-text-secondary mt-0.5">{message}</p>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                <div className="rounded-lg border border-border-color bg-bg-tertiary/60 p-3 space-y-1">
                                    <p className="font-semibold text-text-primary">Your Offline Outbox</p>
                                    <p className="text-text-secondary">
                                        Base version: <span className="font-mono font-semibold">{entry.baseVersion ?? 'new'}</span>
                                    </p>
                                    <p className="text-text-secondary">
                                        Contents: <span className="font-medium">{describeCollectionSummary(entry.value)}</span> ({formatBytes(entry.sizeBytes)})
                                    </p>
                                    <p className="text-text-muted">
                                        Queued: {new Date(entry.timestamp).toLocaleString()}
                                    </p>
                                </div>

                                <div className="rounded-lg border border-border-color bg-bg-tertiary/60 p-3 space-y-1">
                                    <p className="font-semibold text-text-primary">Current Server State</p>
                                    <p className="text-text-secondary">
                                        Server version: <span className="font-mono font-semibold">{serverVersion ?? 'unknown'}</span>
                                    </p>
                                    <p className="text-text-secondary">
                                        Contents: <span className="font-medium">{describeCollectionSummary(serverData)}</span>
                                    </p>
                                    <p className="text-text-muted">
                                        Protected from silent overwrite
                                    </p>
                                </div>
                            </div>

                            <div className="flex flex-wrap justify-end gap-2 pt-1">
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleResolve(entry.key, 'keep_server')}
                                    className="btn-secondary text-xs"
                                >
                                    {isBusy ? 'Working…' : 'Keep Server Data'}
                                </button>
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleResolve(entry.key, 'apply_local')}
                                    className="btn-primary text-xs"
                                >
                                    {isBusy ? 'Applying…' : 'Apply My Local Changes'}
                                </button>
                            </div>
                        </div>
                    );
                })}
            </div>

            <ModalFooter>
                <p className="text-xs text-text-muted">
                    Applying your changes keeps records that exist only on the server, but your version replaces any record edited in both places. Unresolved entries stay in your local outbox until you decide.
                </p>
                <button type="button" onClick={closeConflictModal} className="btn-secondary text-sm">
                    Decide Later
                </button>
            </ModalFooter>
        </Modal>
    );
};
