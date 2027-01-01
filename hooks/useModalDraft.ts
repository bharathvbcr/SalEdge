import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConfig } from '../context/ConfigContext.tsx';
import {
    buildModalDraftKey,
    clearModalDraft,
    createDebouncedDraftWriter,
    DEFAULT_MODAL_DRAFT_DEBOUNCE_MS,
    DEFAULT_MODAL_DRAFT_TTL_MS,
    LoadedModalDraft,
    loadModalDraft,
    saveModalDraft,
} from '../utils/modalDraft.ts';

export interface UseModalDraftOptions<T> {
    /** Unique modal identifier (e.g. 'service-job-detail', 'warranty-claim'). */
    modalId: string;
    /** Target record ID, or 'new' when creating a new record. */
    entityId?: string | number | null;
    /** Optional explicit firm ID; defaults to the active workspace firm ID. */
    firmId?: string | null;
    /** Schema version for forward-compatible draft invalidation. */
    schemaVersion?: number;
    /** Current serializable form values to persist when dirty. */
    data: T;
    /** Whether the user has unsaved edits that should be persisted. */
    isDirty: boolean;
    /** Set false when the modal/drawer is closed so drafts are not read or written. */
    enabled?: boolean;
    /** Server record version or fingerprint used to detect stale drafts. */
    recordVersion?: string | number;
    /** Optional server record updatedAt timestamp for stale-draft detection. */
    recordUpdatedAt?: string | number;
    /** Optional runtime validator for restored draft payloads. */
    validate?: (data: unknown) => data is T;
    /** Debounce delay for sessionStorage writes (ms). */
    debounceMs?: number;
    /** Draft expiry duration (ms). */
    ttlMs?: number;
}

export interface UseModalDraftResult<T> {
    draftKey: string;
    hasDraft: boolean;
    savedAt: string | null;
    isStale: boolean;
    staleReason?: string;
    restoreDraft: () => T | null;
    discardDraft: () => void;
    clearDraft: () => void;
}

export function useModalDraft<T>({
    modalId,
    entityId = 'new',
    firmId,
    schemaVersion = 1,
    data,
    isDirty,
    enabled = true,
    recordVersion,
    recordUpdatedAt,
    validate,
    debounceMs = DEFAULT_MODAL_DRAFT_DEBOUNCE_MS,
    ttlMs = DEFAULT_MODAL_DRAFT_TTL_MS,
}: UseModalDraftOptions<T>): UseModalDraftResult<T> {
    const { defaultFirm, config } = useConfig();
    const resolvedFirmId = firmId ?? defaultFirm?.id ?? config.preferences.defaultFirmId ?? config.firms[0]?.id ?? 'default';

    const draftKey = useMemo(
        () => buildModalDraftKey({ firmId: resolvedFirmId, modalId, entityId, schemaVersion }),
        [resolvedFirmId, modalId, entityId, schemaVersion]
    );

    const validateRef = useRef(validate);
    validateRef.current = validate;
    const recordVersionRef = useRef(recordVersion);
    recordVersionRef.current = recordVersion;
    const recordUpdatedAtRef = useRef(recordUpdatedAt);
    recordUpdatedAtRef.current = recordUpdatedAt;

    const [pendingDraft, setPendingDraft] = useState<LoadedModalDraft<T> | null>(null);
    const writerRef = useRef(createDebouncedDraftWriter(debounceMs));
    const dismissedRef = useRef(false);

    // Recreate debounced writer if debounceMs changes.
    useEffect(() => {
        writerRef.current.cancel();
        writerRef.current = createDebouncedDraftWriter(debounceMs);
        return () => writerRef.current.cancel();
    }, [debounceMs]);

    // Check for an existing draft whenever the modal opens or key changes.
    useEffect(() => {
        writerRef.current.cancel();
        dismissedRef.current = false;
        if (!enabled) {
            setPendingDraft(null);
            return;
        }
        const loaded = loadModalDraft<T>(draftKey, {
            schemaVersion,
            currentRecordVersion: recordVersionRef.current,
            currentRecordUpdatedAt: recordUpdatedAtRef.current,
            validate: validateRef.current,
        });
        setPendingDraft(loaded);
    }, [draftKey, enabled, schemaVersion]);

    // Debounce draft writes while dirty, without clobbering an un-restored pending draft.
    useEffect(() => {
        if (!enabled) return;
        if (pendingDraft) return;
        if (!isDirty) {
            writerRef.current.cancel();
            return;
        }
        if (dismissedRef.current) return;

        writerRef.current.schedule(() => {
            saveModalDraft(draftKey, data, {
                schemaVersion,
                ttlMs,
                recordVersion: recordVersionRef.current,
            });
        });
    }, [enabled, pendingDraft, isDirty, draftKey, data, schemaVersion, ttlMs]);

    // Flush any pending debounced write synchronously before tab refresh/unload.
    useEffect(() => {
        if (!enabled || typeof window === 'undefined') return;
        const handleBeforeUnload = () => {
            writerRef.current.flush();
        };
        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => {
            window.removeEventListener('beforeunload', handleBeforeUnload);
        };
    }, [enabled]);

    const clearDraft = useCallback(() => {
        dismissedRef.current = true;
        writerRef.current.cancel();
        clearModalDraft(draftKey);
        setPendingDraft(null);
    }, [draftKey]);

    const discardDraft = useCallback(() => {
        writerRef.current.cancel();
        clearModalDraft(draftKey);
        setPendingDraft(null);
        dismissedRef.current = false;
    }, [draftKey]);

    const restoreDraft = useCallback((): T | null => {
        if (!pendingDraft) return null;
        const restored = pendingDraft.data;
        setPendingDraft(null);
        dismissedRef.current = false;
        return restored;
    }, [pendingDraft]);

    return {
        draftKey,
        hasDraft: Boolean(enabled && pendingDraft),
        savedAt: pendingDraft?.savedAt ?? null,
        isStale: Boolean(pendingDraft?.isStale),
        staleReason: pendingDraft?.staleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    };
}
