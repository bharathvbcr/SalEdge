import { Request, Response } from 'express';
import type {
    InventoryItem,
    InventoryLog,
    ProductType,
    Purchase,
    ScrapItem,
    Transaction,
    WarrantyLog,
} from '../../types.ts';
import {
    applyAddTransaction,
    applyDeleteTransaction,
    applyUpdateTransaction,
    DomainCollectionKey,
    DomainCollectionsState,
    DomainMutationError,
} from '../../utils/domainMutations.ts';
import { appendAuditLog, getData, runImmediateTransaction, setData } from '../db.js';
import { broadcastDataVersions } from './events.js';

function loadArray<T>(key: string): T[] {
    const envelope = getData<T[]>(key);
    return Array.isArray(envelope?.value) ? envelope.value : [];
}

function loadDomainState(): DomainCollectionsState {
    return {
        inventory: loadArray<InventoryItem>('inventory'),
        inventoryLogs: loadArray<InventoryLog>('inventoryLogs'),
        warrantyLogs: loadArray<WarrantyLog>('warrantyLogs'),
        scrapInventory: loadArray<ScrapItem>('scrapInventory'),
        transactions: loadArray<Transaction>('transactions'),
        purchases: loadArray<Purchase>('purchases'),
        productTypes: loadArray<ProductType>('productTypes'),
    };
}

function persistChangedCollections(
    collections: Partial<Record<DomainCollectionKey, unknown>>,
    changedKeys: DomainCollectionKey[],
): {
    envelopes: Record<string, { data: unknown; version: number }>;
    versions: Record<string, number>;
} {
    const envelopes: Record<string, { data: unknown; version: number }> = {};
    const versions: Record<string, number> = {};

    for (const key of changedKeys) {
        const value = collections[key];
        if (value === undefined) continue;
        const result = setData(key, value);
        if (!result.ok) {
            throw new Error(`Failed to persist collection "${key}" inside transaction`);
        }
        envelopes[key] = { data: value, version: result.version };
        versions[key] = result.version;
    }

    return { envelopes, versions };
}

function handleDomainError(res: Response, err: unknown): void {
    if (err instanceof DomainMutationError) {
        res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.details ? { details: err.details } : {}),
        });
        return;
    }
    console.error('[transactions] unexpected error:', err instanceof Error ? err.stack || err.message : err);
    res.status(500).json({ error: 'Failed to process transaction' });
}

export function createTransactionHandler(req: Request, res: Response): void {
    try {
        const payload = req.body as Omit<Transaction, 'id'>;
        const committed = runImmediateTransaction(() => {
            const state = loadDomainState();
            const result = applyAddTransaction(state, payload);
            const persisted = persistChangedCollections(result.collections, result.changedKeys);
            return {
                transaction: result.transaction,
                collections: persisted.envelopes,
                versions: persisted.versions,
            };
        });

        broadcastDataVersions(committed.versions);
        res.status(201).json(committed);
    } catch (err) {
        handleDomainError(res, err);
    }
}

export function updateTransactionHandler(req: Request, res: Response): void {
    try {
        const { id } = req.params;
        if (!id) {
            res.status(400).json({ error: 'Transaction ID is required.' });
            return;
        }
        const payload = req.body as Omit<Transaction, 'id'>;

        const committed = runImmediateTransaction(() => {
            const state = loadDomainState();
            const result = applyUpdateTransaction(state, id, payload);
            const persisted = persistChangedCollections(result.collections, result.changedKeys);
            return {
                transaction: result.transaction,
                collections: persisted.envelopes,
                versions: persisted.versions,
            };
        });

        broadcastDataVersions(committed.versions);
        res.status(200).json(committed);
    } catch (err) {
        handleDomainError(res, err);
    }
}

export function deleteTransactionHandler(req: Request, res: Response): void {
    try {
        const { id } = req.params;
        if (!id) {
            res.status(400).json({ error: 'Transaction ID is required.' });
            return;
        }

        const committed = runImmediateTransaction(() => {
            const state = loadDomainState();
            const result = applyDeleteTransaction(state, id);
            const persisted = persistChangedCollections(result.collections, result.changedKeys);

            const tx = result.deletedTransaction;
            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'admin',
                action: 'DELETE',
                entityType: 'Transaction',
                entityId: tx.id,
                details: `Deleted ${tx.type} ${tx.invoiceNumber || tx.id} for ${tx.customerName}`,
                snapshot: JSON.stringify(tx).slice(0, 20_000),
            });

            return {
                ok: true,
                deletedId: tx.id,
                collections: persisted.envelopes,
                versions: persisted.versions,
            };
        });

        broadcastDataVersions(committed.versions);
        res.status(200).json(committed);
    } catch (err) {
        handleDomainError(res, err);
    }
}
