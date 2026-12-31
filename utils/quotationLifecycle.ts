import { InventoryItem, ScrapItem, Transaction } from '../types.ts';
import {
    applySaleToInventory,
    applyStockAdjustments,
    computeStockAdjustments,
    PendingInventoryLog,
} from './inventoryMutations.ts';
import { isSerialTrackedItem } from './serialNumbers.ts';
import { isNonSaleStatus } from './transactionStatus.ts';

/** Array-first adapters over the shared stock engine in `inventoryMutations.ts`. */
export function applyTransactionInventoryDelta(
    inventory: InventoryItem[],
    transaction: Pick<Transaction, 'id' | 'type' | 'status' | 'items'>,
    getProductName: (productTypeId: string) => string,
    reasonOverride?: string,
): { updatedInventory: InventoryItem[]; pendingLogs: PendingInventoryLog[] } {
    const result = applySaleToInventory(transaction, inventory, getProductName, reasonOverride);
    return { updatedInventory: result.inventory, pendingLogs: result.logs };
}

export function applyUpdatedTransactionInventoryDelta(
    inventory: InventoryItem[],
    originalTransaction: Pick<Transaction, 'id' | 'status' | 'items'> & Partial<Pick<Transaction, 'type'>>,
    updatedTransaction: Pick<Transaction, 'status' | 'items'> & Partial<Pick<Transaction, 'type'>>,
    getProductName: (productTypeId: string) => string,
): { updatedInventory: InventoryItem[]; pendingLogs: PendingInventoryLog[] } {
    const result = applyStockAdjustments(
        inventory,
        computeStockAdjustments(originalTransaction, updatedTransaction),
        getProductName,
        isNonSaleStatus(originalTransaction.status) ? 'Sale from Quotation' : 'Sale Updated',
        originalTransaction.id,
    );
    return { updatedInventory: result.inventory, pendingLogs: result.logs };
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
