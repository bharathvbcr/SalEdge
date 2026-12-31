import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, getToken, type SaleQueueItem, type SaleQueueSnapshot } from '../utils/api.ts';
import { subscribeDataVersionEvents } from '../utils/dataEvents.ts';

const EMPTY_SNAPSHOT: SaleQueueSnapshot = {
    items: [],
    pendingCount: 0,
    claimedCount: 0,
    serverTime: '',
};

export interface UseSaleQueueResult {
    items: SaleQueueItem[];
    pendingItems: SaleQueueItem[];
    pendingCount: number;
    claimedCount: number;
    applySnapshot: (snapshot: SaleQueueSnapshot) => void;
}

/**
 * Live view of the mobile-to-desktop sale queue. Changes are announced on the
 * shared `/api/data/events` stream, which also fires on every reconnect.
 */
export function useSaleQueue(): UseSaleQueueResult {
    const [snapshot, setSnapshot] = useState<SaleQueueSnapshot>(EMPTY_SNAPSHOT);

    const applySnapshot = useCallback((next: SaleQueueSnapshot) => {
        // Responses can arrive out of order; keep the most recent one.
        setSnapshot(prev => (next.serverTime < prev.serverTime ? prev : {
            items: next.items,
            pendingCount: next.pendingCount,
            claimedCount: next.claimedCount,
            serverTime: next.serverTime,
        }));
    }, []);

    const refresh = useCallback(async () => {
        if (!getToken()) return;
        try {
            applySnapshot(await api.getSaleQueue());
        } catch { /* offline: the stream refreshes this on reconnect */ }
    }, [applySnapshot]);

    useEffect(() => {
        void refresh();
        return subscribeDataVersionEvents(versions => {
            if (versions.saleQueue !== undefined) void refresh();
        });
    }, [refresh]);

    const pendingItems = useMemo(
        () => snapshot.items.filter(item => item.status === 'pending'),
        [snapshot.items],
    );

    return {
        items: snapshot.items,
        pendingItems,
        pendingCount: snapshot.pendingCount,
        claimedCount: snapshot.claimedCount,
        applySnapshot,
    };
}
