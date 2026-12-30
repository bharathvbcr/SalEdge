import { InventoryItem, InventoryLog, ScrapItem, Transaction } from '../types.ts';
import { clampSerialStock, isSerialTrackedItem } from './serialNumbers.ts';
import { isFinalizedSaleStatus, isNonSaleStatus } from './transactionStatus.ts';

export type PendingInventoryLog = Omit<InventoryLog, 'id' | 'date'>;

export function normalizeInventoryList(items: InventoryItem[]): InventoryItem[] {
    return items
        .map(item => isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item)
        .filter(item => item.stock > 0 || isSerialTrackedItem(item));
}

/**
 * Computes updated inventory and accurate stock logs for a new sale, return,
 * or quotation-to-sale conversion. Log `change` is always `newStock - invItem.stock`
 * (negative when stock leaves inventory on a sale/conversion).
 */
export function applyTransactionInventoryDelta(
    inventory: InventoryItem[],
    transaction: Pick<Transaction, 'id' | 'type' | 'status' | 'items'>,
    getProductName: (productTypeId: string) => string,
    reasonOverride?: string,
): { updatedInventory: InventoryItem[]; pendingLogs: PendingInventoryLog[] } {
    if (isNonSaleStatus(transaction.status)) {
        return { updatedInventory: inventory, pendingLogs: [] };
    }

    const isReturn = transaction.type === 'Return';
    const pendingLogs: PendingInventoryLog[] = [];

    const updatedInventory = normalizeInventoryList(inventory.map(invItem => {
        const itemInSale = transaction.items.find(i => i.id === invItem.id && !i.isCustom && !i.isBuyback);
        if (!itemInSale) return invItem;

        const quantityChange = isReturn ? itemInSale.quantity : -itemInSale.quantity;
        const newStock = isSerialTrackedItem(invItem)
            ? clampSerialStock(invItem.stock + quantityChange)
            : invItem.stock + quantityChange;

        pendingLogs.push({
            inventoryItemId: invItem.id,
            productName: getProductName(invItem.productTypeId),
            change: newStock - invItem.stock,
            newQuantity: newStock,
            reason: reasonOverride || (isReturn ? 'Sales Return' : 'Sale'),
            referenceId: transaction.id,
        });
        return { ...invItem, stock: newStock };
    }));

    return { updatedInventory, pendingLogs };
}

/**
 * Computes updated inventory and accurate stock logs when editing an existing
 * transaction. Uses `change: newStock - invItem.stock` (fixing the legacy
 * inverted `-change` sign bug).
 */
export function applyUpdatedTransactionInventoryDelta(
    inventory: InventoryItem[],
    originalTransaction: Pick<Transaction, 'id' | 'status' | 'items'>,
    updatedTransaction: Pick<Transaction, 'status' | 'items'>,
    getProductName: (productTypeId: string) => string,
): { updatedInventory: InventoryItem[]; pendingLogs: PendingInventoryLog[] } {
    const wasQuotation = isNonSaleStatus(originalTransaction.status);
    const isNowSale = isFinalizedSaleStatus(updatedTransaction.status);

    const stockAdjustments = new Map<string, number>();
    const originalQuantities = new Map(
        originalTransaction.items.filter(i => !i.isCustom && !i.isBuyback).map(i => [i.id, i.quantity])
    );
    const updatedQuantities = new Map(
        updatedTransaction.items.filter(i => !i.isCustom && !i.isBuyback).map(i => [i.id, i.quantity])
    );
    const allItemIds = new Set([...originalQuantities.keys(), ...updatedQuantities.keys()]);

    allItemIds.forEach(itemId => {
        const originalQty = wasQuotation ? 0 : (originalQuantities.get(itemId) || 0);
        const updatedQty = isNowSale ? (updatedQuantities.get(itemId) || 0) : 0;
        const adjustment = originalQty - updatedQty;
        if (adjustment !== 0) stockAdjustments.set(itemId, adjustment);
    });

    if (stockAdjustments.size === 0) {
        return { updatedInventory: inventory, pendingLogs: [] };
    }

    const pendingLogs: PendingInventoryLog[] = [];
    const updatedInventory = normalizeInventoryList(inventory.map(invItem => {
        if (!stockAdjustments.has(invItem.id)) return invItem;
        const change = stockAdjustments.get(invItem.id) ?? 0;
        const newStock = isSerialTrackedItem(invItem)
            ? clampSerialStock(invItem.stock + change)
            : invItem.stock + change;

        pendingLogs.push({
            inventoryItemId: invItem.id,
            productName: getProductName(invItem.productTypeId),
            change: newStock - invItem.stock,
            newQuantity: newStock,
            reason: wasQuotation ? 'Sale from Quotation' : 'Sale Updated',
            referenceId: originalTransaction.id,
        });
        return { ...invItem, stock: newStock };
    }));

    return { updatedInventory, pendingLogs };
}

/** Builds ScrapItem payloads for every buyback line on a finalized sale or conversion. */
export function buildBuybackScrapItems(
    transaction: Pick<Transaction, 'id' | 'date' | 'customerName' | 'items'>,
): Omit<ScrapItem, 'id'>[] {
    return transaction.items
        .filter(item => item.isBuyback)
        .map(item => ({
            date: transaction.date,
            sourceTransactionId: transaction.id,
            productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
            category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
            quantity: item.quantity,
            purchasePrice: Math.abs(item.price),
            status: 'In Stock' as const,
            notes: `Buyback from ${transaction.customerName}`,
        }));
}

/**
 * Computes the maximum selectable stock quantity when loading a transaction
 * into SalesForm. Finalized sales already deducted `itemQuantity` from stock,
 * so editing them adds it back; quotations never deducted stock, so their
 * ceiling is strictly `invItem.stock`.
 */
export function computeEditableMaxStock(
    invItem: Pick<InventoryItem, 'stock' | 'serialNumber'> | undefined,
    itemQuantity: number,
    isQuotationSource: boolean,
): number | undefined {
    if (!invItem) return undefined;
    if (isQuotationSource) {
        return isSerialTrackedItem(invItem) ? Math.min(1, invItem.stock) : invItem.stock;
    }
    return invItem.stock + itemQuantity;
}
