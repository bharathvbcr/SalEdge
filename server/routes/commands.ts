import { Request, Response } from 'express';
import { appendAuditLog, getData, putDataStrict, runImmediateTransaction, setData } from '../db.js';
import { broadcastDataVersions } from './events.js';
import type {
    AppNotification,
    InventoryItem,
    InventoryLog,
    ProductType,
    Purchase,
    ScrapItem,
    StockTakeAdjustment,
    Transaction,
    WarrantyLog,
} from '../../types.js';
import {
    DomainValidationError,
    applyAddPurchase,
    applyAddStock,
    applyAddTransaction,
    applyAdjustStock,
    applyConvertQuotationToSale,
    applyDeletePurchase,
    applyDeleteTransaction,
    applyImportPurchases,
    applyStockTake,
    applyUpdatePurchase,
    applyUpdateStockQuantity,
    applyUpdateTransaction,
    checkTransactionDeleteReversal,
    computeDueRemindersSync,
    validatePurchaseRevert,
} from '../../utils/domainCommands.js';

type ClientVersions = Record<string, number | undefined>;

class CommandConflictError extends Error {
    readonly conflicts: string[];
    readonly affectedKeys: string[];

    constructor(conflicts: string[], affectedKeys: string[]) {
        super('Data was modified by another user. Please refresh.');
        this.name = 'CommandConflictError';
        this.conflicts = conflicts;
        this.affectedKeys = affectedKeys;
    }
}

function readCollection<T>(key: string, fallback: T): { value: T; version: number | undefined } {
    const env = getData<T>(key);
    if (!env) return { value: fallback, version: undefined };
    return { value: env.value, version: env.version };
}

function normalizeClientVersions(raw: unknown): ClientVersions {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const result: ClientVersions = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 0) {
            result[k] = v;
        }
    }
    return result;
}

function readFreshSnapshot(keys: string[], fallbacks: Record<string, unknown>): {
    collections: Record<string, unknown>;
    versions: Record<string, number>;
} {
    const collections: Record<string, unknown> = {};
    const versions: Record<string, number> = {};
    for (const key of keys) {
        const env = getData(key);
        if (env) {
            collections[key] = env.value;
            versions[key] = env.version;
        } else if (key in fallbacks) {
            collections[key] = fallbacks[key];
        }
    }
    return { collections, versions };
}

interface CommandCommitSpec<TExtra extends Record<string, unknown>> {
    mutated: Record<string, unknown>;
    extra?: TExtra;
    audit?: {
        action: string;
        entityType: string;
        entityId: string;
        details: string;
        snapshot?: string;
    };
}

function executeTransactionalCommand<TExtra extends Record<string, unknown>>(
    req: Request,
    res: Response,
    affectedKeys: string[],
    fallbacks: Record<string, unknown>,
    handler: () => CommandCommitSpec<TExtra>,
): void {
    const clientVersions = normalizeClientVersions((req.body as { versions?: unknown })?.versions);

    try {
        const payload = runImmediateTransaction(() => {
            const { mutated, extra, audit } = handler();
            const collections: Record<string, unknown> = {};
            const versions: Record<string, number> = {};
            const conflicts: string[] = [];

            for (const [key, nextValue] of Object.entries(mutated)) {
                if (nextValue === undefined) continue;
                // The mutation was computed from state read inside this same
                // IMMEDIATE transaction, so a client version is an optional
                // extra precondition rather than a requirement.
                const expected = clientVersions[key];
                const writeResult = expected === undefined
                    ? setData(key, nextValue)
                    : putDataStrict(key, nextValue, expected);
                if (!writeResult.ok) {
                    conflicts.push(key);
                } else {
                    collections[key] = nextValue;
                    versions[key] = writeResult.version;
                }
            }

            if (conflicts.length > 0) {
                throw new CommandConflictError(conflicts, affectedKeys);
            }

            let auditEntry: Record<string, unknown> | undefined;
            if (audit) {
                const nowIso = new Date().toISOString();
                const username = req.user?.username ?? 'unknown';
                const role = req.user?.role ?? 'staff';
                const auditId = appendAuditLog({
                    userId: req.user?.userId,
                    username,
                    role,
                    action: audit.action,
                    entityType: audit.entityType,
                    entityId: audit.entityId,
                    details: audit.details,
                    snapshot: audit.snapshot?.slice(0, 20_000),
                });
                auditEntry = {
                    id: `SRV-${auditId}`,
                    date: nowIso,
                    action: audit.action,
                    entityType: audit.entityType,
                    entityId: audit.entityId,
                    userRole: role,
                    username,
                    details: audit.details,
                };
            }

            return {
                ok: true,
                ...(extra ?? {}),
                ...(auditEntry ? { auditEntry } : {}),
                collections,
                versions,
            };
        });

        broadcastDataVersions(payload.versions);
        res.json(payload);
    } catch (err) {
        if (err instanceof CommandConflictError) {
            // Read committed state AFTER SQLite rolled back the transaction.
            const fresh = readFreshSnapshot(err.affectedKeys, fallbacks);
            res.status(409).json({
                error: err.message,
                conflicts: err.conflicts,
                collections: fresh.collections,
                versions: fresh.versions,
            });
            return;
        }
        if (err instanceof DomainValidationError) {
            res.status(400).json({
                error: err.message,
                ...(err.code ? { code: err.code } : {}),
                ...(err.warnings ? { warnings: err.warnings } : {}),
            });
            return;
        }
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Stock Command Handlers
// ---------------------------------------------------------------------------

export function addStockCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        item?: Omit<InventoryItem, 'id'>;
        options?: { referenceId?: string; reason?: string };
    };
    const affected = ['inventory', 'inventoryLogs'];
    const fallbacks = { inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyAddStock({ inventory, inventoryLogs, productTypes }, body.item!, body.options);
        return {
            mutated: {
                inventory: result.inventory,
                inventoryLogs: result.inventoryLogs,
            },
            extra: { item: result.item },
        };
    });
}

export function updateStockQuantityCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        inventoryItemId?: string;
        quantityToAdd?: number;
    };
    const affected = ['inventory', 'inventoryLogs'];
    const fallbacks = { inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyUpdateStockQuantity(
            { inventory, inventoryLogs, productTypes },
            body.inventoryItemId ?? '',
            body.quantityToAdd as number,
        );
        if (!result.changed) {
            return { mutated: {}, extra: { changed: false } };
        }
        return {
            mutated: {
                inventory: result.inventory,
                inventoryLogs: result.inventoryLogs,
            },
            extra: { changed: true },
        };
    });
}

export function adjustStockCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        inventoryItemId?: string;
        newQuantity?: number;
        reason?: string;
    };
    const affected = ['inventory', 'inventoryLogs'];
    const fallbacks = { inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyAdjustStock(
            { inventory, inventoryLogs, productTypes },
            body.inventoryItemId ?? '',
            body.newQuantity as number,
            typeof body.reason === 'string' ? body.reason : '',
        );
        return {
            mutated: {
                inventory: result.inventory,
                inventoryLogs: result.inventoryLogs,
            },
        };
    });
}

export function performStockTakeCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        adjustments?: StockTakeAdjustment[];
    };
    const affected = ['inventory', 'inventoryLogs'];
    const fallbacks = { inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyStockTake(
            { inventory, inventoryLogs, productTypes },
            body.adjustments as StockTakeAdjustment[],
        );
        if (!result.changed) {
            return {
                mutated: {},
                extra: { changed: false, adjustedCount: 0, sessionId: result.sessionId },
            };
        }
        return {
            mutated: {
                inventory: result.inventory,
                inventoryLogs: result.inventoryLogs,
            },
            extra: {
                changed: true,
                adjustedCount: result.adjustedCount,
                sessionId: result.sessionId,
            },
        };
    });
}

// ---------------------------------------------------------------------------
// Sales / Transaction Command Handlers
// ---------------------------------------------------------------------------

export function addTransactionCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        transaction?: Omit<Transaction, 'id'>;
        id?: string;
    };
    const affected = ['transactions', 'inventory', 'inventoryLogs', 'warrantyLogs', 'scrapInventory'];
    const fallbacks = {
        transactions: [],
        inventory: [],
        inventoryLogs: [],
        warrantyLogs: [],
        scrapInventory: [],
    };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const transactions = readCollection<Transaction[]>('transactions', []).value;
        const warrantyLogs = readCollection<WarrantyLog[]>('warrantyLogs', []).value;
        const scrapInventory = readCollection<ScrapItem[]>('scrapInventory', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyAddTransaction(
            { inventory, inventoryLogs, transactions, warrantyLogs, scrapInventory, productTypes },
            body.transaction!,
            body.id,
        );
        return {
            mutated: result.mutated,
            extra: { transaction: result.transaction },
        };
    });
}

export function convertQuotationCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        quotationId?: string;
        sale?: Omit<Transaction, 'id'>;
        id?: string;
    };
    const affected = ['transactions', 'inventory', 'inventoryLogs', 'warrantyLogs', 'scrapInventory'];
    const fallbacks = {
        transactions: [],
        inventory: [],
        inventoryLogs: [],
        warrantyLogs: [],
        scrapInventory: [],
    };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const transactions = readCollection<Transaction[]>('transactions', []).value;
        const warrantyLogs = readCollection<WarrantyLog[]>('warrantyLogs', []).value;
        const scrapInventory = readCollection<ScrapItem[]>('scrapInventory', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyConvertQuotationToSale(
            { inventory, inventoryLogs, transactions, warrantyLogs, scrapInventory, productTypes },
            body.quotationId ?? '',
            body.sale!,
            body.id,
        );
        return {
            mutated: result.mutated,
            extra: { transaction: result.transaction },
        };
    });
}

export function updateTransactionCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        originalTransactionId?: string;
        updatedTransaction?: Omit<Transaction, 'id'>;
    };
    const affected = ['transactions', 'inventory', 'inventoryLogs', 'warrantyLogs', 'scrapInventory'];
    const fallbacks = {
        transactions: [],
        inventory: [],
        inventoryLogs: [],
        warrantyLogs: [],
        scrapInventory: [],
    };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const transactions = readCollection<Transaction[]>('transactions', []).value;
        const warrantyLogs = readCollection<WarrantyLog[]>('warrantyLogs', []).value;
        const scrapInventory = readCollection<ScrapItem[]>('scrapInventory', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyUpdateTransaction(
            { inventory, inventoryLogs, transactions, warrantyLogs, scrapInventory, productTypes },
            body.originalTransactionId ?? '',
            body.updatedTransaction!,
        );
        return {
            mutated: result.mutated,
            extra: { transaction: result.transaction },
        };
    });
}

export function deleteTransactionCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        transactionId?: string;
        confirmed?: boolean;
    };
    const transactionId = typeof body.transactionId === 'string' ? body.transactionId : '';

    if (body.confirmed === false) {
        // Read-only validation without mutating any collection or audit log.
        try {
            const check = runImmediateTransaction(() => {
                const transactions = readCollection<Transaction[]>('transactions', []).value;
                const inventory = readCollection<InventoryItem[]>('inventory', []).value;
                const transaction = transactions.find(t => t.id === transactionId);
                if (!transaction) {
                    throw new DomainValidationError('Transaction not found.');
                }
                return checkTransactionDeleteReversal(transaction, inventory);
            });
            res.json({ ok: check.ok, warnings: check.warnings, dryRun: true });
        } catch (err) {
            if (err instanceof DomainValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            throw err;
        }
        return;
    }

    const affected = ['transactions', 'inventory', 'inventoryLogs', 'warrantyLogs'];
    const fallbacks = {
        transactions: [],
        inventory: [],
        inventoryLogs: [],
        warrantyLogs: [],
    };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const transactions = readCollection<Transaction[]>('transactions', []).value;
        const warrantyLogs = readCollection<WarrantyLog[]>('warrantyLogs', []).value;
        const scrapInventory = readCollection<ScrapItem[]>('scrapInventory', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyDeleteTransaction(
            { inventory, inventoryLogs, transactions, warrantyLogs, scrapInventory, productTypes },
            transactionId,
        );
        const tx = result.deletedTransaction;
        return {
            mutated: result.mutated,
            extra: { deletedId: tx.id },
            audit: {
                action: 'DELETE',
                entityType: 'Transaction',
                entityId: tx.id,
                details: `Deleted ${tx.type} ${tx.invoiceNumber || tx.id} for ${tx.customerName}`,
                snapshot: JSON.stringify(tx),
            },
        };
    });
}

// ---------------------------------------------------------------------------
// Purchase Command Handlers
// ---------------------------------------------------------------------------

export function addPurchaseCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        purchase?: Omit<Purchase, 'id'>;
        id?: string;
    };
    const affected = ['purchases', 'inventory', 'inventoryLogs'];
    const fallbacks = { purchases: [], inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const purchases = readCollection<Purchase[]>('purchases', []).value;
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyAddPurchase(
            { purchases, inventory, inventoryLogs, productTypes },
            body.purchase!,
            body.id,
        );
        return {
            mutated: result.mutated,
            extra: { purchase: result.purchase },
        };
    });
}

export function importPurchasesCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        drafts?: Omit<Purchase, 'id'>[];
    };
    const affected = ['purchases', 'inventory', 'inventoryLogs'];
    const fallbacks = { purchases: [], inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const purchases = readCollection<Purchase[]>('purchases', []).value;
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyImportPurchases(
            { purchases, inventory, inventoryLogs, productTypes },
            body.drafts as Omit<Purchase, 'id'>[],
        );
        return {
            mutated: result.mutated,
            extra: { importedCount: result.imported.length, imported: result.imported },
        };
    });
}

export function updatePurchaseCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        purchase?: Purchase;
    };
    const affected = ['purchases', 'inventory', 'inventoryLogs'];
    const fallbacks = { purchases: [], inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const purchases = readCollection<Purchase[]>('purchases', []).value;
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyUpdatePurchase(
            { purchases, inventory, inventoryLogs, productTypes },
            body.purchase!,
        );
        return {
            mutated: result.mutated,
            extra: { purchase: result.purchase },
        };
    });
}

export function deletePurchaseCommandHandler(req: Request, res: Response): void {
    const body = req.body as {
        purchaseId?: string;
        confirmed?: boolean;
    };
    const purchaseId = typeof body.purchaseId === 'string' ? body.purchaseId : '';

    if (body.confirmed === false) {
        // Requirement 7: Unconfirmed purchase deletion checks run as read-only
        // validation without mutating stored inventory or audit log.
        try {
            const check = runImmediateTransaction(() => {
                const purchases = readCollection<Purchase[]>('purchases', []).value;
                const inventory = readCollection<InventoryItem[]>('inventory', []).value;
                const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
                const purchase = purchases.find(p => p.id === purchaseId);
                if (!purchase) {
                    throw new DomainValidationError('Purchase not found.');
                }
                return validatePurchaseRevert(purchase, inventory, inventoryLogs);
            });
            res.json({
                ok: check.ok,
                canDelete: check.ok,
                ...(check.error ? { error: check.error } : {}),
                dryRun: true,
            });
        } catch (err) {
            if (err instanceof DomainValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            throw err;
        }
        return;
    }

    const affected = ['purchases', 'inventory', 'inventoryLogs'];
    const fallbacks = { purchases: [], inventory: [], inventoryLogs: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const purchases = readCollection<Purchase[]>('purchases', []).value;
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const inventoryLogs = readCollection<InventoryLog[]>('inventoryLogs', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;

        const result = applyDeletePurchase(
            { purchases, inventory, inventoryLogs, productTypes },
            purchaseId,
        );
        const purchase = result.deletedPurchase;
        return {
            mutated: result.mutated,
            extra: { deletedId: purchase.id },
            audit: {
                action: 'DELETE',
                entityType: 'Purchase',
                entityId: purchase.id,
                details: `Deleted purchase ${purchase.supplierInvoiceNumber || purchase.id}`,
                snapshot: JSON.stringify(purchase),
            },
        };
    });
}

// ---------------------------------------------------------------------------
// Reminder Sync Command Handler
// ---------------------------------------------------------------------------

export function syncDueRemindersCommandHandler(req: Request, res: Response): void {
    const body = req.body as { now?: string };
    const now = body?.now ? new Date(body.now) : new Date();
    if (Number.isNaN(now.getTime())) {
        res.status(400).json({ error: 'Invalid timestamp.' });
        return;
    }

    const affected = ['notificationSyncKey', 'appNotifications'];
    const fallbacks = { notificationSyncKey: '', appNotifications: [] };

    executeTransactionalCommand(req, res, affected, fallbacks, () => {
        const transactions = readCollection<Transaction[]>('transactions', []).value;
        const purchases = readCollection<Purchase[]>('purchases', []).value;
        const inventory = readCollection<InventoryItem[]>('inventory', []).value;
        const productTypes = readCollection<ProductType[]>('productTypes', []).value;
        const appNotifications = readCollection<AppNotification[]>('appNotifications', []).value;
        const notificationSyncKey = readCollection<string>('notificationSyncKey', '').value;

        const result = computeDueRemindersSync(
            { transactions, purchases, inventory, productTypes, appNotifications, notificationSyncKey },
            now,
        );

        return {
            mutated: result.mutated,
            extra: { changed: result.changed },
        };
    });
}
