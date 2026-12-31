import { ApiError, getActiveWorkspaceId } from './api.ts';
import type { WorkspaceId } from '../types.ts';

export interface OutboxEntry {
    id: string;
    userId: number;
    key: string;
    /** Books the edit belongs to; entries saved before workspaces existed are live. */
    workspace?: WorkspaceId;
    value: unknown;
    baseVersion?: number;
    timestamp: number;
    sizeBytes: number;
    lastError?: string;
}

export interface OutboxEntryMetadata {
    id: string;
    userId: number;
    key: string;
    label: string;
    baseVersion?: number;
    timestamp: number;
    sizeBytes: number;
    lastError?: string;
}

export interface OutboxEnqueueResult {
    ok: boolean;
    entry?: OutboxEntry;
    evictedKeys: string[];
    quotaError?: string;
}

export interface OutboxConflict {
    entry: OutboxEntry;
    serverVersion?: number;
    serverData?: unknown;
    message: string;
}

export interface OutboxReplaySummary {
    syncedKeys: string[];
    syncedResults: Array<{ key: string; value: unknown; version: number }>;
    conflicts: OutboxConflict[];
    failed: Array<{ key: string; error: string }>;
}

export interface OutboxStorageAdapter {
    getAll(): Promise<OutboxEntry[]>;
    put(entry: OutboxEntry): Promise<void>;
    delete(id: string): Promise<void>;
    clearByUser(userId: number): Promise<void>;
}

export interface OutboxConfig {
    maxTotalBytes: number;
    maxEntryBytes: number;
    maxEntriesPerUser: number;
}

export const DEFAULT_OUTBOX_CONFIG: OutboxConfig = {
    // Entries hold whole collections, so a small total would evict one unsynced
    // collection to store another. The per-entry cap matches the server body limit.
    maxTotalBytes: 64 * 1024 * 1024,
    maxEntryBytes: 10 * 1024 * 1024,
    maxEntriesPerUser: 32,
};

export const OUTBOX_RECONCILED_EVENT = 'bsms:outbox-reconciled';

export interface OutboxReconciledDetail {
    key: string;
    data: unknown;
    version: number;
    /** The user chose the server copy: drop local edits, including any still waiting to save. */
    discardLocal?: boolean;
}

const COLLECTION_LABELS: Record<string, string> = {
    inventory: 'Inventory & Stock',
    scrapInventory: 'Scrap Inventory',
    serviceJobs: 'Charging & Service Jobs',
    transactions: 'Sales & Invoices',
    warrantyLogs: 'Warranty Logs',
    expenses: 'Expenses',
    inventoryLogs: 'Inventory Activity Logs',
    purchases: 'Purchases',
    purchaseInvoiceQueue: 'Purchase OCR Queue',
    paymentVouchers: 'Banking & Vouchers',
    productTypes: 'Product Catalog',
    suppliers: 'Suppliers',
    customers: 'Customers',
    customerProfiles: 'Customer Pricing Profiles',
    config: 'Shop Configuration',
    appNotifications: 'Notifications',
    notificationSyncKey: 'Notification Sync State',
};

export function getCollectionLabel(key: string): string {
    return COLLECTION_LABELS[key] ?? key;
}

export function makeOutboxId(userId: number, key: string, workspace: WorkspaceId = 'live'): string {
    return workspace === 'live' ? `${userId}:${key}` : `${userId}:${workspace}:${key}`;
}

export function estimatePayloadBytes(value: unknown): number {
    try {
        const serialized = JSON.stringify(value);
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(serialized).length;
        }
        return serialized.length * 2;
    } catch {
        return 0;
    }
}

// ---------------------------------------------------------------------------
// Storage adapters: IndexedDB (browser) + Memory (fallback & unit tests)
// ---------------------------------------------------------------------------

const DB_NAME = 'bsms-offline-outbox';
const DB_VERSION = 1;
const STORE_NAME = 'entries';

export class MemoryOutboxAdapter implements OutboxStorageAdapter {
    private map = new Map<string, OutboxEntry>();

    async getAll(): Promise<OutboxEntry[]> {
        return Array.from(this.map.values()).map(e => ({ ...e }));
    }

    async put(entry: OutboxEntry): Promise<void> {
        this.map.set(entry.id, { ...entry });
    }

    async delete(id: string): Promise<void> {
        this.map.delete(id);
    }

    async clearByUser(userId: number): Promise<void> {
        for (const [id, entry] of this.map.entries()) {
            if (entry.userId === userId) {
                this.map.delete(id);
            }
        }
    }
}

class IndexedDbOutboxAdapter implements OutboxStorageAdapter {
    private dbPromise: Promise<IDBDatabase> | null = null;

    private openDb(): Promise<IDBDatabase> {
        if (this.dbPromise) return this.dbPromise;
        this.dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                    store.createIndex('userId', 'userId', { unique: false });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => {
                this.dbPromise = null;
                reject(req.error ?? new Error('Failed to open IndexedDB outbox'));
            };
        });
        return this.dbPromise;
    }

    async getAll(): Promise<OutboxEntry[]> {
        const db = await this.openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).getAll();
            req.onsuccess = () => resolve((req.result as OutboxEntry[]) ?? []);
            req.onerror = () => reject(req.error ?? new Error('Failed to read outbox'));
        });
    }

    async put(entry: OutboxEntry): Promise<void> {
        const db = await this.openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(entry);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error('Failed to write outbox entry'));
        });
    }

    async delete(id: string): Promise<void> {
        const db = await this.openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error('Failed to delete outbox entry'));
        });
    }

    async clearByUser(userId: number): Promise<void> {
        const all = await this.getAll();
        const db = await this.openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            for (const entry of all) {
                if (entry.userId === userId) {
                    store.delete(entry.id);
                }
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error('Failed to clear user outbox'));
        });
    }
}

// ---------------------------------------------------------------------------
// Outbox manager singleton (with injectable adapter/config for tests)
// ---------------------------------------------------------------------------

let activeUserId: number | null = null;
let outboxConfig: OutboxConfig = { ...DEFAULT_OUTBOX_CONFIG };
let adapter: OutboxStorageAdapter =
    typeof indexedDB !== 'undefined' ? new IndexedDbOutboxAdapter() : new MemoryOutboxAdapter();

const listeners = new Set<() => void>();

function notifyListeners(): void {
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // Isolate subscriber errors
        }
    }
}

export function subscribeOutboxChanges(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setOutboxActiveUser(userId: number | null): void {
    if (activeUserId !== userId) {
        activeUserId = userId;
        notifyListeners();
    }
}

export function getOutboxActiveUser(): number | null {
    return activeUserId;
}

export function configureOutboxForTesting(options: {
    adapter?: OutboxStorageAdapter;
    config?: Partial<OutboxConfig>;
}): void {
    if (options.adapter) {
        adapter = options.adapter;
    }
    if (options.config) {
        outboxConfig = { ...DEFAULT_OUTBOX_CONFIG, ...options.config };
    }
}

export function getOutboxConfig(): OutboxConfig {
    return { ...outboxConfig };
}

/** Queued edits for one set of books: demo edits must never replay into live books, or the reverse. */
export async function listUserOutbox(
    userId: number,
    workspace: WorkspaceId = getActiveWorkspaceId(),
): Promise<OutboxEntry[]> {
    const all = await adapter.getAll();
    return all
        .filter(entry => entry.userId === userId && (entry.workspace ?? 'live') === workspace)
        .sort((a, b) => a.timestamp - b.timestamp);
}

export async function getOutboxMetadata(userId: number | null): Promise<{
    count: number;
    totalBytes: number;
    maxTotalBytes: number;
    entries: OutboxEntryMetadata[];
}> {
    if (userId === null) {
        return {
            count: 0,
            totalBytes: 0,
            maxTotalBytes: outboxConfig.maxTotalBytes,
            entries: [],
        };
    }
    const entries = await listUserOutbox(userId);
    const totalBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    return {
        count: entries.length,
        totalBytes,
        maxTotalBytes: outboxConfig.maxTotalBytes,
        entries: entries.map(e => ({
            id: e.id,
            userId: e.userId,
            key: e.key,
            label: getCollectionLabel(e.key),
            baseVersion: e.baseVersion,
            timestamp: e.timestamp,
            sizeBytes: e.sizeBytes,
            lastError: e.lastError,
        })),
    };
}

export async function enqueueOutboxWrite(params: {
    userId?: number | null;
    key: string;
    value: unknown;
    workspace?: WorkspaceId;
    baseVersion?: number;
    lastError?: string;
    timestamp?: number;
    /** Refuse to replace an entry built on a different server version (e.g. left by an earlier session). */
    keepUnrelated?: boolean;
}): Promise<OutboxEnqueueResult> {
    const userId = params.userId ?? activeUserId;
    if (userId === null || userId === undefined) {
        return { ok: false, evictedKeys: [], quotaError: 'No authenticated user for offline outbox.' };
    }

    const sizeBytes = estimatePayloadBytes(params.value);
    if (sizeBytes > outboxConfig.maxEntryBytes) {
        return {
            ok: false,
            evictedKeys: [],
            quotaError: `Payload for "${getCollectionLabel(params.key)}" (${formatBytes(sizeBytes)}) exceeds offline outbox limit (${formatBytes(outboxConfig.maxEntryBytes)}).`,
        };
    }

    const workspace = params.workspace ?? getActiveWorkspaceId();
    const id = makeOutboxId(userId, params.key, workspace);
    const allEntries = await adapter.getAll();
    const existing = allEntries.find(e => e.id === id);

    if (params.keepUnrelated && existing && existing.baseVersion !== params.baseVersion) {
        return {
            ok: false,
            evictedKeys: [],
            quotaError: `Earlier offline edits to "${getCollectionLabel(params.key)}" still need review. Resolve them before making more changes offline.`,
        };
    }

    // Preserve earliest known baseVersion when coalescing multiple offline edits to the same key
    const preservedBaseVersion =
        existing && existing.baseVersion !== undefined
            ? existing.baseVersion
            : params.baseVersion;

    const newEntry: OutboxEntry = {
        id,
        userId,
        key: params.key,
        workspace,
        value: params.value,
        baseVersion: preservedBaseVersion,
        timestamp: params.timestamp ?? Date.now(),
        sizeBytes,
        lastError: params.lastError,
    };

    const evictedKeys: string[] = [];

    // Enforce per-user count & total browser quota by evicting oldest entries for this user first
    const otherEntries = allEntries.filter(e => e.id !== id);
    const sameUserOthers = otherEntries
        .filter(e => e.userId === userId)
        .sort((a, b) => a.timestamp - b.timestamp);

    let totalBytes = otherEntries.reduce((sum, e) => sum + e.sizeBytes, 0) + sizeBytes;
    let userCount = sameUserOthers.length + 1;

    while (
        sameUserOthers.length > 0 &&
        (totalBytes > outboxConfig.maxTotalBytes || userCount > outboxConfig.maxEntriesPerUser)
    ) {
        const oldest = sameUserOthers.shift()!;
        await adapter.delete(oldest.id);
        totalBytes -= oldest.sizeBytes;
        userCount -= 1;
        evictedKeys.push(oldest.key);
    }

    if (totalBytes > outboxConfig.maxTotalBytes) {
        return {
            ok: false,
            evictedKeys,
            quotaError: `Offline outbox storage quota (${formatBytes(outboxConfig.maxTotalBytes)}) is full. Sync or discard pending writes.`,
        };
    }

    await adapter.put(newEntry);
    notifyListeners();

    return {
        ok: true,
        entry: newEntry,
        evictedKeys,
    };
}

/**
 * Unsynced edits that can go straight back on screen after a reload: the server
 * has not moved since they were made. Anything else needs conflict review.
 */
export async function findRestorableEntry(
    key: string,
    serverVersion: number,
    workspace: WorkspaceId = getActiveWorkspaceId(),
): Promise<OutboxEntry | null> {
    if (activeUserId === null) return null;
    const entry = (await listUserOutbox(activeUserId, workspace)).find(e => e.key === key);
    return entry && (entry.baseVersion ?? 0) === serverVersion ? entry : null;
}

/**
 * Applying offline edits over a newer server copy replaces whole collections, so
 * keep records only the server has: they were most likely added by someone else.
 */
export function mergeOfflineValue(server: unknown, local: unknown): unknown {
    const hasIds = (value: unknown): value is Array<{ id: string }> =>
        Array.isArray(value) && value.every(row => row !== null && typeof row === 'object' && typeof row.id === 'string');
    if (!hasIds(server) || !hasIds(local)) return local;
    const localIds = new Set(local.map(row => row.id));
    return [...local, ...server.filter(row => !localIds.has(row.id))];
}

export async function removeOutboxEntry(
    userId: number,
    key: string,
    workspace: WorkspaceId = getActiveWorkspaceId(),
): Promise<void> {
    await adapter.delete(makeOutboxId(userId, key, workspace));
    notifyListeners();
}

export async function clearUserOutbox(userId: number | null): Promise<void> {
    if (userId === null) return;
    await adapter.clearByUser(userId);
    notifyListeners();
}

export async function replayOutboxEntries(params: {
    userId: number;
    putData: <T>(key: string, value: T, version?: number, workspace?: WorkspaceId) => Promise<{ version: number }>;
}): Promise<OutboxReplaySummary> {
    const entries = await listUserOutbox(params.userId);
    const summary: OutboxReplaySummary = {
        syncedKeys: [],
        syncedResults: [],
        conflicts: [],
        failed: [],
    };

    for (const entry of entries) {
        try {
            const result = await params.putData(entry.key, entry.value, entry.baseVersion, entry.workspace ?? 'live');
            await adapter.delete(entry.id);
            summary.syncedKeys.push(entry.key);
            summary.syncedResults.push({
                key: entry.key,
                value: entry.value,
                version: result.version,
            });
        } catch (err) {
            if (err instanceof ApiError && err.code === 'workspace_mismatch') {
                // The books were switched mid-sync: leave the rest queued for their own workspace.
                break;
            }
            if (err instanceof ApiError && err.status === 409) {
                summary.conflicts.push({
                    entry,
                    serverVersion: err.conflictVersion,
                    serverData: err.conflictData,
                    message: err.message || 'Server has a newer version of this data.',
                });
            } else {
                const message = err instanceof Error ? err.message : 'Unable to reach server';
                await adapter.put({ ...entry, lastError: message });
                summary.failed.push({ key: entry.key, error: message });
            }
        }
    }

    notifyListeners();
    return summary;
}

export function dispatchOutboxReconciled(detail: OutboxReconciledDetail): void {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent<OutboxReconciledDetail>(OUTBOX_RECONCILED_EVENT, { detail }));
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
