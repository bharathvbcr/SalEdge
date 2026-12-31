import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InventoryItem, ProductType } from '../types.ts';
import {
    ADD_BATTERY_DRAFT_KEY,
    AI_CHAT_DRAFT_KEY,
    clearAddBatteryDraft,
    clearAiChatDraft,
    clearCountMapDraft,
    clearOfflineStockQueue,
    COUNT_MAP_DRAFT_KEY,
    enqueueOfflineStock,
    loadAddBatteryDraft,
    loadAiChatDraft,
    loadCountMapDraft,
    loadOfflineStockQueue,
    MAX_OFFLINE_STOCK_QUEUE,
    OFFLINE_STOCK_QUEUE_KEY,
    removeOfflineStockItem,
    saveAddBatteryDraft,
    saveAiChatDraft,
    saveCountMapDraft,
    updateOfflineStockItem,
    validateQueuedStockAgainstInventory,
} from '../utils/offlineDraftStore.ts';

class MemoryStorage implements Storage {
    private store = new Map<string, string>();
    get length(): number {
        return this.store.size;
    }
    clear(): void {
        this.store.clear();
    }
    getItem(key: string): string | null {
        return this.store.has(key) ? this.store.get(key)! : null;
    }
    key(index: number): string | null {
        return [...this.store.keys()][index] ?? null;
    }
    removeItem(key: string): void {
        this.store.delete(key);
    }
    setItem(key: string, value: string): void {
        this.store.set(key, String(value));
    }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
});

const SAMPLE_PRODUCTS: ProductType[] = [
    {
        id: 'PT-1',
        brandName: 'Exide',
        name: 'InvaTubular IT500',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
    },
    {
        id: 'PT-2',
        brandName: 'Amaron',
        name: 'Current 150Ah',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
    },
];

const SAMPLE_INVENTORY: InventoryItem[] = [
    {
        id: 'INV-1',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: 'EX-1001',
        purchaseDate: '2026-01-10',
        purchasePrice: 11000,
        mrp: 14500,
        stock: 1,
    },
    {
        id: 'INV-2',
        firmId: 'SHARED',
        productTypeId: 'PT-2',
        type: 'New',
        serialNumber: 'AM-2001',
        purchaseDate: '2026-01-12',
        purchasePrice: 10500,
        mrp: 13900,
        stock: 0, // already sold — should not conflict
    },
];

describe('offlineDraftStore', () => {
    beforeEach(() => {
        storage.clear();
    });

    it('persists, restores, and clears Add Battery drafts safely', () => {
        assert.equal(loadAddBatteryDraft(), null);

        saveAddBatteryDraft({
            productId: 'PT-1',
            serial: 'EX-9999',
            batch: 'B-2026',
            cost: '11200',
            mrp: '14800',
            modelLocked: true,
        });

        assert.deepEqual(loadAddBatteryDraft(), {
            productId: 'PT-1',
            serial: 'EX-9999',
            batch: 'B-2026',
            cost: '11200',
            mrp: '14800',
            modelLocked: true,
        });

        // Empty draft cleans up storage key
        saveAddBatteryDraft({
            productId: '',
            serial: '  ',
            batch: '',
            cost: '',
            mrp: '',
            modelLocked: false,
        });
        assert.equal(storage.getItem(ADD_BATTERY_DRAFT_KEY), null);
        assert.equal(loadAddBatteryDraft(), null);

        // Corrupted payload is purged safely
        storage.setItem(ADD_BATTERY_DRAFT_KEY, '{"productId":123}');
        assert.equal(loadAddBatteryDraft(), null);
        assert.equal(storage.getItem(ADD_BATTERY_DRAFT_KEY), null);

        saveAddBatteryDraft({
            productId: 'PT-1',
            serial: 'EX-1',
            batch: '',
            cost: '100',
            mrp: '200',
            modelLocked: false,
        });
        clearAddBatteryDraft();
        assert.equal(loadAddBatteryDraft(), null);
    });

    it('persists Count map rows and drops invalid entries on load', () => {
        assert.deepEqual(loadCountMapDraft(), {});

        saveCountMapDraft({ 'INV-1': 1, 'INV-2': 0 });
        assert.deepEqual(loadCountMapDraft(), { 'INV-1': 1, 'INV-2': 0 });

        // Corrupted values in storage are sanitized
        storage.setItem(COUNT_MAP_DRAFT_KEY, JSON.stringify({ 'INV-1': 2, badNeg: -3, badStr: 'oops' }));
        assert.deepEqual(loadCountMapDraft(), { 'INV-1': 2 });

        clearCountMapDraft();
        assert.deepEqual(loadCountMapDraft(), {});
    });

    it('queues offline stock items with deduplication and enforces MAX_OFFLINE_STOCK_QUEUE', () => {
        const first = enqueueOfflineStock({
            productId: 'PT-1',
            productName: 'Exide InvaTubular IT500',
            serialNumber: '  EX-5001  ',
            batchNumber: 'B1',
            purchasePrice: 11000,
            mrp: 14500,
        });
        assert.equal(first.ok, true);
        assert.equal(first.queue.length, 1);
        assert.equal(first.item?.serialNumber, 'EX-5001');
        assert.equal(first.item?.status, 'pending');

        // Case-insensitive duplicate is rejected
        const dup = enqueueOfflineStock({
            productId: 'PT-1',
            productName: 'Exide InvaTubular IT500',
            serialNumber: 'ex-5001',
            purchasePrice: 11000,
            mrp: 14500,
        }, first.queue);
        assert.equal(dup.ok, false);
        assert.equal(dup.reason, 'duplicate_in_queue');
        assert.equal(loadOfflineStockQueue().length, 1);

        // Fill up to cap
        let queue = first.queue;
        for (let i = 2; i <= MAX_OFFLINE_STOCK_QUEUE; i++) {
            const res = enqueueOfflineStock({
                productId: 'PT-1',
                productName: 'Exide InvaTubular IT500',
                serialNumber: `EX-${5000 + i}`,
                purchasePrice: 11000,
                mrp: 14500,
            }, queue);
            assert.equal(res.ok, true);
            queue = res.queue;
        }
        assert.equal(queue.length, MAX_OFFLINE_STOCK_QUEUE);

        // One more item hits the cap
        const overflow = enqueueOfflineStock({
            productId: 'PT-1',
            productName: 'Exide InvaTubular IT500',
            serialNumber: 'EX-OVERFLOW',
            purchasePrice: 11000,
            mrp: 14500,
        }, queue);
        assert.equal(overflow.ok, false);
        assert.equal(overflow.reason, 'queue_full');
        assert.equal(loadOfflineStockQueue().length, MAX_OFFLINE_STOCK_QUEUE);

        // Update & remove single item
        const targetId = queue[0].id;
        const updated = updateOfflineStockItem(targetId, { status: 'conflict', errorMessage: 'Already in stock' }, queue);
        assert.equal(updated[0].status, 'conflict');
        assert.equal(updated[0].errorMessage, 'Already in stock');

        const afterRemove = removeOfflineStockItem(targetId, updated);
        assert.equal(afterRemove.length, MAX_OFFLINE_STOCK_QUEUE - 1);

        clearOfflineStockQueue();
        assert.equal(storage.getItem(OFFLINE_STOCK_QUEUE_KEY), null);
        assert.deepEqual(loadOfflineStockQueue(), []);
    });

    it('detects live inventory serial conflicts before syncing queued items', () => {
        // Same product in stock
        const conflictSame = validateQueuedStockAgainstInventory(
            { serialNumber: 'ex-1001', productId: 'PT-1' },
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCTS,
        );
        assert.ok(conflictSame);
        assert.match(conflictSame, /already in stock/i);
        assert.match(conflictSame, /Exide InvaTubular IT500/);

        // Different product in stock
        const conflictOther = validateQueuedStockAgainstInventory(
            { serialNumber: 'EX-1001', productId: 'PT-2' },
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCTS,
        );
        assert.ok(conflictOther);
        assert.match(conflictOther, /already in stock as Exide InvaTubular IT500/i);

        // Previously sold unit (stock === 0) does NOT conflict
        const soldUnit = validateQueuedStockAgainstInventory(
            { serialNumber: 'AM-2001', productId: 'PT-2' },
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCTS,
        );
        assert.equal(soldUnit, null);

        // Brand-new serial does NOT conflict
        const brandNew = validateQueuedStockAgainstInventory(
            { serialNumber: 'EX-9876', productId: 'PT-1' },
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCTS,
        );
        assert.equal(brandNew, null);
    });

    it('persists and clears AI chat unsent prompt drafts', () => {
        assert.equal(loadAiChatDraft(), '');

        saveAiChatDraft('Summarize inverter battery sales for this week');
        assert.equal(loadAiChatDraft(), 'Summarize inverter battery sales for this week');
        assert.equal(storage.getItem(AI_CHAT_DRAFT_KEY), 'Summarize inverter battery sales for this week');

        saveAiChatDraft('');
        assert.equal(storage.getItem(AI_CHAT_DRAFT_KEY), null);

        saveAiChatDraft('Draft 2');
        clearAiChatDraft();
        assert.equal(loadAiChatDraft(), '');
    });
});
