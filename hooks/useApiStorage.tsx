import { useState, useEffect, useRef, Dispatch, SetStateAction, useCallback, useMemo } from 'react';
import { api, ApiError, getActiveWorkspaceId, notifyWorkspaceChanged, PERIOD_LOCKED_EVENT } from '../utils/api.ts';
import type { WorkspaceId } from '../types.ts';
import type { ConflictItem } from '../utils/dataPatchTypes.ts';
import { subscribeDataVersionEvents } from '../utils/dataEvents.ts';
import {
    enqueueOutboxWrite,
    findRestorableEntry,
    getOutboxActiveUser,
    OUTBOX_RECONCILED_EVENT,
    OutboxReconciledDetail,
    removeOutboxEntry,
} from '../utils/offlineOutbox.ts';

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

/** True once no collection is showing fallback data after a failed boot load. */
export function isStorageHydrated(): boolean {
    return failedHydrationKeys.size === 0;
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
    workspace: WorkspaceId;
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
    /** Send edits still waiting to be saved and wait for the save to finish. */
    settle: () => Promise<void>;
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
    const [isLoading, setIsLoading] = useState(!skipRemote);
    const isReady = useRef(false);
    const hydrationFailedRef = useRef(false);
    const skipNextSave = useRef(true);
    const suppressNextSave = useRef(false);
    const versionRef = useRef<number | undefined>(undefined);
    const storedValueRef = useRef(storedValue);
    storedValueRef.current = storedValue;
    const workspaceRef = useRef<WorkspaceId>(getActiveWorkspaceId());

    // One in-flight/queued write at a time; retries replace the queue.
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const attemptRef = useRef(0);
    const hasFailedSaveRef = useRef(false);
    const writingRef = useRef(false);
    const inFlightRef = useRef<Promise<unknown>>(Promise.resolve());
    // The newest value waiting for the debounce, or for the PUT in flight, to finish.
    const pendingRef = useRef<{ value: T } | null>(null);
    // True while this key's outbox entry holds edits that are also in local
    // state. An entry left by an earlier session that could not be restored is
    // never cleared or overwritten from here: it needs conflict review.
    const outboxedRef = useRef(false);
    const outboxOpRef = useRef<Promise<unknown>>(Promise.resolve());

    const clearTimers = useCallback(() => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        saveTimerRef.current = null;
        retryTimerRef.current = null;
    }, []);

    useEffect(() => clearTimers, [clearTimers]);

    /** Replace local state from the server without triggering an echo-write. */
    const adoptServerValue = useCallback((data: T, version: number, adoptOptions?: { broadcast?: boolean }) => {
        // Responses can arrive out of order; never roll back to an older version.
        if (versionRef.current !== undefined && version < versionRef.current) return;
        clearTimers();
        pendingRef.current = null;
        attemptRef.current = 0;
        // Edits still queued are not in this value: leave their entry for conflict
        // review. Runs in order after any queueing or cleanup already under way.
        outboxOpRef.current = outboxOpRef.current.then(() => { outboxedRef.current = false; });
        suppressNextSave.current = true;
        versionRef.current = version;
        setStoredValue(prev => {
            // No re-render means the save effect would not run to consume the
            // flag, and the next real edit would be skipped instead.
            if (Object.is(prev, data)) suppressNextSave.current = false;
            return data;
        });
        markHydrationRecovered(key);
        if (adoptOptions?.broadcast) {
            getSyncChannel()?.postMessage({ key, version, tabId, workspace: workspaceRef.current } satisfies SyncMessage);
        }
    }, [key, clearTimers]);

    /** Keep an unsaved value in the offline outbox; resolves to an error message or null. */
    const queueOffline = useCallback((value: T, err: unknown): Promise<string | null> => {
        const baseVersion = versionRef.current;
        const op = outboxOpRef.current.then(() => enqueueOutboxWrite({
            key,
            value,
            workspace: workspaceRef.current,
            baseVersion,
            lastError: err instanceof Error ? err.message : 'Unable to reach server',
            keepUnrelated: !outboxedRef.current,
        })).then(result => {
            if (!result.ok) return result.quotaError ?? 'Could not queue changes offline.';
            outboxedRef.current = true;
            return null;
        }).catch(() => 'Could not save changes after several attempts. Your latest edits may be lost — check your connection.');
        outboxOpRef.current = op;
        return op;
    }, [key]);

    const clearQueuedCopy = useCallback(() => {
        const activeUser = getOutboxActiveUser();
        outboxOpRef.current = outboxOpRef.current.then(async () => {
            if (activeUser === null || !outboxedRef.current) return;
            outboxedRef.current = false;
            await removeOutboxEntry(activeUser, key, workspaceRef.current);
        }).catch(() => { /* ignore */ });
    }, [key]);

    /** Take the server's current value, or remount when another workspace is active. */
    const reload = useCallback(async () => {
        try {
            const fresh = await api.refetchData<T>(key);
            if (fresh?.workspace && fresh.workspace !== workspaceRef.current) {
                notifyWorkspaceChanged();
                return;
            }
            if (fresh) adoptServerValue(fresh.data, fresh.version);
        } catch { /* offline: the next refresh resyncs */ }
    }, [key, adoptServerValue]);

    /** The server refused a write because its copy moved on or its period is closed. */
    const handleRejectedWrite = useCallback(async (err: ApiError) => {
        // A queued copy now needs conflict review rather than automatic cleanup.
        outboxedRef.current = false;
        pendingRef.current = null;
        if (err.status === 423) {
            globalConflictHandler?.(err.message || 'This period is closed and locked. Reloading latest data…');
            window.dispatchEvent(new CustomEvent(PERIOD_LOCKED_EVENT));
        } else {
            globalConflictHandler?.('Someone else saved changes at the same moment, so your last change was not saved. Reloading the latest data — please check it and enter your change again.');
        }
        await reload();
    }, [reload]);

    const flushPendingRef = useRef<() => void>(() => {});

    const attemptSave = useCallback((value: T): Promise<boolean> => {
        if (!isReady.current || disableAutoPut) return Promise.resolve(false);
        writingRef.current = true;
        const targetWorkspace = workspaceRef.current;
        return api.putData(key, value, versionRef.current, targetWorkspace)
            .then(result => {
                writingRef.current = false;
                versionRef.current = Math.max(versionRef.current ?? 0, result.version);
                markHydrationRecovered(key);

                clearQueuedCopy();

                const channel = getSyncChannel();
                channel?.postMessage({
                    key,
                    version: result.version,
                    tabId,
                    workspace: targetWorkspace,
                } satisfies SyncMessage);

                if (hasFailedSaveRef.current) {
                    hasFailedSaveRef.current = false;
                    globalSaveRecoveredHandler?.();
                }
                // Edits made meanwhile go out with the version just received.
                if (!saveTimerRef.current) flushPendingRef.current();
                return true;
            })
            .catch(err => {
                writingRef.current = false;
                if (err instanceof ApiError && err.code === 'workspace_mismatch') {
                    globalConflictHandler?.(err.message);
                    return true; // the workspace provider remounts the app
                }
                if (err instanceof ApiError && (err.status === 409 || err.status === 423)) {
                    void handleRejectedWrite(err);
                    return true; // resolved via reload; stop retrying
                }
                throw err;
            });
    }, [key, handleRejectedWrite, clearQueuedCopy, disableAutoPut]);

    const scheduleRetry = useCallback((value: T, lastErr?: unknown) => {
        // The server understood the write and refused it. Repeating it cannot help,
        // and queueing it offline would block every later sync of this collection.
        if (lastErr instanceof ApiError && [400, 403, 422].includes(lastErr.status)) {
            pendingRef.current = null;
            hasFailedSaveRef.current = true;
            globalSaveErrorHandler?.(`Change not saved: ${lastErr.message}`, key);
            return;
        }
        const attempt = attemptRef.current;
        if (attempt >= RETRY_DELAYS_MS.length) {
            hasFailedSaveRef.current = true;
            void queueOffline(value, lastErr).then(problem => globalSaveErrorHandler?.(
                problem ?? 'Server unreachable — edits saved to your local offline outbox for recovery.',
                key,
            ));
            return;
        }

        // Queue on the first failure so closing the page during retries loses nothing.
        if (attempt === 0) void queueOffline(value, lastErr);

        if (!hasFailedSaveRef.current) {
            hasFailedSaveRef.current = true;
            globalSaveErrorHandler?.('Saving failed — retrying…', key);
        }

        retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (writingRef.current) {
                pendingRef.current ??= { value };
                return;
            }
            attemptSave(value)
                .then(() => { attemptRef.current = 0; })
                .catch(err => {
                    attemptRef.current += 1;
                    scheduleRetry(value, err);
                });
        }, RETRY_DELAYS_MS[attempt]);
    }, [attemptSave, key, queueOffline]);

    const flushPending = useCallback(() => {
        const pending = pendingRef.current;
        if (writingRef.current || !pending) return;
        pendingRef.current = null;
        inFlightRef.current = attemptSave(pending.value).catch(err => scheduleRetry(pending.value, err));
    }, [attemptSave, scheduleRetry]);
    flushPendingRef.current = flushPending;

    const persist = useCallback((value: T) => {
        if (disableAutoPut) return;
        clearTimers();
        attemptRef.current = 0;
        pendingRef.current = { value };
        // One PUT at a time: two would carry the same version and conflict with each other.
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
        hydrationFailedRef.current = false;
        versionRef.current = undefined;
        skipNextSave.current = true;
        suppressNextSave.current = false;

        api.getData<T>(key)
            .then(async envelope => {
                const workspace = envelope?.workspace ?? getActiveWorkspaceId();
                const queued = disableAutoPut
                    ? null
                    : await findRestorableEntry(key, envelope?.version ?? 0, workspace).catch(() => null);
                if (cancelled) return;
                workspaceRef.current = workspace;
                versionRef.current = envelope?.version ?? 0;
                if (queued) {
                    // Edits from before the reload, on an unchanged server copy: show
                    // them again and let the save effect write them.
                    outboxedRef.current = true;
                    skipNextSave.current = false;
                    setStoredValue(queued.value as T);
                } else if (envelope) {
                    // Direct set (not adoptServerValue): this IS the initial load,
                    // consumed by skipNextSave below.
                    setStoredValue(envelope.data);
                } else {
                    skipNextSave.current = false;
                }
                isReady.current = true;
                hydrationFailedRef.current = false;
                markHydrationRecovered(key);
            })
            .catch(err => {
                if (cancelled) return;
                console.error(`Failed to load ${key}:`, err);
                hydrationFailedRef.current = true;
                markHydrationFailed(key);
            })
            .finally(() => {
                if (!cancelled) {
                    setIsLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [key, skipRemote, disableAutoPut]);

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
        persist(storedValue);
    }, [key, storedValue, persist]);

    // -----------------------------------------------------------------------
    // Freshness: refetch when the window regains focus (multi-device) and
    // whenever another tab broadcasts a newer version (cross-tab).
    // -----------------------------------------------------------------------
    const refreshIfStale = useCallback(async () => {
        if (skipRemote || (!isReady.current && !hydrationFailedRef.current)) return;
        if (writingRef.current || saveTimerRef.current || retryTimerRef.current) return;
        try {
            const fresh = await api.refetchData<T>(key);
            if (saveTimerRef.current || retryTimerRef.current || writingRef.current) return;
            if (fresh?.workspace && fresh.workspace !== workspaceRef.current) {
                notifyWorkspaceChanged();
                return;
            }
            if (fresh) {
                if (!isReady.current || versionRef.current === undefined || fresh.version > versionRef.current) {
                    // Queued edits stay in the outbox and go through conflict review.
                    outboxedRef.current = false;
                    adoptServerValue(fresh.data, fresh.version);
                } else if (outboxedRef.current) {
                    // The server is back and unchanged: save what was queued.
                    persist(storedValueRef.current);
                }
            } else if (!isReady.current) {
                versionRef.current = 0;
                skipNextSave.current = false;
            }
            if (!isReady.current) {
                isReady.current = true;
                hydrationFailedRef.current = false;
            }
            markHydrationRecovered(key);
        } catch { /* offline — local state stays */ }
    }, [key, adoptServerValue, persist, skipRemote]);

    useEffect(() => {
        if (skipRemote) return;
        const onFocus = () => void refreshIfStale();
        const onOutboxReconciled = (event: Event) => {
            const detail = (event as CustomEvent<OutboxReconciledDetail>).detail;
            if (!detail || detail.key !== key) return;
            outboxedRef.current = false;
            if (!detail.discardLocal && (writingRef.current || saveTimerRef.current || retryTimerRef.current)) {
                // Newer edits are waiting to save; they only need the new version.
                versionRef.current = Math.max(versionRef.current ?? 0, detail.version);
                return;
            }
            clearTimers();
            adoptServerValue(detail.data as T, detail.version);
            markHydrationRecovered(key);
        };
        window.addEventListener('focus', onFocus);
        window.addEventListener(OUTBOX_RECONCILED_EVENT, onOutboxReconciled);
        document.addEventListener('visibilitychange', onFocus);

        const channel = getSyncChannel();
        let unsubscribe: (() => void) | undefined;
        if (channel) {
            const onMessage = (event: MessageEvent<SyncMessage>) => {
                const msg = event.data as SyncMessage;
                if (!msg || msg.key !== key || msg.tabId === tabId) return;
                if (msg.workspace !== workspaceRef.current) return;
                if (versionRef.current === undefined || msg.version > versionRef.current) {
                    void refreshIfStale();
                }
            };
            channel.addEventListener('message', onMessage);
            unsubscribe = () => channel.removeEventListener('message', onMessage);
        }

        const unsubscribeEvents = subscribeDataVersionEvents(versions => {
            const remoteVersion = versions[key];
            if (typeof remoteVersion !== 'number') return;
            if (versionRef.current === undefined || remoteVersion > versionRef.current) {
                void refreshIfStale();
            }
        });

        return () => {
            unsubscribeEvents();
            window.removeEventListener('focus', onFocus);
            window.removeEventListener(OUTBOX_RECONCILED_EVENT, onOutboxReconciled);
            document.removeEventListener('visibilitychange', onFocus);
            unsubscribe?.();
        };
    }, [refreshIfStale, key, adoptServerValue, clearTimers, skipRemote]);

    // Invalidate the boot cache so post-login reloads see fresh data.
    useEffect(() => {
        return () => api.invalidateHydration();
    }, []);

    const settle = useCallback(async () => {
        if (saveTimerRef.current || retryTimerRef.current || outboxedRef.current) {
            clearTimers();
            // Saves that failed earlier go out now, before the server copy moves on.
            pendingRef.current ??= { value: storedValueRef.current };
            flushPending();
        }
        await inFlightRef.current;
    }, [flushPending, clearTimers]);

    const handle = useMemo<ApiStorageHandle<T>>(() => ({
        getVersion: () => versionRef.current,
        adoptServerValue,
        settle,
        reload,
    }), [adoptServerValue, settle, reload]);

    return [storedValue, setStoredValue, isLoading, handle];
}

export default useApiStorage;
