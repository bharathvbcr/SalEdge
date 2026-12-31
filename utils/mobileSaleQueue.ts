import { PAGE_INTENT_EVENT } from './pageActions.ts';

export interface MobileSaleQueueItem {
    id?: number;
    inventoryItemId: string;
    firmId: string;
    scannedCode: string;
    label: string;
    serialNumber?: string;
    scannedByUserId?: number;
    scannedByUsername?: string;
    scannedByDisplayName?: string;
    status?: 'pending' | 'claimed';
    claimedByUserId?: number | null;
    claimedByUsername?: string | null;
    claimedAt?: string | null;
    createdAt?: string;
}

// Local tab navigation intent key — intentionally kept in sessionStorage
// so navigating to Sales stays independent per device/tab.
const OPEN_SALE_KEY = 'bsms_mobile_open_sale';

// Legacy local-only queue key retained solely for backwards compatibility;
// live mobile-to-desktop queue state is persisted via `/api/sale-queue`.
const QUEUE_KEY = 'bsms_mobile_sale_queue';

export function getSaleQueue(): MobileSaleQueueItem[] {
    try {
        const raw = sessionStorage.getItem(QUEUE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

export function setSaleQueue(items: MobileSaleQueueItem[]) {
    // Quota/security errors must not break the scan flow mid-batch.
    try {
        sessionStorage.setItem(QUEUE_KEY, JSON.stringify(items));
    } catch {
        /* storage unavailable — queue stays in memory only */
    }
}

export function addToSaleQueue(item: MobileSaleQueueItem): MobileSaleQueueItem[] {
    const existing = getSaleQueue();
    if (existing.some(e => e.inventoryItemId === item.inventoryItemId)) {
        return existing;
    }
    const serialKey = item.serialNumber?.trim().toLowerCase();
    if (serialKey && existing.some(e => e.serialNumber?.trim().toLowerCase() === serialKey)) {
        return existing;
    }
    const next = [...existing, item];
    setSaleQueue(next);
    return next;
}

export function removeFromSaleQueue(inventoryItemId: string): MobileSaleQueueItem[] {
    const next = getSaleQueue().filter(i => i.inventoryItemId !== inventoryItemId);
    setSaleQueue(next);
    return next;
}

export function clearSaleQueue() {
    sessionStorage.removeItem(QUEUE_KEY);
}

export function requestOpenSale() {
    sessionStorage.setItem(OPEN_SALE_KEY, '1');
    window.dispatchEvent(new CustomEvent(PAGE_INTENT_EVENT));
}

export function consumeOpenSaleRequest(): boolean {
    const v = sessionStorage.getItem(OPEN_SALE_KEY);
    if (v) {
        sessionStorage.removeItem(OPEN_SALE_KEY);
        return true;
    }
    return false;
}
