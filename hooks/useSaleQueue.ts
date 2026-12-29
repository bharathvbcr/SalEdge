import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    api,
    clearToken,
    getToken,
    UNAUTHORIZED_EVENT,
    type SaleQueueItem,
    type SaleQueueSnapshot,
} from '../utils/api.ts';

const EMPTY_SNAPSHOT: SaleQueueSnapshot = {
    items: [],
    pendingCount: 0,
    claimedCount: 0,
    serverTime: '',
};

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 10_000;

function isValidSnapshot(value: unknown): value is SaleQueueSnapshot {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<SaleQueueSnapshot>;
    return Array.isArray(candidate.items)
        && typeof candidate.pendingCount === 'number'
        && typeof candidate.claimedCount === 'number';
}

export interface UseSaleQueueResult {
    items: SaleQueueItem[];
    pendingItems: SaleQueueItem[];
    claimedItems: SaleQueueItem[];
    pendingCount: number;
    claimedCount: number;
    isConnected: boolean;
    refresh: () => Promise<SaleQueueSnapshot | null>;
    applySnapshot: (snapshot: SaleQueueSnapshot) => void;
}

/**
 * Live sale-queue subscription backed by `/api/sale-queue/events` (SSE over
 * authenticated fetch streaming) with automatic reconnect + fallback refetch.
 */
export function useSaleQueue(enabled = true): UseSaleQueueResult {
    const [snapshot, setSnapshot] = useState<SaleQueueSnapshot>(EMPTY_SNAPSHOT);
    const [isConnected, setIsConnected] = useState(false);
    const mountedRef = useRef(true);

    const applySnapshot = useCallback((next: SaleQueueSnapshot) => {
        if (!mountedRef.current) return;
        setSnapshot({
            items: next.items,
            pendingCount: next.pendingCount,
            claimedCount: next.claimedCount,
            serverTime: next.serverTime ?? '',
        });
    }, []);

    const refresh = useCallback(async (): Promise<SaleQueueSnapshot | null> => {
        if (!getToken()) return null;
        try {
            const next = await api.getSaleQueue();
            applySnapshot(next);
            return next;
        } catch {
            return null;
        }
    }, [applySnapshot]);

    useEffect(() => {
        mountedRef.current = true;
        if (!enabled) {
            setIsConnected(false);
            return () => { mountedRef.current = false; };
        }

        let disposed = false;
        let retryDelayMs = INITIAL_RETRY_MS;
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        let activeController: AbortController | null = null;
        let hasConnectedOnce = false;

        const clearRetryTimer = () => {
            if (retryTimer !== null) {
                clearTimeout(retryTimer);
                retryTimer = null;
            }
        };

        const scheduleReconnect = () => {
            if (disposed) return;
            clearRetryTimer();
            const delay = retryDelayMs;
            retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
            retryTimer = setTimeout(() => {
                retryTimer = null;
                void connect();
            }, delay);
        };

        const parseSseBlock = (block: string) => {
            const lines = block.split('\n');
            const dataLines: string[] = [];
            for (const line of lines) {
                if (!line || line.startsWith(':')) continue;
                if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trimStart());
                }
            }
            if (dataLines.length === 0) return;
            try {
                const parsed = JSON.parse(dataLines.join('\n')) as unknown;
                if (isValidSnapshot(parsed)) {
                    applySnapshot(parsed);
                }
            } catch {
                // Ignore malformed event frames.
            }
        };

        const connect = async () => {
            if (disposed) return;
            const token = getToken();
            if (!token) {
                setIsConnected(false);
                return;
            }

            activeController?.abort();
            const controller = new AbortController();
            activeController = controller;

            try {
                const res = await fetch('/api/sale-queue/events', {
                    method: 'GET',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        Accept: 'text/event-stream',
                    },
                    cache: 'no-store',
                    signal: controller.signal,
                });

                if (res.status === 401) {
                    clearToken();
                    if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
                    }
                    setIsConnected(false);
                    return;
                }

                if (!res.ok || !res.body) {
                    setIsConnected(false);
                    if (hasConnectedOnce) void refresh();
                    scheduleReconnect();
                    return;
                }

                retryDelayMs = INITIAL_RETRY_MS;
                setIsConnected(true);

                // On reconnect, also perform a fallback refetch so no state is ever missed.
                if (hasConnectedOnce) {
                    void refresh();
                }
                hasConnectedOnce = true;

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';

                while (!disposed) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

                    let separatorIdx = buffer.indexOf('\n\n');
                    while (separatorIdx !== -1) {
                        const block = buffer.slice(0, separatorIdx);
                        buffer = buffer.slice(separatorIdx + 2);
                        parseSseBlock(block);
                        separatorIdx = buffer.indexOf('\n\n');
                    }
                }
            } catch (err) {
                if (disposed || (err instanceof DOMException && err.name === 'AbortError')) {
                    return;
                }
            }

            if (!disposed) {
                setIsConnected(false);
                scheduleReconnect();
            }
        };

        const handleOnline = () => {
            if (disposed) return;
            clearRetryTimer();
            retryDelayMs = INITIAL_RETRY_MS;
            void refresh();
            void connect();
        };

        void connect();
        if (typeof window !== 'undefined') {
            window.addEventListener('online', handleOnline);
        }

        return () => {
            disposed = true;
            mountedRef.current = false;
            clearRetryTimer();
            activeController?.abort();
            if (typeof window !== 'undefined') {
                window.removeEventListener('online', handleOnline);
            }
        };
    }, [enabled, applySnapshot, refresh]);

    const pendingItems = useMemo(
        () => snapshot.items.filter(item => item.status === 'pending'),
        [snapshot.items]
    );

    const claimedItems = useMemo(
        () => snapshot.items.filter(item => item.status === 'claimed'),
        [snapshot.items]
    );

    return {
        items: snapshot.items,
        pendingItems,
        claimedItems,
        pendingCount: snapshot.pendingCount,
        claimedCount: snapshot.claimedCount,
        isConnected,
        refresh,
        applySnapshot,
    };
}
