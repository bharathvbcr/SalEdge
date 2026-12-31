import {
    AppNotification,
    InventoryItem,
    InventoryLog,
    ProductType,
    Purchase,
    PurchaseItem,
    ScrapItem,
    StockTakeAdjustment,
    Transaction,
    WarrantyLog,
} from '../types.js';
import {
    clampSerialStock,
    findDuplicateSerials,
    findSerialInventoryRecord,
    isSerialInInventory,
    isSerialTrackedItem,
    normalizeSerial,
    parseTransactionSerials,
    validateUniqueCartSerials,
} from './serialNumbers.js';
import { sharedInventoryFirmId } from './sharedInventory.js';
import { computeWarrantyEnds } from './warrantyDates.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from './transactionStatus.js';

export const MAX_INVENTORY_LOGS = 1000;
export const MAX_NOTIFICATIONS = 50;

export class DomainValidationError extends Error {
    readonly warnings?: string[];
    /** Machine-readable reason, set when callers need to tell rejections apart. */
    readonly code?: string;

    constructor(message: string, warnings?: string[], code?: string) {
        super(message);
        this.name = 'DomainValidationError';
        this.warnings = warnings;
        this.code = code;
    }
}

export function getProductName(productTypes: ProductType[], productTypeId: string): string {
    const product = productTypes.find(p => p.id === productTypeId);
    return product ? `${product.brandName} ${product.name}` : 'Unknown Product';
}

/**
 * Clamp serial-tracked stock to 0/1. Emptied batches are kept: dropping the
 * row would lose the stock when a later return, edit or delete restores it.
 */
export function normalizeInventoryRecords(items: InventoryItem[]): InventoryItem[] {
    return items.map(item => (isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item));
}

let idCounter = 0;
function uniqueSuffix(): string {
    idCounter = (idCounter + 1) % 100_000;
    return `${Date.now()}-${idCounter}-${Math.random().toString(36).slice(2, 6)}`;
}

function prependInventoryLogs(existing: InventoryLog[], additions: Omit<InventoryLog, 'id' | 'date'>[], nowIso: string): InventoryLog[] {
    if (additions.length === 0) return existing;
    const created: InventoryLog[] = additions.map(log => ({
        id: `LOG-${uniqueSuffix()}`,
        date: nowIso,
        ...log,
    }));
    // Preserve newest-first order matching sequential prepend
    return [...created.reverse(), ...existing].slice(0, MAX_INVENTORY_LOGS);
}

// ---------------------------------------------------------------------------
// Stock Commands
// ---------------------------------------------------------------------------

export interface StockState {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    productTypes: ProductType[];
}

export function applyAddStock(
    state: StockState,
    newItem: Omit<InventoryItem, 'id'>,
    options?: { referenceId?: string; reason?: string },
    nowIso = new Date().toISOString(),
): {
    item: InventoryItem;
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
} {
    if (!newItem || typeof newItem !== 'object') {
        throw new DomainValidationError('Invalid stock item payload.');
    }
    const serialNumber = normalizeSerial(newItem.serialNumber ?? '');
    if (!serialNumber) {
        throw new DomainValidationError('Serial number is required for each battery.');
    }
    if (typeof newItem.purchasePrice !== 'number' || !Number.isFinite(newItem.purchasePrice) || newItem.purchasePrice < 0) {
        throw new DomainValidationError('Purchase price must be a non-negative number.');
    }
    if (typeof newItem.mrp !== 'number' || !Number.isFinite(newItem.mrp) || newItem.mrp < 0) {
        throw new DomainValidationError('MRP must be a non-negative number.');
    }
    if (isSerialInInventory(serialNumber, state.inventory)) {
        throw new DomainValidationError(`Serial "${serialNumber}" is already in stock.`, undefined, 'duplicate_serial');
    }

    const soldUnit = findSerialInventoryRecord(serialNumber, state.inventory);
    if (soldUnit && soldUnit.stock <= 0) {
        const reactivated: InventoryItem = {
            ...soldUnit,
            ...newItem,
            id: soldUnit.id,
            firmId: sharedInventoryFirmId(),
            serialNumber,
            stock: 1,
            purchaseDate: newItem.purchaseDate || soldUnit.purchaseDate,
            purchasePrice: newItem.purchasePrice ?? soldUnit.purchasePrice,
            mrp: newItem.mrp ?? soldUnit.mrp,
        };
        const inventory = normalizeInventoryRecords(
            state.inventory.map(item => (item.id === soldUnit.id ? reactivated : item)),
        );
        const inventoryLogs = prependInventoryLogs(
            state.inventoryLogs,
            [{
                inventoryItemId: soldUnit.id,
                productName: getProductName(state.productTypes, soldUnit.productTypeId),
                change: 1,
                newQuantity: 1,
                reason: options?.reason || 'Battery returned to inventory',
                referenceId: options?.referenceId,
            }],
            nowIso,
        );
        return { item: reactivated, inventory, inventoryLogs };
    }

    const created: InventoryItem = {
        ...newItem,
        id: `INV${uniqueSuffix()}`,
        firmId: sharedInventoryFirmId(),
        serialNumber,
        stock: 1,
    };
    const inventory = [...state.inventory, created];
    const inventoryLogs = prependInventoryLogs(
        state.inventoryLogs,
        [{
            inventoryItemId: created.id,
            productName: getProductName(state.productTypes, created.productTypeId),
            change: 1,
            newQuantity: 1,
            reason: options?.reason || 'Battery added to inventory',
            referenceId: options?.referenceId,
        }],
        nowIso,
    );
    return { item: created, inventory, inventoryLogs };
}

export function applyUpdateStockQuantity(
    state: StockState,
    inventoryItemId: string,
    quantityToAdd: number,
    nowIso = new Date().toISOString(),
): {
    changed: boolean;
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
} {
    if (typeof quantityToAdd !== 'number' || !Number.isFinite(quantityToAdd)) {
        throw new DomainValidationError('Quantity change must be a valid number.');
    }
    const item = state.inventory.find(i => i.id === inventoryItemId);
    if (!item) {
        throw new DomainValidationError('Inventory item not found');
    }
    if (isSerialTrackedItem(item) && quantityToAdd > 0) {
        throw new DomainValidationError('Add new batteries by scanning each serial number.');
    }

    let newQuantity = item.stock + quantityToAdd;
    if (isSerialTrackedItem(item)) {
        newQuantity = clampSerialStock(newQuantity);
    }
    if (newQuantity < 0) {
        throw new DomainValidationError(`Cannot reduce stock below 0. Current stock: ${item.stock}`);
    }
    if (newQuantity === item.stock) {
        return { changed: false, inventory: state.inventory, inventoryLogs: state.inventoryLogs };
    }

    const inventory = normalizeInventoryRecords(
        state.inventory.map(invItem =>
            invItem.id === inventoryItemId ? { ...invItem, stock: newQuantity } : invItem,
        ),
    );
    const inventoryLogs = prependInventoryLogs(
        state.inventoryLogs,
        [{
            inventoryItemId: item.id,
            productName: getProductName(state.productTypes, item.productTypeId),
            change: newQuantity - item.stock,
            newQuantity,
            reason: quantityToAdd < 0 ? 'Stock Reduction/Transfer' : 'Stock Addition',
        }],
        nowIso,
    );
    return { changed: true, inventory, inventoryLogs };
}

export function applyAdjustStock(
    state: StockState,
    inventoryItemId: string,
    newQuantity: number,
    reason: string,
    nowIso = new Date().toISOString(),
): {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
} {
    if (typeof newQuantity !== 'number' || !Number.isFinite(newQuantity) || newQuantity < 0) {
        throw new DomainValidationError('Stock quantity cannot be negative');
    }
    const itemToAdjust = state.inventory.find(item => item.id === inventoryItemId);
    if (!itemToAdjust) {
        throw new DomainValidationError('Inventory item not found');
    }
    if (isSerialTrackedItem(itemToAdjust) && newQuantity > 1) {
        throw new DomainValidationError('Serial-tracked batteries can only be in stock (1) or sold (0).');
    }

    const inventory = normalizeInventoryRecords(
        state.inventory.map(item => (item.id === inventoryItemId ? { ...item, stock: newQuantity } : item)),
    );
    const inventoryLogs = prependInventoryLogs(
        state.inventoryLogs,
        [{
            inventoryItemId,
            productName: getProductName(state.productTypes, itemToAdjust.productTypeId),
            change: newQuantity - itemToAdjust.stock,
            newQuantity,
            reason: `Stock Adjustment: ${reason}`,
        }],
        nowIso,
    );
    return { inventory, inventoryLogs };
}

export function applyStockTake(
    state: StockState,
    adjustments: StockTakeAdjustment[],
    nowIso = new Date().toISOString(),
): {
    changed: boolean;
    adjustedCount: number;
    sessionId: string;
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
} {
    if (!Array.isArray(adjustments)) {
        throw new DomainValidationError('Adjustments must be an array.');
    }
    for (const adj of adjustments) {
        if (!adj || typeof adj.inventoryItemId !== 'string' || typeof adj.countedQty !== 'number' || !Number.isFinite(adj.countedQty) || adj.countedQty < 0) {
            throw new DomainValidationError('Each stock take adjustment must have a valid non-negative counted quantity.');
        }
    }

    const sessionId = `STK-${Date.now()}`;
    const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
    const adjustmentMap = new Map(adjustments.map(a => [a.inventoryItemId, a]));

    const updated = state.inventory.map(item => {
        const adj = adjustmentMap.get(item.id);
        if (!adj) return item;

        const countedQty = isSerialTrackedItem(item) ? clampSerialStock(adj.countedQty) : adj.countedQty;
        if (countedQty === item.stock) return item;

        const change = countedQty - item.stock;
        pendingLogs.push({
            inventoryItemId: item.id,
            productName: getProductName(state.productTypes, item.productTypeId),
            change,
            newQuantity: countedQty,
            reason: `Stock Take ${sessionId}`,
            referenceId: sessionId,
        });
        return { ...item, stock: countedQty };
    });

    if (pendingLogs.length === 0) {
        return {
            changed: false,
            adjustedCount: 0,
            sessionId,
            inventory: state.inventory,
            inventoryLogs: state.inventoryLogs,
        };
    }

    return {
        changed: true,
        adjustedCount: pendingLogs.length,
        sessionId,
        inventory: normalizeInventoryRecords(updated),
        inventoryLogs: prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso),
    };
}

// ---------------------------------------------------------------------------
// Warranty & Transaction Commands
// ---------------------------------------------------------------------------

export function buildWarrantyLogsForTransaction(transaction: Transaction): WarrantyLog[] {
    const newLogs: WarrantyLog[] = [];
    for (const item of transaction.items) {
        if (item.serialNumbers && !item.isBuyback && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = parseTransactionSerials(item.serialNumbers);
            for (const serial of serials) {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0,
                );
                newLogs.push({
                    id: `WTY-${uniqueSuffix()}`,
                    transactionId: transaction.id,
                    inventoryId: item.id,
                    productName: item.name,
                    serialNumber: serial,
                    customerName: transaction.customerName,
                    customerPhone: transaction.customerPhone || '',
                    saleDate: transaction.date,
                    saleCategory: transaction.saleCategory,
                    vehicleNumber: transaction.vehicleNumber,
                    vehicleModel: transaction.vehicleModel,
                    guaranteePeriodMonths: item.guaranteePeriodMonths || 0,
                    guaranteeEndDate,
                    warrantyPeriodMonths: item.warrantyPeriodMonths || 0,
                    warrantyEndDate,
                });
            }
        }
    }
    return newLogs;
}

export interface TransactionState {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    transactions: Transaction[];
    warrantyLogs: WarrantyLog[];
    scrapInventory: ScrapItem[];
    productTypes: ProductType[];
}

/** Reject a stock movement that would oversell, or put a serial in stock twice. */
function assertStockChangeAllowed(invItem: InventoryItem | undefined, change: number, name: string): void {
    if (!invItem) {
        // A return or reversal may refer to a batch that has since been deleted.
        if (change >= 0) return;
        throw new DomainValidationError(
            `Insufficient stock: "${name}" is no longer in inventory.`, undefined, 'missing_inventory',
        );
    }
    if (invItem.stock + change < 0) {
        const label = invItem.serialNumber ? `${name} (SN: ${invItem.serialNumber})` : name;
        throw new DomainValidationError(
            `Insufficient stock for ${label}: ${invItem.stock} available, need ${Math.abs(change)}.`,
            undefined, 'insufficient_stock',
        );
    }
    if (change > 0 && isSerialTrackedItem(invItem) && invItem.stock + change > 1) {
        throw new DomainValidationError(
            `Serial "${invItem.serialNumber}" is already in stock and cannot be returned again.`,
            undefined, 'serial_already_in_stock',
        );
    }
}

/**
 * Scrap entries for the buyback lines of a finalized sale. Skipped when the
 * transaction already produced its scrap (sale -> quotation -> sale edits).
 */
function buildBuybackScrap(transaction: Transaction, existing: ScrapItem[]): ScrapItem[] {
    if (existing.some(s => s.sourceTransactionId === transaction.id)) return [];
    return transaction.items.filter(item => item.isBuyback).map(item => ({
        id: `SCRAP${uniqueSuffix()}`,
        date: transaction.date,
        sourceTransactionId: transaction.id,
        productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
        category: item.buybackCapacity?.includes('Ah') ? 'Battery' as const : 'Other' as const,
        quantity: item.quantity,
        purchasePrice: Math.abs(item.price),
        status: 'In Stock' as const,
        notes: `Buyback from ${transaction.customerName}`,
    }));
}

export function applyAddTransaction(
    state: TransactionState,
    newTransactionData: Omit<Transaction, 'id'>,
    id?: string,
    nowIso = new Date().toISOString(),
    reasonOverride?: string,
): {
    transaction: Transaction;
    mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
        scrapInventory?: ScrapItem[];
    };
} {
    if (!newTransactionData || typeof newTransactionData !== 'object' || !Array.isArray(newTransactionData.items)) {
        throw new DomainValidationError('Invalid transaction payload.');
    }

    const txId = id && typeof id === 'string' && id.trim() ? id.trim() : `TRN${uniqueSuffix()}`;
    if (state.transactions.some(t => t.id === txId)) {
        throw new DomainValidationError(`Transaction "${txId}" already exists.`, undefined, 'duplicate_transaction');
    }
    const newTransaction: Transaction = { ...newTransactionData, id: txId };
    const isReturn = newTransaction.type === 'Return';

    const mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
        scrapInventory?: ScrapItem[];
    } = {
        transactions: [newTransaction, ...state.transactions],
    };

    if (!isNonSaleStatus(newTransaction.status)) {
        // Validate unique serials across non-buyback items
        const cartSerials = newTransaction.items
            .filter(i => !i.isBuyback)
            .flatMap(i => parseTransactionSerials(i.serialNumbers));
        const serialErr = validateUniqueCartSerials(cartSerials);
        if (serialErr) {
            throw new DomainValidationError(serialErr, undefined, 'duplicate_serial');
        }

        // Aggregate quantities per inventory item ID
        const qtyByItemId = new Map<string, { quantity: number; name: string }>();
        for (const item of newTransaction.items) {
            if (item.isCustom || item.isBuyback) continue;
            if (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
                throw new DomainValidationError(`Invalid quantity for item ${item.name || item.id}.`);
            }
            const existing = qtyByItemId.get(item.id);
            if (existing) {
                existing.quantity += item.quantity;
            } else {
                qtyByItemId.set(item.id, { quantity: item.quantity, name: item.name });
            }
        }

        // Validate non-negative stock invariant before mutating
        for (const [itemId, { quantity, name }] of qtyByItemId.entries()) {
            assertStockChangeAllowed(
                state.inventory.find(i => i.id === itemId),
                isReturn ? quantity : -quantity,
                name || itemId,
            );
        }

        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(
            state.inventory.map(invItem => {
                const entry = qtyByItemId.get(invItem.id);
                if (!entry) return invItem;
                const quantityChange = isReturn ? entry.quantity : -entry.quantity;
                const newStock = isSerialTrackedItem(invItem)
                    ? clampSerialStock(invItem.stock + quantityChange)
                    : invItem.stock + quantityChange;
                pendingLogs.push({
                    inventoryItemId: invItem.id,
                    productName: getProductName(state.productTypes, invItem.productTypeId),
                    change: newStock - invItem.stock,
                    newQuantity: newStock,
                    reason: reasonOverride || (isReturn ? 'Sales Return' : 'Sale'),
                    referenceId: newTransaction.id,
                });
                return { ...invItem, stock: newStock };
            }),
        );

        if (pendingLogs.length > 0) {
            mutated.inventory = updatedInventory;
            mutated.inventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso);
        }

        if (isReturn && newTransaction.originalTransactionId) {
            const returnedSerials = new Set(
                newTransaction.items.flatMap(item => parseTransactionSerials(item.serialNumbers)),
            );
            if (returnedSerials.size > 0) {
                mutated.warrantyLogs = state.warrantyLogs.filter(
                    log =>
                        !(
                            log.transactionId === newTransaction.originalTransactionId &&
                            returnedSerials.has(log.serialNumber)
                        ),
                );
            }
        } else if (!isReturn) {
            const addedWarranty = buildWarrantyLogsForTransaction(newTransaction);
            if (addedWarranty.length > 0) {
                mutated.warrantyLogs = [...state.warrantyLogs, ...addedWarranty];
            }
        }

        const newScrapItems = buildBuybackScrap(newTransaction, state.scrapInventory);
        if (newScrapItems.length > 0) {
            mutated.scrapInventory = [...state.scrapInventory, ...newScrapItems];
        }
    }

    return { transaction: newTransaction, mutated };
}

export function applyConvertQuotationToSale(
    state: TransactionState,
    quotationId: string,
    saleData: Omit<Transaction, 'id'>,
    id?: string,
    nowIso = new Date().toISOString(),
): {
    transaction: Transaction;
    mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
        scrapInventory?: ScrapItem[];
    };
} {
    const quotation = state.transactions.find(t => t.id === quotationId);
    if (!quotation) {
        throw new DomainValidationError('Quotation not found.');
    }
    if (quotation.status === 'Converted' || quotation.convertedToTransactionId) {
        throw new DomainValidationError('This quotation has already been converted to an invoice.', undefined, 'already_converted');
    }
    if (!isNonSaleStatus(quotation.status)) {
        throw new DomainValidationError('Only quotations can be converted to an invoice.', undefined, 'invalid_conversion');
    }
    if (!saleData || typeof saleData !== 'object' || !Array.isArray(saleData.items)) {
        throw new DomainValidationError('Invalid sale payload.');
    }

    const normalizedSale: Omit<Transaction, 'id'> = {
        ...saleData,
        type: 'Sale',
        status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
        validUntil: undefined,
    };

    const result = applyAddTransaction(state, normalizedSale, id, nowIso, 'Sale from Quotation');
    result.mutated.transactions = [
        result.transaction,
        ...state.transactions.map(t =>
            t.id === quotation.id
                ? { ...t, status: 'Converted' as const, convertedToTransactionId: result.transaction.id }
                : t,
        ),
    ];

    return result;
}

export function applyUpdateTransaction(
    state: TransactionState,
    originalTransactionId: string,
    updatedTransactionData: Omit<Transaction, 'id'>,
    nowIso = new Date().toISOString(),
): {
    transaction: Transaction;
    mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
        scrapInventory?: ScrapItem[];
    };
} {
    const originalTransaction = state.transactions.find(t => t.id === originalTransactionId);
    if (!originalTransaction) {
        throw new DomainValidationError('Transaction not found.');
    }
    if (!updatedTransactionData || !Array.isArray(updatedTransactionData.items)) {
        throw new DomainValidationError('Invalid transaction payload.');
    }

    const wasQuotation = isNonSaleStatus(originalTransaction.status);
    const isNowSale = isFinalizedSaleStatus(updatedTransactionData.status);
    const wasReturn = originalTransaction.type === 'Return';
    const isNowReturn = updatedTransactionData.type === 'Return';

    if (isNowSale) {
        const cartSerials = updatedTransactionData.items
            .filter(i => !i.isBuyback)
            .flatMap(i => parseTransactionSerials(i.serialNumbers));
        const serialErr = validateUniqueCartSerials(cartSerials);
        if (serialErr) {
            throw new DomainValidationError(serialErr, undefined, 'duplicate_serial');
        }
    }

    const aggregateQuantities = (items: Transaction['items']) => {
        const map = new Map<string, number>();
        for (const i of items) {
            if (i.isCustom || i.isBuyback) continue;
            if (typeof i.quantity !== 'number' || !Number.isFinite(i.quantity) || i.quantity < 0) {
                throw new DomainValidationError(`Invalid quantity for item ${i.name || i.id}.`);
            }
            map.set(i.id, (map.get(i.id) || 0) + i.quantity);
        }
        return map;
    };

    const originalQuantities = aggregateQuantities(originalTransaction.items);
    const updatedQuantities = aggregateQuantities(updatedTransactionData.items);
    const allItemIds = new Set([...originalQuantities.keys(), ...updatedQuantities.keys()]);

    const stockAdjustments = new Map<string, number>();
    for (const itemId of allItemIds) {
        // Signed stock effect of original transaction: Sale reduced stock (-qty), Return added stock (+qty)
        const originalEffect = wasQuotation ? 0 : (wasReturn ? 1 : -1) * (originalQuantities.get(itemId) || 0);
        const updatedEffect = isNowSale ? (isNowReturn ? 1 : -1) * (updatedQuantities.get(itemId) || 0) : 0;
        // Delta to apply to current inventory = updatedEffect - originalEffect
        const adjustment = updatedEffect - originalEffect;
        if (adjustment !== 0) stockAdjustments.set(itemId, adjustment);
    }

    // Validate non-negative stock invariant before mutating
    for (const [itemId, change] of stockAdjustments.entries()) {
        const invItem = state.inventory.find(i => i.id === itemId);
        assertStockChangeAllowed(
            invItem,
            change,
            invItem ? getProductName(state.productTypes, invItem.productTypeId) : itemId,
        );
    }

    const updatedTransaction: Transaction = { ...updatedTransactionData, id: originalTransaction.id };
    const mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
        scrapInventory?: ScrapItem[];
    } = {
        transactions: state.transactions.map(t => (t.id === originalTransaction.id ? updatedTransaction : t)),
    };

    if (stockAdjustments.size > 0) {
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(
            state.inventory.map(invItem => {
                if (!stockAdjustments.has(invItem.id)) return invItem;
                const change = stockAdjustments.get(invItem.id) ?? 0;
                const newStock = isSerialTrackedItem(invItem)
                    ? clampSerialStock(invItem.stock + change)
                    : invItem.stock + change;
                pendingLogs.push({
                    inventoryItemId: invItem.id,
                    productName: getProductName(state.productTypes, invItem.productTypeId),
                    change: newStock - invItem.stock,
                    newQuantity: newStock,
                    reason: wasQuotation ? 'Sale from Quotation' : 'Sale Updated',
                    referenceId: originalTransaction.id,
                });
                return { ...invItem, stock: newStock };
            }),
        );
        if (pendingLogs.length > 0) {
            mutated.inventory = updatedInventory;
            mutated.inventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso);
        }
    }

    if (wasQuotation && isNowSale) {
        const newScrapItems = buildBuybackScrap(updatedTransaction, state.scrapInventory);
        if (newScrapItems.length > 0) {
            mutated.scrapInventory = [...state.scrapInventory, ...newScrapItems];
        }
    }

    const filteredWarranty = state.warrantyLogs.filter(log => log.transactionId !== originalTransaction.id);
    const addedWarranty = isNowSale && updatedTransaction.type !== 'Return'
        ? buildWarrantyLogsForTransaction(updatedTransaction)
        : [];
    const nextWarrantyLogs = [...filteredWarranty, ...addedWarranty];
    if (filteredWarranty.length !== state.warrantyLogs.length || addedWarranty.length > 0) {
        mutated.warrantyLogs = nextWarrantyLogs;
    }

    return { transaction: updatedTransaction, mutated };
}

export function checkTransactionDeleteReversal(
    transaction: Transaction,
    inventory: InventoryItem[],
): { ok: boolean; warnings: string[] } {
    const warnings: string[] = [];
    if (isNonSaleStatus(transaction.status)) return { ok: true, warnings };

    const isReturn = transaction.type === 'Return';
    const qtyByItemId = new Map<string, { quantity: number; name: string }>();
    for (const item of transaction.items) {
        if (item.isCustom || item.isBuyback) continue;
        const existing = qtyByItemId.get(item.id);
        if (existing) existing.quantity += item.quantity;
        else qtyByItemId.set(item.id, { quantity: item.quantity, name: item.name });
    }

    for (const [itemId, { quantity, name }] of qtyByItemId.entries()) {
        const invItem = inventory.find(i => i.id === itemId);
        if (!invItem) continue;
        const stockChange = isReturn ? -quantity : quantity;
        if (invItem.stock + stockChange < 0) {
            warnings.push(`${name}: would result in negative stock (${invItem.stock} available, need ${quantity})`);
        }
    }
    return { ok: warnings.length === 0, warnings };
}

export function applyDeleteTransaction(
    state: TransactionState,
    transactionId: string,
    nowIso = new Date().toISOString(),
): {
    deletedTransaction: Transaction;
    mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
    };
} {
    const transaction = state.transactions.find(t => t.id === transactionId);
    if (!transaction) {
        throw new DomainValidationError('Transaction not found.');
    }

    const check = checkTransactionDeleteReversal(transaction, state.inventory);
    if (!check.ok) {
        throw new DomainValidationError(
            `Cannot delete transaction: ${check.warnings.join('; ')}`,
            check.warnings,
            'insufficient_stock',
        );
    }

    const mutated: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        warrantyLogs?: WarrantyLog[];
    } = {
        transactions: state.transactions.filter(t => t.id !== transactionId),
    };

    if (!isNonSaleStatus(transaction.status)) {
        const isReturn = transaction.type === 'Return';
        const qtyByItemId = new Map<string, number>();
        for (const item of transaction.items) {
            if (item.isCustom || item.isBuyback) continue;
            qtyByItemId.set(item.id, (qtyByItemId.get(item.id) || 0) + item.quantity);
        }

        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(
            state.inventory.map(invItem => {
                const qty = qtyByItemId.get(invItem.id);
                if (!qty) return invItem;
                const quantityChange = isReturn ? -qty : qty;
                const newStock = isSerialTrackedItem(invItem)
                    ? clampSerialStock(invItem.stock + quantityChange)
                    : invItem.stock + quantityChange;
                pendingLogs.push({
                    inventoryItemId: invItem.id,
                    productName: getProductName(state.productTypes, invItem.productTypeId),
                    change: newStock - invItem.stock,
                    newQuantity: newStock,
                    reason: `Delete reversal: ${transaction.id}`,
                    referenceId: transaction.id,
                });
                return { ...invItem, stock: newStock };
            }),
        );
        if (pendingLogs.length > 0) {
            mutated.inventory = updatedInventory;
            mutated.inventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso);
        }
    }

    const nextWarrantyLogs = state.warrantyLogs.filter(log => log.transactionId !== transactionId);
    if (nextWarrantyLogs.length !== state.warrantyLogs.length) {
        mutated.warrantyLogs = nextWarrantyLogs;
    }

    return { deletedTransaction: transaction, mutated };
}

// ---------------------------------------------------------------------------
// Purchase Commands
// ---------------------------------------------------------------------------

export function purchaseItemsEqual(a: PurchaseItem[], b: PurchaseItem[]): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

export function isStockAffectingPurchaseChange(original: Purchase, updated: Purchase): boolean {
    return (
        original.status !== updated.status ||
        original.date !== updated.date ||
        !purchaseItemsEqual(original.items, updated.items)
    );
}

export function findBatchesForPurchaseItem(
    purchase: Purchase,
    item: PurchaseItem,
    currentInventory: InventoryItem[],
): InventoryItem[] {
    if (item.serialNumbers && item.serialNumbers.length > 0) {
        const serialSet = new Set(item.serialNumbers.map(s => normalizeSerial(s).toLowerCase()).filter(Boolean));
        return currentInventory.filter(inv =>
            inv.serialNumber && serialSet.has(normalizeSerial(inv.serialNumber).toLowerCase()),
        );
    }
    return currentInventory.filter(
        inv =>
            inv.productTypeId === item.productTypeId &&
            inv.purchaseDate === purchase.date &&
            inv.purchasePrice === item.unitPrice &&
            inv.mrp === item.mrp &&
            inv.type === item.type &&
            (inv.batchNumber?.toLowerCase() || '') === (item.batchNumber?.toLowerCase() || '') &&
            inv.supplierId === purchase.supplierId &&
            !inv.serialNumber,
    );
}

/**
 * Aggregate net inventory log changes for a purchase so repeated edits/reverts
 * only inspect the currently active stock contributed by that purchase.
 */
function getNetPurchaseLogs(purchaseId: string, inventoryLogs: InventoryLog[]): { inventoryItemId: string; productName: string; change: number }[] {
    const map = new Map<string, { productName: string; change: number }>();
    for (const log of inventoryLogs) {
        if (log.referenceId !== purchaseId) continue;
        const prev = map.get(log.inventoryItemId);
        if (prev) {
            prev.change += log.change;
        } else {
            map.set(log.inventoryItemId, { productName: log.productName, change: log.change });
        }
    }
    return [...map.entries()]
        .filter(([, v]) => v.change > 0)
        .map(([inventoryItemId, v]) => ({ inventoryItemId, productName: v.productName, change: v.change }));
}

/**
 * Read-only validation check for whether a purchase's stock can be reverted.
 * Never mutates inventory or logs.
 */
export function validatePurchaseRevert(
    purchase: Purchase,
    inventory: InventoryItem[],
    inventoryLogs: InventoryLog[],
): { ok: boolean; error?: string } {
    if (purchase.status !== 'Received') return { ok: true };

    const activePurchaseLogs = getNetPurchaseLogs(purchase.id, inventoryLogs);
    if (activePurchaseLogs.length > 0) {
        for (const log of activePurchaseLogs) {
            const invItem = inventory.find(i => i.id === log.inventoryItemId);
            if (!invItem || invItem.stock < log.change) {
                return {
                    ok: false,
                    error: 'Cannot revert purchase: stock from this bill has been partially sold or transferred.',
                };
            }
        }
        return { ok: true };
    }

    for (const item of purchase.items) {
        const batches = findBatchesForPurchaseItem(purchase, item, inventory);
        const qtyToRevert = item.serialNumbers?.length || item.quantity;
        const available = batches.reduce((sum, b) => sum + b.stock, 0);
        if (available < qtyToRevert) {
            return {
                ok: false,
                error: 'Cannot revert purchase: matching stock is no longer available.',
            };
        }
    }
    return { ok: true };
}

export function revertPurchaseStockPure(
    state: StockState,
    purchase: Purchase,
    nowIso = new Date().toISOString(),
): {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    changed: boolean;
} {
    if (purchase.status !== 'Received') {
        return { inventory: state.inventory, inventoryLogs: state.inventoryLogs, changed: false };
    }

    const validation = validatePurchaseRevert(purchase, state.inventory, state.inventoryLogs);
    if (!validation.ok) {
        throw new DomainValidationError(validation.error!, undefined, 'stock_in_use');
    }

    const activePurchaseLogs = getNetPurchaseLogs(purchase.id, state.inventoryLogs);
    const working = state.inventory.map(i => ({ ...i }));
    const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];

    if (activePurchaseLogs.length > 0) {
        for (const log of activePurchaseLogs) {
            const idx = working.findIndex(i => i.id === log.inventoryItemId);
            if (idx >= 0) {
                const newStock = working[idx].stock - log.change;
                pendingLogs.push({
                    inventoryItemId: log.inventoryItemId,
                    productName: log.productName,
                    change: -log.change,
                    newQuantity: Math.max(0, newStock),
                    reason: `Purchase reversal ${purchase.supplierInvoiceNumber || purchase.id}`,
                    referenceId: purchase.id,
                });
                if (newStock <= 0 && working[idx].serialNumber) {
                    working.splice(idx, 1);
                } else {
                    working[idx] = { ...working[idx], stock: Math.max(0, newStock) };
                }
            }
        }
        return {
            inventory: working.filter(i => i.stock > 0 || !i.serialNumber),
            inventoryLogs: prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso),
            changed: pendingLogs.length > 0,
        };
    }

    for (const item of purchase.items) {
        const batches = findBatchesForPurchaseItem(purchase, item, working);
        let remaining = item.serialNumbers?.length || item.quantity;
        for (const batch of batches) {
            if (remaining <= 0) break;
            const idx = working.findIndex(i => i.id === batch.id);
            if (idx < 0) continue;
            const reduction = Math.min(remaining, working[idx].stock);
            const newStock = working[idx].stock - reduction;
            pendingLogs.push({
                inventoryItemId: batch.id,
                productName: getProductName(state.productTypes, batch.productTypeId),
                change: -reduction,
                newQuantity: newStock,
                reason: `Purchase reversal ${purchase.supplierInvoiceNumber || purchase.id}`,
                referenceId: purchase.id,
            });
            if (newStock <= 0 && working[idx].serialNumber) {
                working.splice(idx, 1);
            } else {
                working[idx] = { ...working[idx], stock: newStock };
            }
            remaining -= reduction;
        }
    }

    return {
        inventory: working.filter(i => i.stock > 0 || !i.serialNumber),
        inventoryLogs: prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso),
        changed: pendingLogs.length > 0,
    };
}

export function applyPurchaseStockPure(
    state: StockState,
    purchase: Purchase,
    nowIso = new Date().toISOString(),
): {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    changed: boolean;
} {
    if (purchase.status !== 'Received') {
        return { inventory: state.inventory, inventoryLogs: state.inventoryLogs, changed: false };
    }

    // Validate no duplicate serials within the purchase itself
    const allSerials: string[] = [];
    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
        allSerials.push(...serials);
    }
    const dupes = findDuplicateSerials(allSerials);
    if (dupes.length > 0) {
        throw new DomainValidationError(`Duplicate serial number(s) in purchase: ${dupes.join(', ')}`);
    }

    let workingInventory = state.inventory;
    let workingLogs = state.inventoryLogs;
    let changed = false;

    const stockOptions = {
        referenceId: purchase.id,
        reason: `Purchase ${purchase.supplierInvoiceNumber || purchase.id}`,
    };

    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
        for (const sn of serials) {
            const applied = applyAddStock(
                { inventory: workingInventory, inventoryLogs: workingLogs, productTypes: state.productTypes },
                {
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
                },
                stockOptions,
                nowIso,
            );
            workingInventory = applied.inventory;
            workingLogs = applied.inventoryLogs;
            changed = true;
        }
    }

    return { inventory: workingInventory, inventoryLogs: workingLogs, changed };
}

export interface PurchaseState {
    purchases: Purchase[];
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    productTypes: ProductType[];
}

export function applyAddPurchase(
    state: PurchaseState,
    newPurchase: Omit<Purchase, 'id'>,
    id?: string,
    nowIso = new Date().toISOString(),
): {
    purchase: Purchase;
    mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    };
} {
    if (!newPurchase || typeof newPurchase !== 'object' || !Array.isArray(newPurchase.items)) {
        throw new DomainValidationError('Invalid purchase payload.');
    }
    const purchase: Purchase = {
        ...newPurchase,
        id: id && typeof id === 'string' && id.trim() ? id.trim() : `PUR${uniqueSuffix()}`,
    };
    const mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    } = {
        purchases: [purchase, ...state.purchases],
    };

    if (purchase.status === 'Received') {
        const applied = applyPurchaseStockPure(
            { inventory: state.inventory, inventoryLogs: state.inventoryLogs, productTypes: state.productTypes },
            purchase,
            nowIso,
        );
        if (applied.changed) {
            mutated.inventory = applied.inventory;
            mutated.inventoryLogs = applied.inventoryLogs;
        }
    }

    return { purchase, mutated };
}

export function applyImportPurchases(
    state: PurchaseState,
    drafts: Omit<Purchase, 'id'>[],
    nowIso = new Date().toISOString(),
): {
    imported: Purchase[];
    mutated: {
        purchases?: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    };
} {
    if (!Array.isArray(drafts)) {
        throw new DomainValidationError('Drafts must be an array.');
    }
    if (drafts.length === 0) {
        return { imported: [], mutated: {} };
    }

    const baseTs = Date.now();
    const imported: Purchase[] = drafts.map((draft, idx) => {
        if (!draft || typeof draft !== 'object' || !Array.isArray(draft.items)) {
            throw new DomainValidationError(`Invalid purchase draft at index ${idx}.`);
        }
        return {
            ...draft,
            id: `PUR${baseTs}-${idx}`,
        };
    });

    let workingInventory = state.inventory;
    let workingLogs = state.inventoryLogs;
    let stockChanged = false;

    for (const purchase of imported) {
        if (purchase.status === 'Received') {
            const applied = applyPurchaseStockPure(
                { inventory: workingInventory, inventoryLogs: workingLogs, productTypes: state.productTypes },
                purchase,
                nowIso,
            );
            workingInventory = applied.inventory;
            workingLogs = applied.inventoryLogs;
            if (applied.changed) stockChanged = true;
        }
    }

    const mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    } = {
        purchases: [...imported, ...state.purchases],
    };
    if (stockChanged) {
        mutated.inventory = workingInventory;
        mutated.inventoryLogs = workingLogs;
    }

    return { imported, mutated };
}

export function applyUpdatePurchase(
    state: PurchaseState,
    updatedPurchase: Purchase,
    nowIso = new Date().toISOString(),
): {
    purchase: Purchase;
    mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    };
} {
    if (!updatedPurchase || typeof updatedPurchase !== 'object' || !updatedPurchase.id) {
        throw new DomainValidationError('Invalid purchase payload.');
    }
    const original = state.purchases.find(p => p.id === updatedPurchase.id);
    if (!original) {
        throw new DomainValidationError('Purchase not found.');
    }

    const stockAffecting = isStockAffectingPurchaseChange(original, updatedPurchase);
    let workingInventory = state.inventory;
    let workingLogs = state.inventoryLogs;
    let stockChanged = false;

    // Step 1: Revert old stock against current inventory -> produces post-revert inventory state
    if (original.status === 'Received' && stockAffecting) {
        const reverted = revertPurchaseStockPure(
            { inventory: workingInventory, inventoryLogs: workingLogs, productTypes: state.productTypes },
            original,
            nowIso,
        );
        workingInventory = reverted.inventory;
        workingLogs = reverted.inventoryLogs;
        if (reverted.changed) stockChanged = true;
    }

    // Step 2: Apply new stock against POST-REVERT inventory (unchanged serials preserved; true duplicates rejected)
    if (updatedPurchase.status === 'Received' && (stockAffecting || original.status !== 'Received')) {
        const applied = applyPurchaseStockPure(
            { inventory: workingInventory, inventoryLogs: workingLogs, productTypes: state.productTypes },
            updatedPurchase,
            nowIso,
        );
        workingInventory = applied.inventory;
        workingLogs = applied.inventoryLogs;
        if (applied.changed) stockChanged = true;
    }

    const mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    } = {
        purchases: state.purchases.map(p => (p.id === updatedPurchase.id ? updatedPurchase : p)),
    };
    if (stockChanged) {
        mutated.inventory = workingInventory;
        mutated.inventoryLogs = workingLogs;
    }

    return { purchase: updatedPurchase, mutated };
}

export function applyDeletePurchase(
    state: PurchaseState,
    purchaseId: string,
    nowIso = new Date().toISOString(),
): {
    deletedPurchase: Purchase;
    mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    };
} {
    const purchase = state.purchases.find(p => p.id === purchaseId);
    if (!purchase) {
        throw new DomainValidationError('Purchase not found.');
    }

    const mutated: {
        purchases: Purchase[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
    } = {
        purchases: state.purchases.filter(p => p.id !== purchaseId),
    };

    if (purchase.status === 'Received') {
        const reverted = revertPurchaseStockPure(
            { inventory: state.inventory, inventoryLogs: state.inventoryLogs, productTypes: state.productTypes },
            purchase,
            nowIso,
        );
        if (reverted.changed) {
            mutated.inventory = reverted.inventory;
            mutated.inventoryLogs = reverted.inventoryLogs;
        }
    }

    return { deletedPurchase: purchase, mutated };
}

// ---------------------------------------------------------------------------
// Reminder Sync Command
// ---------------------------------------------------------------------------

export interface ReminderSyncState {
    transactions: Transaction[];
    purchases: Purchase[];
    inventory: InventoryItem[];
    productTypes: ProductType[];
    appNotifications: AppNotification[];
    notificationSyncKey: string;
}

function getUpcomingDuesLocal<T extends { paymentDueDate?: string; date: string }>(
    items: T[],
    getDueAmount: (item: T) => number,
    now: Date,
    withinDays = 7,
): (T & { dueAmount: number; daysUntilDue: number })[] {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);

    return items
        .map(item => {
            const dueAmount = getDueAmount(item);
            if (dueAmount <= 0) return null;
            const dueDate = new Date(item.paymentDueDate || item.date);
            dueDate.setHours(0, 0, 0, 0);
            const daysUntilDue = Math.floor((dueDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
            if (daysUntilDue < 0 || daysUntilDue > withinDays) return null;
            return { ...item, dueAmount, daysUntilDue };
        })
        .filter((x): x is T & { dueAmount: number; daysUntilDue: number } => x !== null)
        .sort((a, b) => a.daysUntilDue - b.daysUntilDue);
}

export function computeReminderSyncKey(
    transactions: Transaction[],
    purchases: Purchase[],
    now = new Date(),
): {
    syncKey: string;
    upcomingReceivables: (Transaction & { dueAmount: number; daysUntilDue: number })[];
    upcomingPayables: (Purchase & { dueAmount: number; daysUntilDue: number })[];
    overdueReceivables: Transaction[];
} {
    const upcomingReceivables = getUpcomingDuesLocal<Transaction>(
        transactions.filter(t => t.status === 'Due'),
        t => t.total - t.payments.reduce((s, p) => s + p.amount, 0),
        now,
    );
    const upcomingPayables = getUpcomingDuesLocal<Purchase>(
        purchases.filter(p => p.paymentStatus === 'Due' || p.paymentStatus === 'Partial'),
        p => p.totalAmount - p.paidAmount,
        now,
    );
    const overdueReceivables = transactions.filter(t => {
        if (t.status !== 'Due') return false;
        const due = t.total - t.payments.reduce((s, p) => s + p.amount, 0);
        if (due <= 0) return false;
        const dueDate = new Date(t.paymentDueDate || t.date);
        return dueDate < now;
    });

    const syncKey = `${upcomingReceivables.length}-${upcomingPayables.length}-${overdueReceivables.length}-${transactions.length}`;
    return { syncKey, upcomingReceivables, upcomingPayables, overdueReceivables };
}

export function computeDueRemindersSync(
    state: ReminderSyncState,
    now = new Date(),
): {
    changed: boolean;
    mutated: {
        notificationSyncKey?: string;
        appNotifications?: AppNotification[];
    };
} {
    const { syncKey, upcomingReceivables, overdueReceivables } = computeReminderSyncKey(
        state.transactions,
        state.purchases,
        now,
    );

    if (syncKey === state.notificationSyncKey) {
        return { changed: false, mutated: {} };
    }

    const nowIso = now.toISOString();
    const newNotifs: Omit<AppNotification, 'id'>[] = [];

    for (const t of upcomingReceivables) {
        const due = t.total - t.payments.reduce((s, p) => s + p.amount, 0);
        newNotifs.push({
            date: nowIso,
            type: 'due_reminder',
            title: `Collection due: ${t.customerName}`,
            message: `₹${due.toLocaleString('en-IN')} due in ${t.daysUntilDue ?? 0} day(s)`,
            read: false,
            linkPage: 'Sales',
            referenceId: t.id,
        });
    }

    for (const t of overdueReceivables.slice(0, 5)) {
        const due = t.total - t.payments.reduce((s, p) => s + p.amount, 0);
        newNotifs.push({
            date: nowIso,
            type: 'overdue',
            title: `Overdue: ${t.customerName}`,
            message: `₹${due.toLocaleString('en-IN')} overdue on invoice ${t.invoiceNumber || t.id}`,
            read: false,
            linkPage: 'Sales',
            referenceId: t.id,
        });
    }

    const lowStock = state.productTypes.filter(pt => {
        if (!pt.lowStockThreshold) return false;
        const stock = state.inventory
            .filter(i => i.productTypeId === pt.id)
            .reduce((s, i) => s + i.stock, 0);
        return stock <= pt.lowStockThreshold;
    });

    if (lowStock.length > 0) {
        newNotifs.push({
            date: nowIso,
            type: 'low_stock',
            title: `${lowStock.length} product(s) low on stock`,
            message: lowStock.slice(0, 3).map(p => `${p.brandName} ${p.name}`).join(', '),
            read: false,
            linkPage: 'Products',
        });
    }

    const mutated: {
        notificationSyncKey: string;
        appNotifications?: AppNotification[];
    } = {
        notificationSyncKey: syncKey,
    };

    if (newNotifs.length > 0) {
        const existingRefs = new Set(state.appNotifications.map(n => `${n.type}-${n.referenceId || n.title}`));
        const toAdd = newNotifs
            .filter(n => !existingRefs.has(`${n.type}-${n.referenceId || n.title}`))
            .map((n, i) => ({ ...n, id: `NOTIF-${Date.now()}-${i}` }));
        if (toAdd.length > 0) {
            mutated.appNotifications = [...toAdd, ...state.appNotifications].slice(0, MAX_NOTIFICATIONS);
        }
    }

    return { changed: true, mutated };
}
