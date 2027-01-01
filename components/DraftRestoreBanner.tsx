import React from 'react';
import { IconAlertTriangle } from './icons.tsx';

export interface DraftRestoreBannerProps {
    savedAt: string | null;
    isStale?: boolean;
    staleReason?: string;
    onRestore: () => void;
    onDiscard: () => void;
    className?: string;
}

function formatDraftTimestamp(iso: string | null): string {
    if (!iso) return 'earlier in this session';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return 'earlier in this session';
    const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) {
        const mins = Math.round(diffSec / 60);
        return `${mins} min${mins === 1 ? '' : 's'} ago`;
    }
    return new Date(ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

export const DraftRestoreBanner: React.FC<DraftRestoreBannerProps> = ({
    savedAt,
    isStale = false,
    staleReason,
    onRestore,
    onDiscard,
    className = '',
}) => {
    const timeLabel = formatDraftTimestamp(savedAt);

    return (
        <div
            role="status"
            aria-live="polite"
            className={`rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${
                isStale
                    ? 'bg-status-red-bg/80 border-red-300 dark:border-red-800 text-status-red-text'
                    : 'bg-status-yellow-bg border-amber-300 dark:border-amber-700 text-status-yellow-text'
            } ${className}`}
        >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                <div className="min-w-0">
                    <p className="text-sm font-bold leading-snug">
                        {isStale ? 'Older unsaved draft found' : 'Unsaved draft found'}
                        <span className="font-normal opacity-90"> · saved {timeLabel}</span>
                    </p>
                    <p className="text-xs mt-0.5 opacity-90">
                        {isStale
                            ? (staleReason || 'This record was updated after the draft was saved. Restoring will overwrite newer values.')
                            : 'Restore your previous entries from this session or discard the draft to start clean.'}
                    </p>
                </div>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
                <button
                    type="button"
                    onClick={onDiscard}
                    className="btn-secondary btn-sm"
                >
                    Discard Draft
                </button>
                <button
                    type="button"
                    onClick={onRestore}
                    className="btn-primary btn-sm"
                >
                    Restore Draft
                </button>
            </div>
        </div>
    );
};
