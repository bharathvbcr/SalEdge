import React, { useState } from 'react';
import { Page } from '../types.ts';
import { useOfflineOutbox } from '../context/OfflineOutboxContext.tsx';
import { getCollectionLabel } from '../utils/offlineOutbox.ts';
import { IconAlertTriangle, IconCloudOff, IconRefresh } from './icons.tsx';

interface OfflineOutboxBannerProps {
    onNavigate?: (page: Page) => void;
}

export const OfflineOutboxBanner: React.FC<OfflineOutboxBannerProps> = ({ onNavigate }) => {
    const {
        entries,
        pendingCount,
        conflicts,
        isSyncing,
        lastSyncError,
        syncAll,
        openConflictModal,
        discardAll,
    } = useOfflineOutbox();
    const [confirmDiscard, setConfirmDiscard] = useState(false);

    if (pendingCount === 0 && conflicts.length === 0) {
        return null;
    }

    const hasConflicts = conflicts.length > 0;
    const collectionNames = entries.slice(0, 3).map(e => getCollectionLabel(e.key)).join(', ');
    const extraCount = entries.length > 3 ? ` +${entries.length - 3} more` : '';

    return (
        <div
            role="status"
            aria-live="polite"
            data-testid="offline-outbox-banner"
            className={`flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5 text-sm print-hidden ${
                hasConflicts
                    ? 'border-status-red-text/30 bg-status-red-bg text-status-red-text'
                    : 'border-status-yellow-text/30 bg-status-yellow-bg text-status-yellow-text'
            }`}
        >
            {hasConflicts ? (
                <IconAlertTriangle className="h-5 w-5 shrink-0 text-status-red-text" />
            ) : (
                <IconCloudOff className="h-5 w-5 shrink-0 text-status-yellow-text" />
            )}

            <div className="min-w-0 flex-1">
                <span className="font-semibold">
                    {hasConflicts
                        ? `${conflicts.length} offline edit conflict(s) require review before syncing.`
                        : `${pendingCount} unsaved local change${pendingCount === 1 ? '' : 's'} queued in offline outbox.`}
                </span>
                {collectionNames && (
                    <span className="ml-2 text-xs opacity-85">
                        ({collectionNames}{extraCount})
                    </span>
                )}
                {lastSyncError && !hasConflicts && (
                    <span className="ml-2 text-xs underline decoration-dotted">
                        Last error: {lastSyncError}
                    </span>
                )}
            </div>

            <div className="flex flex-wrap items-center gap-2 ml-auto">
                {hasConflicts && (
                    <button
                        type="button"
                        onClick={openConflictModal}
                        className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 transition-colors"
                    >
                        Review Conflicts ({conflicts.length})
                    </button>
                )}

                <button
                    type="button"
                    onClick={() => void syncAll()}
                    disabled={isSyncing}
                    className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60 transition-colors"
                >
                    <IconRefresh className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                    {isSyncing ? 'Syncing…' : 'Sync Pending Changes'}
                </button>

                {onNavigate && (
                    <button
                        type="button"
                        onClick={() => onNavigate('Support')}
                        className="rounded-md border border-current/25 px-2.5 py-1.5 text-xs font-medium hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                    >
                        Diagnostics
                    </button>
                )}

                {!confirmDiscard ? (
                    <button
                        type="button"
                        onClick={() => setConfirmDiscard(true)}
                        disabled={isSyncing}
                        className="rounded-md px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 underline"
                    >
                        Discard
                    </button>
                ) : (
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            onClick={() => {
                                setConfirmDiscard(false);
                                void discardAll();
                            }}
                            className="rounded-md bg-red-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-700"
                        >
                            Confirm Discard
                        </button>
                        <button
                            type="button"
                            onClick={() => setConfirmDiscard(false)}
                            className="rounded-md border border-current/25 px-2 py-1 text-xs"
                        >
                            Cancel
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};
