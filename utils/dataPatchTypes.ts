import type { InventoryItem, InventoryLog, ScrapItem, Transaction, WarrantyLog } from '../types.js';

export interface EntityPrecondition {
    /** Require the entity to exist (true) or not exist (false). */
    exists?: boolean;
    /** Require specific fields on the current server entity to strictly equal these values. */
    fields?: Record<string, unknown>;
    /** Require a numeric field on the current server entity to be >= min. */
    minField?: { field: string; min: number };
}

export type EntityPatchOp =
    | {
        op: 'upsert';
        id: string;
        value: Record<string, unknown>;
        /** When true and the entity exists, shallow-merge value into the existing record. */
        merge?: boolean;
        /** When true and inserting a new entity, prepend instead of append. */
        prepend?: boolean;
        precondition?: EntityPrecondition;
    }
    | {
        op: 'delete';
        id: string;
        precondition?: EntityPrecondition;
    }
    | {
        op: 'delta';
        id: string;
        field: string;
        delta: number;
        min?: number;
        max?: number;
        precondition?: EntityPrecondition;
    };

export interface ConflictItem {
    entityId: string;
    key: string;
    reason: string;
    expected?: unknown;
    actual?: unknown;
    serverRecord?: unknown;
}

export interface CollectionSnapshot<T = unknown> {
    data: T;
    version: number;
}

export interface PatchDataOptions {
    maxLength?: number;
}

export interface PatchDataResponse<T = unknown[]> {
    ok: true;
    key: string;
    version: number;
    data: T;
    updatedRecords: Record<string, unknown>[];
    deletedIds: string[];
}

export interface PatchDataConflictResponse<T = unknown[]> {
    ok: false;
    error: string;
    code: 'PRECONDITION_FAILED' | 'INSUFFICIENT_STOCK' | 'DUPLICATE_SERIAL' | 'ENTITY_NOT_FOUND';
    conflicts: ConflictItem[];
    version: number;
    data: T;
}

export interface TransactionCollections {
    transactions: CollectionSnapshot<Transaction[]>;
    inventory: CollectionSnapshot<InventoryItem[]>;
    inventoryLogs: CollectionSnapshot<InventoryLog[]>;
    warrantyLogs: CollectionSnapshot<WarrantyLog[]>;
    scrapInventory: CollectionSnapshot<ScrapItem[]>;
}

export interface CommitTransactionRequest {
    mode: 'create' | 'update';
    transaction: Transaction;
    /** Optional product display names keyed by productTypeId for inventory log entries. */
    productNames?: Record<string, string>;
    /** Optional per-item expected stock preconditions keyed by inventoryItemId. */
    expectedStock?: Record<string, number>;
    /** Optional quotation ID to atomically mark as Converted when creating a sale from a quotation. */
    convertedFromQuotationId?: string;
}

export interface CommitTransactionResponse {
    ok: true;
    transaction: Transaction;
    collections: TransactionCollections;
}

export interface CommitTransactionConflictResponse {
    ok: false;
    error: string;
    code: 'INSUFFICIENT_STOCK' | 'DUPLICATE_SERIAL' | 'DUPLICATE_TRANSACTION' | 'ENTITY_NOT_FOUND' | 'PRECONDITION_FAILED';
    conflicts: ConflictItem[];
    collections: TransactionCollections;
}
