import { useState, useEffect, useRef, Dispatch, SetStateAction, useCallback, useMemo } from 'react';
import { api, ApiError, PERIOD_LOCKED_EVENT } from '../utils/api.ts';
import type { ConflictItem } from '../utils/dataPatchTypes.ts';
import { subscribeDataVersionEvents } from '../utils/dataEvents.ts';

type ConflictHandler = (message: string) => void;
type SaveErrorHandler = (message: string, key: string) => void;
type SaveRecoveredHandler = () => void;

export interface StorageConflictDialogPayload {
    title: string;
    message: string;
    conflicts?: ConflictItem[];
    isConflict?: boolean;
    onRetry?: () => Promise<void> | void;
}

type ConflictDialogHandler = (payload: StorageConflictDialogPayload) => void;

let globalConflictHandler: ConflictHandler | null = null;
let globalConflictDialogHandler: ConflictDialogHandler | null = null;
let globalSaveErrorHandler: SaveErrorHandler | null = null;
let globalSaveRecoveredHandler: SaveRecoveredHandler | null = null;

export function setStorageConflictHandler(handler: ConflictHandler | null): void {
    globalConflictHandler = handler;
}

export function setStorageConflictDialogHandler(handler: ConflictDialogHandler | null): void {
    globalConflictDialogHandler = handler;
}

export function reportStorageConflict(payload: StorageConflictDialogPayload): void {
    if (globalConflictDialogHandler) {
        globalConflictDialogHandler(payload);
    } else {
        globalConflictHandler?.(payload.message);
    }
}

export function notifyStorageConflict(message = 'Another user saved changes. Reloading latest data…'): void {
    globalConflictHandler?.(message);
}

export function setStorageSaveHandlers(handlers: {
    onError?: SaveErrorHandler | null;
    onRecovered?: SaveRecoveredHandler | null;
}): void {
    globalSaveErrorHandler = handlers.onError ?? null;
    globalSaveRecoveredHandler = handlers.onRecovered ?? null;
}

// ---------------------------------------------------------------------------
// Hydration health: when the boot load fails (server down, network blip), the
// UI would otherwise fall back to seed/demo data SILENTLY and staff record
// real business against fabricated stock. Surface it app-wide instead.
// ---------------------------------------------------------------------------

let globalHydrationHandler: ((failed: boolean) => void) | null = null;
const failedHydrationKeys = new Set<string>();

export function setStorageHydrationHandler(handler: ((failed: boolean) => void) | null): void {
    globalHydrationHandler = handler;
}

function markHydrationFailed(key: string): void {
    if (!failedHydrationKeys.has(key)) {
        failedHydrationKeys.add(key);
        globalHydrationHandler?.(true);
    }
}

function markHydrationRecovered(key: string): void {
    if (failedHydrationKeys.delete(key) && failedHydrationKeys.size === 0) {
        globalHydrationHandler?.(false);
    }
}

// ---------------------------------------------------------------------------
// Cross-tab sync: every successful save broadcasts so sibling tabs/devices on
// the same browser profile pick up the new version without waiting for a
// conflicting write.
// ---------------------------------------------------------------------------

const SYNC_CHANNEL_NAME = 'bsms-data-sync';

interface SyncMessage {
    key: string;
    version: number;
    tabId: string;
}

const tabId = Math.random().toString(36).slice(2);
let syncChannel: BroadcastChannel | null = null;

function getSyncChannel(): BroadcastChannel | null {
    if (typeof BroadcastChannel === 'undefined') return null;
    if (!syncChannel) {
        try {
            syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        } catch {
            return null;
        }
    }
    return syncChannel;
}

const RETRY_DELAYS_MS = [500, 1_500, 4_000];

export interface UseApiStorageOptions {
    /** Disable automatic debounced PUT /api/data/:key on state changes (e.g. staff /api/ops/* writes or read-only keys). */
    disableAutoPut?: boolean;
    /** Skip remote hydration/focus GET /api/data/:key fetches (e.g. admin-only collections under staff sessions). */
    skipRemote?: boolean;
}

export interface ApiStorageHandle<T> {
    getVersion: () => number | undefined;
    adoptServerValue: (data: T, version: number, options?: { broadcast?: boolean }) => void;
    /** Discard local changes and take the server's current value. */
    reload: () => Promise<void>;
}

function useApiStorage<T>(
    key: string,
    initialValue: T,
    options?: UseApiStorageOptions,
): [T, Dispatch<SetStateAction<T>>, boolean, ApiStorageHandle<T>] {
    const disableAutoPut = options?.disableAutoPut ?? false;
    const skipRemote = options?.skipRemote ?? false;
    const [storedValue, setStoredValue] = useState<T>(initialValue);
    const storedValueRef = useRef<T>(storedValue);
    storedValueRef.current = storedValue;
    const [isLoading, setIsLoading] = useState(!skipRemote);
    const isReady = useRef(false);
    const skipNextSave = useRef(true);
    const suppressNextSave = useRef(false);
    const versionRef = useRef<number | undefined>(undefined);

    // One in-flight/queued write at a time; overlapping edits coalesce into
    // pendingValueRef and flush sequentially after the in-flight PUT finishes.
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const attemptRef = useRef(0);
    const hasFailedSaveRef = useRef(false);
    const writingRef = useRef(false);
    const pendingValueRef = useRef<{ hasPending: boolean; value: T }>({ hasPending: false, value: initialValue });

    const clearTimers = useCallback(() => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        saveTimerRef.current = null;
        retryTimerRef.current = null;
    }, []);

    useEffect(() => clearTimers, [clearTimers]);

    /** Replace local state from the server without triggering an echo-write. */
    const adoptServerValue = useCallback((data: T, version: number, options?: { broadcast?: boolean }) => {
        // Responses can arrive out of order; never roll back to an older version.
        if (versionRef.current !== undefined && version < versionRef.current) return;
        clearTimers();
        pendingValueRef.current.hasPending = false;
        attemptRef.current = 0;
        versionRef.current = version;
        if (!Object.is(storedValueRef.current, data)) {
            suppressNextSave.current = true;
            setStoredValue(data);
        }
        markHydrationRecovered(key);
        if (options?.broadcast) {
            const channel = getSyncChannel();
            channel?.postMessage({ key, version, tabId } satisfies SyncMessage);
        }
    }, [key, clearTimers]);

    const handleConflict = useCallback(async (err?: ApiError) => {
        globalConflictHandler?.('Another user saved changes. Reloading latest data…');
        if (err && err.conflictData !== undefined && typeof err.conflictVersion === 'number') {
            adoptServerValue(err.conflictData as T, err.conflictVersion);
            return;
        }
        try {
            const fresh = await api.refetchData<T>(key);
            if (fresh) adoptServerValue(fresh.data, fresh.version);
        } catch { /* ignore */ }
    }, [key, adoptServerValue]);

    const flushPendingRef = useRef<() => void>(() => {});
    const handleLocked = useCallback(async (err: ApiError) => {
        globalConflictHandler?.(err.message || 'This period is closed and locked. Reloading latest data…');
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(PERIOD_LOCKED_EVENT));
        }
        if (err.conflictData !== undefined && typeof err.conflictVersion === 'number') {
            adoptServerValue(err.conflictData as T, err.conflictVersion);
            return;
        }
        try {
            const fresh = await api.refetchData<T>(key);
            if (fresh) adoptServerValue(fresh.data, fresh.version);
        } catch { /* ignore */ }
    }, [key, adoptServerValue]);

    const attemptSave = useCallback((value: T): Promise<boolean> => {
        if (disableAutoPut) return Promise.resolve(true);
        writingRef.current = true;
        return api.putData(key, value, versionRef.current)
            .then(result => {
                writingRef.current = false;
                versionRef.current = Math.max(versionRef.current ?? 0, result.version);
                markHydrationRecovered(key);

                const channel = getSyncChannel();
                channel?.postMessage({ key, version: result.version, tabId } satisfies SyncMessage);

                if (hasFailedSaveRef.current) {
                    hasFailedSaveRef.current = false;
                    globalSaveRecoveredHandler?.();
                }

                if (pendingValueRef.current.hasPending) {
                    flushPendingRef.current();
                }
                return true;
            })
            .catch(err => {
                writingRef.current = false;
                if (err instanceof ApiError && err.status === 409) {
                    pendingValueRef.current.hasPending = false;
                    void handleConflict(err);
                    return true; // conflict resolved via reload; stop retrying
                }
                if (err instanceof ApiError && err.status === 423) {
                    pendingValueRef.current.hasPending = false;
                    void handleLocked(err);
                    return true; // period locked; stop retrying and resync from server
                }
                if (err instanceof ApiError && err.status === 403) {
                    pendingValueRef.current.hasPending = false;
                    globalSaveErrorHandler?.(err.message || 'Permission denied.', key);
                    return true; // permission error won't succeed on retry
                }
                throw err;
            });
    }, [key, handleConflict, handleLocked, disableAutoPut]);

    const scheduleRetry = useCallback((value: T) => {
        const attempt = attemptRef.current;
        if (attempt >= RETRY_DELAYS_MS.length) {
            hasFailedSaveRef.current = true;
            globalSaveErrorHandler?.(
                'Could not save changes after several attempts. Your latest edits may be lost — check your connection.',
                key,
            );
            return;
        }

        if (!hasFailedSaveRef.current) {
            hasFailedSaveRef.current = true;
            globalSaveErrorHandler?.('Saving failed — retrying…', key);
        }

        retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (writingRef.current) {
                pendingValueRef.current = { hasPending: true, value };
                return;
            }
            attemptSave(value)
                .then(() => { attemptRef.current = 0; })
                .catch(() => {
                    attemptRef.current += 1;
                    scheduleRetry(value);
                });
        }, RETRY_DELAYS_MS[attempt]);
    }, [attemptSave, key]);

    const flushPending = useCallback(() => {
        if (writingRef.current || !pendingValueRef.current.hasPending) return;
        const nextValue = pendingValueRef.current.value;
        pendingValueRef.current.hasPending = false;
        attemptSave(nextValue).catch(() => scheduleRetry(nextValue));
    }, [attemptSave, scheduleRetry]);

    flushPendingRef.current = flushPending;

    const persist = useCallback((value: T) => {
        if (disableAutoPut) return;
        clearTimers();
        attemptRef.current = 0;
        pendingValueRef.current = { hasPending: true, value };

        // Serialize behind any in-flight PUT so two requests never send the
        // same versionRef and trigger self-conflicts.
        if (writingRef.current) return;

        saveTimerRef.current = setTimeout(() => {
            saveTimerRef.current = null;
            flushPending();
        }, 400);
    }, [flushPending, clearTimers, disableAutoPut]);

    // -----------------------------------------------------------------------
    // Load: single shared bulk hydration request seeds value + OCC version.
    // -----------------------------------------------------------------------
    useEffect(() => {
        if (skipRemote) {
            isReady.current = true;
            setIsLoading(false);
            markHydrationRecovered(key);
            return;
        }

        let cancelled = false;
        isReady.current = false;
        skipNextSave.current = true;
        suppressNextSave.current = false;

        api.getData<T>(key)
            .then(envelope => {
                if (cancelled) return;
                if (envelope) {
                    versionRef.current = envelope.version;
                    // Direct set (not adoptServerValue): this IS the initial load,
                    // consumed by skipNextSave below.
                    setStoredValue(envelope.data);
                }
                markHydrationRecovered(key);
            })
            .catch(err => {
                console.error(`Failed to load ${key}:`, err);
                markHydrationFailed(key);
            })
            .finally(() => {
                if (!cancelled) {
                    setIsLoading(false);
                    isReady.current = true;
                }
            });

        return () => {
            cancelled = true;
        };
    }, [key, skipRemote]);

    useEffect(() => {
        if (!isReady.current) return;
        if (suppressNextSave.current) {
            suppressNextSave.current = false;
            skipNextSave.current = false;
            return;
        }
        if (skipNextSave.current) {
            skipNextSave.current = false;
            return;
        }
        if (disableAutoPut) return;
        persist(storedValue);
    }, [key, storedValue, persist, disableAutoPut]);

    // -----------------------------------------------------------------------
    // Freshness: refetch when the window regains focus (multi-device) and
    // whenever another tab broadcasts a newer version (cross-tab).
    // -----------------------------------------------------------------------
    const refreshIfStale = useCallback(async () => {
        if (skipRemote || !isReady.current || writingRef.current || saveTimerRef.current || retryTimerRef.current || pendingValueRef.current.hasPending) return;
        try {
            const fresh = await api.refetchData<T>(key);
            if (fresh && versionRef.current !== undefined && fresh.version > versionRef.current) {
                adoptServerValue(fresh.data, fresh.version);
            } else if (fresh && versionRef.current === undefined) {
                adoptServerValue(fresh.data, fresh.version);
            }
            if (fresh) markHydrationRecovered(key);
        } catch { /* offline — local state stays */ }
    }, [key, adoptServerValue, skipRemote]);

    useEffect(() => {
        if (skipRemote) return;
        const onFocus = () => void refreshIfStale();
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onFocus);

        const channel = getSyncChannel();
        let unsubscribe: (() => void) | undefined;
        if (channel) {
            const onMessage = (event: MessageEvent<SyncMessage>) => {
                const msg = event.data as SyncMessage;
                if (!msg || msg.key !== key || msg.tabId === tabId) return;
                if (versionRef.current === undefined || msg.version > versionRef.current) {
                    void refreshIfStale();
                }
            };
            channel.addEventListener('message', onMessage);
            unsubscribe = () => channel.removeEventListener('message', onMessage);
        }

        const unsubscribeSse = subscribeDataVersionEvents(versions => {
            const remoteVersion = versions[key];
            if (typeof remoteVersion !== 'number') return;
            if (versionRef.current === undefined || remoteVersion > versionRef.current) {
                void refreshIfStale();
            }
        });

        return () => {
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onFocus);
            unsubscribe?.();
            unsubscribeSse();
        };
    }, [refreshIfStale, key, skipRemote]);

    // Invalidate the boot cache so post-login reloads see fresh data.
    useEffect(() => {
        return () => api.invalidateHydration();
    }, []);

    const reload = useCallback(async () => {
        try {
            const fresh = await api.refetchData<T>(key);
            if (fresh) adoptServerValue(fresh.data, fresh.version);
        } catch { /* offline — the next refresh resyncs */ }
    }, [key, adoptServerValue]);

    const handle = useMemo<ApiStorageHandle<T>>(() => ({
        getVersion: () => versionRef.current,
        adoptServerValue,
        reload,
    }), [adoptServerValue, reload]);

    return [storedValue, setStoredValue, isLoading, handle];
}

export default useApiStorage;
