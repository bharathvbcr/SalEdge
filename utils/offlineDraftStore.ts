import type { InventoryItem, ProductType } from '../types.ts';
import { getProductName } from './inventoryLookup.ts';
import { findSerialInventoryRecord, normalizeSerial } from './serialNumbers.ts';

export const ADD_BATTERY_DRAFT_KEY = 'bsms_mobile_add_draft';
export const COUNT_MAP_DRAFT_KEY = 'bsms_mobile_count_draft';
export const OFFLINE_STOCK_QUEUE_KEY = 'bsms_mobile_offline_stock_queue';
export const AI_CHAT_DRAFT_KEY = 'bsms_ai_chat_draft';

export const MAX_OFFLINE_STOCK_QUEUE = 50;

export interface AddBatteryDraft {
    productId: string;
    serial: string;
    batch: string;
    cost: string;
    mrp: string;
    modelLocked: boolean;
}

export type CountMapDraft = Record<string, number>;

export type OfflineStockStatus = 'pending' | 'failed' | 'conflict';

export interface PendingOfflineStockItem {
    id: string;
    productId: string;
    productName: string;
    serialNumber: string;
    batchNumber?: string;
    purchasePrice: number;
    mrp: number;
    queuedAt: string;
    status: OfflineStockStatus;
    errorMessage?: string;
}

export interface EnqueueOfflineStockInput {
    productId: string;
    productName: string;
    serialNumber: string;
    batchNumber?: string;
    purchasePrice: number;
    mrp: number;
}

export interface EnqueueOfflineStockResult {
    ok: boolean;
    queue: PendingOfflineStockItem[];
    item?: PendingOfflineStockItem;
    reason?: 'invalid_serial' | 'duplicate_in_queue' | 'queue_full';
}

function getStorage(): Storage | null {
    try {
        if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
            return globalThis.localStorage;
        }
    } catch {
        // Storage access can throw in restricted browser contexts.
    }
    return null;
}

function readJson<T>(key: string): T | null {
    const storage = getStorage();
    if (!storage) return null;
    try {
        const raw = storage.getItem(key);
        if (!raw) return null;
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function writeJson(key: string, value: unknown): boolean {
    const storage = getStorage();
    if (!storage) return false;
    try {
        storage.setItem(key, JSON.stringify(value));
        return true;
    } catch {
        return false;
    }
}

function removeKey(key: string): void {
    const storage = getStorage();
    if (!storage) return;
    try {
        storage.removeItem(key);
    } catch {
        // Ignore storage errors
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ── Add Battery Draft ────────────────────────────────────────────────────────

export function isValidAddBatteryDraft(value: unknown): value is AddBatteryDraft {
    if (!isRecord(value)) return false;
    return (
        typeof value.productId === 'string' &&
        typeof value.serial === 'string' &&
        typeof value.batch === 'string' &&
        typeof value.cost === 'string' &&
        typeof value.mrp === 'string' &&
        typeof value.modelLocked === 'boolean'
    );
}

export function loadAddBatteryDraft(): AddBatteryDraft | null {
    const parsed = readJson<unknown>(ADD_BATTERY_DRAFT_KEY);
    if (!parsed) return null;
    if (!isValidAddBatteryDraft(parsed)) {
        removeKey(ADD_BATTERY_DRAFT_KEY);
        return null;
    }
    return parsed;
}

export function saveAddBatteryDraft(draft: AddBatteryDraft): void {
    const hasContent = Boolean(
        draft.productId ||
        draft.serial.trim() ||
        draft.batch.trim() ||
        draft.cost.trim() ||
        draft.mrp.trim(),
    );
    if (!hasContent) {
        removeKey(ADD_BATTERY_DRAFT_KEY);
        return;
    }
    writeJson(ADD_BATTERY_DRAFT_KEY, {
        productId: draft.productId,
        serial: draft.serial,
        batch: draft.batch,
        cost: draft.cost,
        mrp: draft.mrp,
        modelLocked: draft.modelLocked,
    });
}

export function clearAddBatteryDraft(): void {
    removeKey(ADD_BATTERY_DRAFT_KEY);
}

// ── Stock Count Map Draft ────────────────────────────────────────────────────

/** Stock on hand when each row of the count draft was counted. */
export const COUNT_BASELINE_KEY = `${COUNT_MAP_DRAFT_KEY}_baseline`;

export function loadCountMapDraft(key: string = COUNT_MAP_DRAFT_KEY): CountMapDraft {
    const parsed = readJson<unknown>(key);
    if (!isRecord(parsed)) {
        if (parsed !== null) removeKey(key);
        return {};
    }
    const clean: CountMapDraft = {};
    for (const [id, qty] of Object.entries(parsed)) {
        if (typeof id === 'string' && id.trim() && typeof qty === 'number' && Number.isFinite(qty) && qty >= 0) {
            clean[id] = qty;
        }
    }
    return clean;
}

export function saveCountMapDraft(countMap: CountMapDraft, key: string = COUNT_MAP_DRAFT_KEY): void {
    const entries = Object.entries(countMap).filter(
        ([id, qty]) => Boolean(id.trim()) && typeof qty === 'number' && Number.isFinite(qty) && qty >= 0,
    );
    if (entries.length === 0) {
        removeKey(key);
        return;
    }
    writeJson(key, Object.fromEntries(entries));
}

export function clearCountMapDraft(): void {
    removeKey(COUNT_MAP_DRAFT_KEY);
    removeKey(COUNT_BASELINE_KEY);
}

// ── Offline Pending Stock Queue ──────────────────────────────────────────────

function isValidOfflineStockItem(value: unknown): value is PendingOfflineStockItem {
    if (!isRecord(value)) return false;
    const statusOk = value.status === 'pending' || value.status === 'failed' || value.status === 'conflict';
    return (
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        typeof value.productId === 'string' &&
        value.productId.length > 0 &&
        typeof value.productName === 'string' &&
        typeof value.serialNumber === 'string' &&
        value.serialNumber.trim().length > 0 &&
        (value.batchNumber === undefined || typeof value.batchNumber === 'string') &&
        typeof value.purchasePrice === 'number' &&
        Number.isFinite(value.purchasePrice) &&
        value.purchasePrice >= 0 &&
        typeof value.mrp === 'number' &&
        Number.isFinite(value.mrp) &&
        value.mrp >= 0 &&
        typeof value.queuedAt === 'string' &&
        statusOk &&
        (value.errorMessage === undefined || typeof value.errorMessage === 'string')
    );
}

export function loadOfflineStockQueue(): PendingOfflineStockItem[] {
    const parsed = readJson<unknown>(OFFLINE_STOCK_QUEUE_KEY);
    if (!Array.isArray(parsed)) {
        if (parsed !== null) removeKey(OFFLINE_STOCK_QUEUE_KEY);
        return [];
    }
    return parsed.filter(isValidOfflineStockItem).slice(0, MAX_OFFLINE_STOCK_QUEUE);
}

export function saveOfflineStockQueue(items: PendingOfflineStockItem[]): void {
    const capped = items.slice(0, MAX_OFFLINE_STOCK_QUEUE);
    if (capped.length === 0) {
        removeKey(OFFLINE_STOCK_QUEUE_KEY);
        return;
    }
    writeJson(OFFLINE_STOCK_QUEUE_KEY, capped);
}

export function enqueueOfflineStock(
    input: EnqueueOfflineStockInput,
    currentQueue: PendingOfflineStockItem[] = loadOfflineStockQueue(),
): EnqueueOfflineStockResult {
    const serialNumber = normalizeSerial(input.serialNumber);
    if (!serialNumber) {
        return { ok: false, queue: currentQueue, reason: 'invalid_serial' };
    }

    const serialKey = serialNumber.toLowerCase();
    if (currentQueue.some(item => normalizeSerial(item.serialNumber).toLowerCase() === serialKey)) {
        return { ok: false, queue: currentQueue, reason: 'duplicate_in_queue' };
    }

    if (currentQueue.length >= MAX_OFFLINE_STOCK_QUEUE) {
        return { ok: false, queue: currentQueue, reason: 'queue_full' };
    }

    const item: PendingOfflineStockItem = {
        id: `OFF-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        productId: input.productId,
        productName: input.productName,
        serialNumber,
        batchNumber: input.batchNumber?.trim() || undefined,
        purchasePrice: input.purchasePrice,
        mrp: input.mrp,
        queuedAt: new Date().toISOString(),
        status: 'pending',
    };

    const next = [...currentQueue, item];
    saveOfflineStockQueue(next);
    return { ok: true, queue: next, item };
}

export function updateOfflineStockItem(
    id: string,
    patch: Partial<Pick<PendingOfflineStockItem, 'status' | 'errorMessage'>>,
    currentQueue: PendingOfflineStockItem[] = loadOfflineStockQueue(),
): PendingOfflineStockItem[] {
    const next = currentQueue.map(item => (item.id === id ? { ...item, ...patch } : item));
    saveOfflineStockQueue(next);
    return next;
}

export function removeOfflineStockItem(
    id: string,
    currentQueue: PendingOfflineStockItem[] = loadOfflineStockQueue(),
): PendingOfflineStockItem[] {
    const next = currentQueue.filter(item => item.id !== id);
    saveOfflineStockQueue(next);
    return next;
}

export function clearOfflineStockQueue(): PendingOfflineStockItem[] {
    removeKey(OFFLINE_STOCK_QUEUE_KEY);
    return [];
}

/**
 * Validates a queued offline battery addition against live inventory before
 * committing on reconnect to prevent duplicate stock records.
 */
export function validateQueuedStockAgainstInventory(
    item: Pick<PendingOfflineStockItem, 'serialNumber' | 'productId'>,
    inventory: InventoryItem[],
    productTypes: ProductType[],
): string | null {
    const serial = normalizeSerial(item.serialNumber);
    if (!serial) {
        return 'Serial number is missing.';
    }
    const existing = findSerialInventoryRecord(serial, inventory);
    if (!existing || existing.stock <= 0) {
        return null;
    }
    const modelName = getProductName(productTypes.find(p => p.id === existing.productTypeId));
    if (item.productId && existing.productTypeId !== item.productId) {
        return `Serial "${serial}" is already in stock as ${modelName}.`;
    }
    return `Serial "${serial}" is already in stock${modelName ? ` (${modelName})` : ''}.`;
}

// ── AI Chat Unsent Prompt Draft ──────────────────────────────────────────────

export function loadAiChatDraft(): string {
    const storage = getStorage();
    if (!storage) return '';
    try {
        const raw = storage.getItem(AI_CHAT_DRAFT_KEY);
        return typeof raw === 'string' ? raw : '';
    } catch {
        return '';
    }
}

export function saveAiChatDraft(text: string): void {
    const storage = getStorage();
    if (!storage) return;
    try {
        if (!text) {
            storage.removeItem(AI_CHAT_DRAFT_KEY);
        } else {
            storage.setItem(AI_CHAT_DRAFT_KEY, text);
        }
    } catch {
        // Ignore storage quota/security errors
    }
}

export function clearAiChatDraft(): void {
    removeKey(AI_CHAT_DRAFT_KEY);
}
