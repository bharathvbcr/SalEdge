import { InventoryItem, InventoryLog, Purchase, Transaction } from '../types.js';
import {
    clampSerialStock,
    findSerialInventoryRecord,
    isSerialInInventory,
    isSerialTrackedItem,
    normalizeSerial,
} from './serialNumbers.js';
import { sharedInventoryFirmId } from './sharedInventory.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from './transactionStatus.js';

export type PendingInventoryLog = Omit<InventoryLog, 'id' | 'date'>;

/**
 * Clamps serial units to 0/1. Sold-out batches are kept at zero stock: a later
 * return, cancellation or edit must find the record to put the quantity back.
 */
export function normalizeInventoryRecords(items: InventoryItem[]): InventoryItem[] {
    return items.map(item => isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item);
}

export type SaleValidationResult =
    | { ok: true; items: Transaction['items'] }
    | { ok: false; error: string };

/**
 * Validates that every non-custom, non-buyback line on a non-quotation,
 * non-return sale exists in inventory with sufficient stock, and replaces
 * submitted serial strings on serial-tracked units with the canonical serial
 * from inventory so saved transactions and warranty logs cannot diverge.
 */
export function validateAndCanonicalizeSaleItems(
    items: Transaction['items'],
    inventory: InventoryItem[],
    options: { isQuotation: boolean; isReturn: boolean },
): SaleValidationResult {
    if (options.isQuotation || options.isReturn) {
        return { ok: true, items };
    }

    const requestedById = new Map<string, { quantity: number; name: string }>();
    for (const item of items) {
        if (item.isCustom || item.isBuyback) continue;
        const prev = requestedById.get(item.id);
        requestedById.set(item.id, {
            quantity: (prev?.quantity ?? 0) + item.quantity,
            name: prev?.name ?? item.name,
        });
    }

    const inventoryById = new Map(inventory.map(inv => [inv.id, inv]));
    for (const [itemId, { quantity, name }] of requestedById.entries()) {
        const invItem = inventoryById.get(itemId);
        if (!invItem) {
            return { ok: false, error: `Cannot complete sale: "${name}" is no longer in inventory.` };
        }
        if (invItem.stock < quantity) {
            return {
                ok: false,
                error: `Insufficient stock for "${name}" (${invItem.stock} available, ${quantity} requested).`,
            };
        }
    }

    const canonicalItems = items.map(item => {
        if (item.isCustom || item.isBuyback) return item;
        const invItem = inventoryById.get(item.id);
        if (invItem && isSerialTrackedItem(invItem)) {
            return { ...item, serialNumbers: normalizeSerial(invItem.serialNumber) };
        }
        return item;
    });

    return { ok: true, items: canonicalItems };
}

/**
 * Applies stock changes for a committed Sale or Return transaction against
 * the given inventory array and returns the normalized inventory plus logs.
 */
export function applySaleToInventory(
    transaction: Pick<Transaction, 'id' | 'type' | 'status' | 'items'>,
    inventory: InventoryItem[],
    getProductName: (productTypeId: string) => string,
    reasonOverride?: string,
): { inventory: InventoryItem[]; logs: PendingInventoryLog[] } {
    if (isNonSaleStatus(transaction.status)) {
        return { inventory, logs: [] };
    }

    return applyStockAdjustments(
        inventory,
        signedStockEffects(transaction),
        getProductName,
        reasonOverride || (transaction.type === 'Return' ? 'Sales Return' : 'Sale'),
        transaction.id,
    );
}

type StockAffectingTransaction = Pick<Transaction, 'status' | 'items'> & Partial<Pick<Transaction, 'type'>>;

function signedStockEffects(transaction: StockAffectingTransaction): Map<string, number> {
    const effects = new Map<string, number>();
    if (!isFinalizedSaleStatus(transaction.status)) return effects;
    const isReturn = transaction.type === 'Return';
    const sign = isReturn ? 1 : -1;
    for (const item of transaction.items) {
        if (item.isCustom || item.isBuyback) continue;
        if (isReturn && item.returnDisposition === 'scrap') continue;
        effects.set(item.id, (effects.get(item.id) ?? 0) + sign * item.quantity);
    }
    return effects;
}

/** Net stock change per inventory id needed to move from `original` to `updated`. */
export function computeStockAdjustments(
    original: StockAffectingTransaction,
    updated: StockAffectingTransaction,
): Map<string, number> {
    const before = signedStockEffects(original);
    const after = signedStockEffects(updated);
    const adjustments = new Map<string, number>();
    for (const itemId of new Set([...before.keys(), ...after.keys()])) {
        const adjustment = (after.get(itemId) ?? 0) - (before.get(itemId) ?? 0);
        if (adjustment !== 0) adjustments.set(itemId, adjustment);
    }
    return adjustments;
}

/** Applies per-id stock changes and emits logs whose `change` is the actual delta. */
export function applyStockAdjustments(
    inventory: InventoryItem[],
    adjustments: Map<string, number>,
    getProductName: (productTypeId: string) => string,
    reason: string,
    referenceId: string,
): { inventory: InventoryItem[]; logs: PendingInventoryLog[] } {
    if (adjustments.size === 0) return { inventory, logs: [] };
    const logs: PendingInventoryLog[] = [];
    const updatedInventory = normalizeInventoryRecords(
        inventory.map(invItem => {
            const change = adjustments.get(invItem.id);
            if (!change) return invItem;
            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + change)
                : invItem.stock + change;
            logs.push({
                inventoryItemId: invItem.id,
                productName: getProductName(invItem.productTypeId),
                change: newStock - invItem.stock,
                newQuantity: newStock,
                reason,
                referenceId,
            });
            return { ...invItem, stock: newStock };
        }),
    );
    return { inventory: updatedInventory, logs };
}

export type TransactionUpdatePlanResult =
    | {
        ok: true;
        inventory: InventoryItem[];
        logs: PendingInventoryLog[];
        items: Transaction['items'];
        hasStockChanges: boolean;
    }
    | { ok: false; error: string };

/**
 * Computes stock deltas for editing an existing transaction, rejects any net
 * stock deduction (`change < 0`) that exceeds available stock, logs deltas
 * using `newStock - invItem.stock`, and canonicalizes serials on serial-tracked
 * sale items.
 */
export function computeTransactionUpdateStockPlan(
    originalTransaction: Transaction,
    updatedTransactionData: Omit<Transaction, 'id'>,
    inventory: InventoryItem[],
    getProductName: (productTypeId: string) => string,
): TransactionUpdatePlanResult {
    const wasQuotation = isNonSaleStatus(originalTransaction.status);
    const isNowSale = isFinalizedSaleStatus(updatedTransactionData.status);

    const updatedNames = new Map<string, string>();
    for (const item of [...updatedTransactionData.items, ...originalTransaction.items]) {
        if (!updatedNames.has(item.id)) updatedNames.set(item.id, item.name);
    }

    const stockAdjustments = computeStockAdjustments(originalTransaction, updatedTransactionData);

    const inventoryById = new Map(inventory.map(inv => [inv.id, inv]));
    for (const [itemId, change] of stockAdjustments.entries()) {
        if (change < 0) {
            const invItem = inventoryById.get(itemId);
            const needed = -change;
            const itemName = updatedNames.get(itemId) ?? itemId;
            if (!invItem) {
                return { ok: false, error: `Cannot update transaction: "${itemName}" is no longer in inventory.` };
            }
            if (invItem.stock < needed) {
                return {
                    ok: false,
                    error: `Insufficient stock for "${itemName}" (${invItem.stock} available, ${needed} additional requested).`,
                };
            }
        }
    }

    const canonicalItems = isNowSale && updatedTransactionData.type !== 'Return'
        ? updatedTransactionData.items.map(item => {
            if (item.isCustom || item.isBuyback) return item;
            const invItem = inventoryById.get(item.id);
            if (invItem && isSerialTrackedItem(invItem)) {
                return { ...item, serialNumbers: normalizeSerial(invItem.serialNumber) };
            }
            return item;
        })
        : updatedTransactionData.items;

    const applied = applyStockAdjustments(
        inventory,
        stockAdjustments,
        getProductName,
        wasQuotation ? 'Sale from Quotation' : 'Sale Updated',
        originalTransaction.id,
    );

    return {
        ok: true,
        inventory: applied.inventory,
        logs: applied.logs,
        items: canonicalItems,
        hasStockChanges: stockAdjustments.size > 0,
    };
}

export interface PurchaseStockApplyResult {
    inventory: InventoryItem[];
    logs: PendingInventoryLog[];
    duplicateSerials: string[];
}

const defaultInventoryIdGenerator = (): string =>
    `INV${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Applies a single received purchase bill against a local working copy of
 * inventory so duplicate serials within the same invoice are caught and
 * non-serialized items (`serialNumbers` empty, `quantity > 0`) create stock.
 */
export function applyPurchaseStockToInventory(
    purchase: Purchase,
    inventory: InventoryItem[],
    getProductName: (productTypeId: string) => string,
    generateId: () => string = defaultInventoryIdGenerator,
): PurchaseStockApplyResult {
    if (purchase.status !== 'Received') {
        return { inventory, logs: [], duplicateSerials: [] };
    }

    const working = [...inventory];
    const logs: PendingInventoryLog[] = [];
    const duplicateSerials: string[] = [];
    const reason = `Purchase ${purchase.supplierInvoiceNumber || purchase.id}`;

    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);

        if (serials.length > 0) {
            for (const sn of serials) {
                if (isSerialInInventory(sn, working)) {
                    duplicateSerials.push(sn);
                    continue;
                }

                const soldUnit = findSerialInventoryRecord(sn, working);
                if (soldUnit && soldUnit.stock <= 0) {
                    const idx = working.findIndex(i => i.id === soldUnit.id);
                    if (idx >= 0) {
                        working[idx] = {
                            ...working[idx],
                            firmId: sharedInventoryFirmId(),
                            productTypeId: item.productTypeId,
                            type: item.type,
                            serialNumber: sn,
                            batchNumber: item.batchNumber,
                            purchaseDate: purchase.date || working[idx].purchaseDate,
                            purchasePrice: item.unitPrice ?? working[idx].purchasePrice,
                            mrp: item.mrp ?? working[idx].mrp,
                            supplierId: purchase.supplierId,
                            stock: 1,
                        };
                        logs.push({
                            inventoryItemId: soldUnit.id,
                            productName: getProductName(item.productTypeId),
                            change: 1,
                            newQuantity: 1,
                            reason,
                            referenceId: purchase.id,
                        });
                    }
                    continue;
                }

                const newStockItem: InventoryItem = {
                    id: generateId(),
                    firmId: sharedInventoryFirmId(),
                    productTypeId: item.productTypeId,
                    type: item.type,
                    serialNumber: sn,
                    batchNumber: item.batchNumber,
                    purchaseDate: purchase.date,
                    purchasePrice: item.unitPrice,
                    mrp: item.mrp,
                    supplierId: purchase.supplierId,
                    stock: 1,
                };
                working.push(newStockItem);
                logs.push({
                    inventoryItemId: newStockItem.id,
                    productName: getProductName(item.productTypeId),
                    change: 1,
                    newQuantity: 1,
                    reason,
                    referenceId: purchase.id,
                });
            }
        } else if (item.quantity > 0) {
            const newBatch: InventoryItem = {
                id: generateId(),
                firmId: sharedInventoryFirmId(),
                productTypeId: item.productTypeId,
                type: item.type,
                serialNumber: '',
                batchNumber: item.batchNumber,
                purchaseDate: purchase.date,
                purchasePrice: item.unitPrice,
                mrp: item.mrp,
                supplierId: purchase.supplierId,
                stock: item.quantity,
            };
            working.push(newBatch);
            logs.push({
                inventoryItemId: newBatch.id,
                productName: getProductName(item.productTypeId),
                change: item.quantity,
                newQuantity: item.quantity,
                reason,
                referenceId: purchase.id,
            });
        }
    }

    return {
        inventory: normalizeInventoryRecords(working),
        logs,
        duplicateSerials,
    };
}

/**
 * Applies multiple purchase bills sequentially against an evolving working
 * inventory array so duplicate serials across bills are also rejected.
 */
export function applyPurchasesBatchToInventory(
    purchases: Purchase[],
    inventory: InventoryItem[],
    getProductName: (productTypeId: string) => string,
    generateId: () => string = defaultInventoryIdGenerator,
): PurchaseStockApplyResult {
    let working = inventory;
    const logs: PendingInventoryLog[] = [];
    const duplicateSerials: string[] = [];

    for (const purchase of purchases) {
        if (purchase.status !== 'Received') continue;
        const result = applyPurchaseStockToInventory(purchase, working, getProductName, generateId);
        working = result.inventory;
        logs.push(...result.logs);
        duplicateSerials.push(...result.duplicateSerials);
    }

    return {
        inventory: working,
        logs,
        duplicateSerials,
    };
}
