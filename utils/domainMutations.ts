import {
    InventoryItem,
    InventoryLog,
    ProductType,
    Purchase,
    PurchaseItem,
    ScrapItem,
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
} from './serialNumbers.js';
import { sharedInventoryFirmId } from './sharedInventory.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from './transactionStatus.js';
import { computeWarrantyEnds } from './warrantyDates.js';

export const MAX_INVENTORY_LOGS = 1000;

export type DomainCollectionKey =
    | 'inventory'
    | 'inventoryLogs'
    | 'warrantyLogs'
    | 'scrapInventory'
    | 'transactions'
    | 'purchases';

export interface DomainCollectionsState {
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    warrantyLogs: WarrantyLog[];
    scrapInventory: ScrapItem[];
    transactions: Transaction[];
    purchases: Purchase[];
    productTypes: ProductType[];
}

export interface DomainMutationOptions {
    now?: Date;
    idPrefixSuffix?: () => string;
    stockLogReason?: string;
}

export type DomainErrorCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'STOCK_CONFLICT';

export class DomainMutationError extends Error {
    readonly code: DomainErrorCode;
    readonly status: 400 | 404 | 409;
    readonly details?: string[];

    constructor(
        message: string,
        code: DomainErrorCode,
        status: 400 | 404 | 409,
        details?: string[],
    ) {
        super(message);
        this.name = 'DomainMutationError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

function defaultSuffix(): string {
    return Math.random().toString(36).slice(2, 7);
}

function makeId(prefix: string, nowMs: number, suffixFn: () => string, index?: number): string {
    const idxPart = index !== undefined ? `-${index}` : '';
    return `${prefix}${nowMs}-${suffixFn()}${idxPart}`;
}

function resolveProductName(productTypes: ProductType[], productTypeId: string): string {
    const product = productTypes.find(p => p.id === productTypeId);
    return product ? `${product.brandName} ${product.name}` : 'Unknown Product';
}

export function normalizeInventoryRecords(items: InventoryItem[]): InventoryItem[] {
    return items
        .map(item => isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item)
        .filter(item => item.stock > 0 || isSerialTrackedItem(item));
}

function prependInventoryLogs(
    existing: InventoryLog[],
    pending: Omit<InventoryLog, 'id' | 'date'>[],
    nowIso: string,
    nowMs: number,
    suffixFn: () => string,
): InventoryLog[] {
    if (pending.length === 0) return existing;
    const created: InventoryLog[] = pending.map((log, i) => ({
        id: makeId('LOG-', nowMs, suffixFn, i),
        date: nowIso,
        ...log,
    }));
    // Mirror sequential prepend behavior (last emitted log at index 0) while capping at MAX_INVENTORY_LOGS.
    return [...created.reverse(), ...existing].slice(0, MAX_INVENTORY_LOGS);
}

function buildWarrantyLogsForTransaction(
    transaction: Transaction,
    nowMs: number,
    suffixFn: () => string,
): WarrantyLog[] {
    const newLogs: Omit<WarrantyLog, 'id'>[] = [];
    for (const item of transaction.items) {
        if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = parseTransactionSerials(item.serialNumbers);
            for (const serial of serials) {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0,
                );
                newLogs.push({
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
    return newLogs.map((log, i) => ({
        ...log,
        id: makeId('WTY-', nowMs, suffixFn, i),
    }));
}

function validateTransactionPayload(tx: Omit<Transaction, 'id'>): void {
    if (!tx || typeof tx !== 'object') {
        throw new DomainMutationError('Transaction payload is required.', 'VALIDATION_ERROR', 400);
    }
    if (!Array.isArray(tx.items)) {
        throw new DomainMutationError('Transaction items must be an array.', 'VALIDATION_ERROR', 400);
    }
    if (tx.type !== 'Sale' && tx.type !== 'Return') {
        throw new DomainMutationError('Transaction type must be "Sale" or "Return".', 'VALIDATION_ERROR', 400);
    }
    if (!isFinalizedSaleStatus(tx.status) && !isNonSaleStatus(tx.status)) {
        throw new DomainMutationError(
            'Transaction status must be "Paid", "Due", "Quotation", "Converted", or "Expired".',
            'VALIDATION_ERROR',
            400,
        );
    }
    for (const item of tx.items) {
        if (!item || typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
            throw new DomainMutationError(
                `Invalid quantity for item "${item?.name || 'unknown'}".`,
                'VALIDATION_ERROR',
                400,
            );
        }
    }
}

export interface AddTransactionResult {
    transaction: Transaction;
    collections: Pick<
        DomainCollectionsState,
        'inventory' | 'inventoryLogs' | 'warrantyLogs' | 'scrapInventory' | 'transactions'
    >;
    changedKeys: DomainCollectionKey[];
}

export function applyAddTransaction(
    state: DomainCollectionsState,
    newTransactionData: Omit<Transaction, 'id'> & { id?: string },
    options: DomainMutationOptions = {},
): AddTransactionResult {
    validateTransactionPayload(newTransactionData);

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    const newTransaction: Transaction = {
        ...newTransactionData,
        id: newTransactionData.id?.trim() || makeId('TRN', nowMs, suffixFn),
    };
    const isReturn = newTransaction.type === 'Return';

    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;
    let nextWarrantyLogs = state.warrantyLogs;
    let nextScrapInventory = state.scrapInventory;
    const changedKeys = new Set<DomainCollectionKey>(['transactions']);

    if (!isNonSaleStatus(newTransaction.status)) {
        const stockItems = newTransaction.items.filter(i => !i.isCustom && !i.isBuyback);

        // Aggregate requested quantities per inventory item ID so duplicate lines cannot bypass stock checks.
        const qtyByInventoryId = new Map<string, { quantity: number; name: string }>();
        const allSaleSerials: string[] = [];

        for (const item of stockItems) {
            const existing = qtyByInventoryId.get(item.id);
            if (existing) {
                existing.quantity += item.quantity;
            } else {
                qtyByInventoryId.set(item.id, { quantity: item.quantity, name: item.name });
            }
            if (!isReturn && item.serialNumbers) {
                allSaleSerials.push(...parseTransactionSerials(item.serialNumbers));
            }
        }

        // Authoritative server-side stock & serial validation for sales
        if (!isReturn) {
            const dupes = findDuplicateSerials(allSaleSerials);
            if (dupes.length > 0) {
                throw new DomainMutationError(
                    `Duplicate serial number(s) in sale: ${dupes.join(', ')}`,
                    'VALIDATION_ERROR',
                    400,
                );
            }

            const stockErrors: string[] = [];
            for (const [invId, req] of qtyByInventoryId.entries()) {
                const invItem = state.inventory.find(i => i.id === invId);
                if (!invItem) {
                    stockErrors.push(`"${req.name}" is no longer available in inventory.`);
                    continue;
                }
                if (isSerialTrackedItem(invItem)) {
                    if (invItem.stock < req.quantity || invItem.stock <= 0) {
                        stockErrors.push(
                            `"${req.name}" (SN: ${invItem.serialNumber}) is out of stock (${invItem.stock} available).`,
                        );
                    }
                } else if (invItem.stock < req.quantity) {
                    stockErrors.push(
                        `Insufficient stock for "${req.name}": ${invItem.stock} available, ${req.quantity} requested.`,
                    );
                }
            }

            if (stockErrors.length > 0) {
                throw new DomainMutationError(
                    stockErrors[0],
                    'STOCK_CONFLICT',
                    409,
                    stockErrors,
                );
            }
        }

        // Apply stock updates
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(state.inventory.map(invItem => {
            const req = qtyByInventoryId.get(invItem.id);
            if (!req) return invItem;

            const quantityChange = isReturn ? req.quantity : -req.quantity;
            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + quantityChange)
                : invItem.stock + quantityChange;

            pendingLogs.push({
                inventoryItemId: invItem.id,
                productName: resolveProductName(state.productTypes, invItem.productTypeId),
                change: newStock - invItem.stock,
                newQuantity: newStock,
                reason: options.stockLogReason || (isReturn ? 'Sales Return' : 'Sale'),
                referenceId: newTransaction.id,
            });
            return { ...invItem, stock: newStock };
        }));

        if (pendingLogs.length > 0) {
            nextInventory = updatedInventory;
            nextInventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn);
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }

        // Remove warranty logs for returned serials linked to the original transaction
        if (isReturn && newTransaction.originalTransactionId) {
            const returnedSerials = new Set(
                newTransaction.items.flatMap(item => parseTransactionSerials(item.serialNumbers)),
            );
            if (returnedSerials.size > 0) {
                const filtered = nextWarrantyLogs.filter(log =>
                    !(log.transactionId === newTransaction.originalTransactionId &&
                        returnedSerials.has(log.serialNumber)),
                );
                if (filtered.length !== nextWarrantyLogs.length) {
                    nextWarrantyLogs = filtered;
                    changedKeys.add('warrantyLogs');
                }
            }
        }

        // Buyback scrap creation
        const newScrapItems: ScrapItem[] = [];
        newTransaction.items.forEach((item, idx) => {
            if (item.isBuyback) {
                newScrapItems.push({
                    id: makeId('SCRAP', nowMs, suffixFn, idx),
                    date: newTransaction.date,
                    sourceTransactionId: newTransaction.id,
                    productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
                    category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
                    quantity: item.quantity,
                    purchasePrice: Math.abs(item.price),
                    status: 'In Stock',
                    notes: `Buyback from ${newTransaction.customerName}`,
                });
            }
        });
        if (newScrapItems.length > 0) {
            nextScrapInventory = [...state.scrapInventory, ...newScrapItems];
            changedKeys.add('scrapInventory');
        }

        // Warranty log generation for sales
        if (!isReturn) {
            const createdWarranties = buildWarrantyLogsForTransaction(newTransaction, nowMs, suffixFn);
            if (createdWarranties.length > 0) {
                nextWarrantyLogs = [...nextWarrantyLogs, ...createdWarranties];
                changedKeys.add('warrantyLogs');
            }
        }
    }

    const nextTransactions = [newTransaction, ...state.transactions];

    return {
        transaction: newTransaction,
        collections: {
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
            warrantyLogs: nextWarrantyLogs,
            scrapInventory: nextScrapInventory,
            transactions: nextTransactions,
        },
        changedKeys: [...changedKeys],
    };
}

export interface ConvertQuotationResult extends AddTransactionResult {
    quotation: Transaction;
}

export function applyConvertQuotationToSale(
    state: DomainCollectionsState,
    quotationId: string,
    saleData: Omit<Transaction, 'id'>,
    options: DomainMutationOptions = {},
): ConvertQuotationResult {
    const quotation = state.transactions.find(t => t.id === quotationId);
    if (!quotation) {
        throw new DomainMutationError('Quotation not found.', 'NOT_FOUND', 404);
    }
    if (quotation.status === 'Converted') {
        throw new DomainMutationError(
            `Quotation ${quotation.invoiceNumber || quotation.id} has already been converted.`,
            'STOCK_CONFLICT',
            409,
        );
    }

    const invoicePayload: Omit<Transaction, 'id'> = {
        ...saleData,
        type: 'Sale',
        status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
        validUntil: undefined,
    };

    const addResult = applyAddTransaction(state, invoicePayload, {
        ...options,
        stockLogReason: options.stockLogReason ?? 'Sale from Quotation',
    });

    const convertedQuotation: Transaction = {
        ...quotation,
        status: 'Converted',
        convertedToTransactionId: addResult.transaction.id,
    };

    const nextTransactions = addResult.collections.transactions.map(t =>
        t.id === quotation.id ? convertedQuotation : t,
    );

    return {
        transaction: addResult.transaction,
        quotation: convertedQuotation,
        collections: {
            ...addResult.collections,
            transactions: nextTransactions,
        },
        changedKeys: addResult.changedKeys,
    };
}

export interface UpdateTransactionResult {
    transaction: Transaction;
    collections: Pick<
        DomainCollectionsState,
        'inventory' | 'inventoryLogs' | 'warrantyLogs' | 'scrapInventory' | 'transactions'
    >;
    changedKeys: DomainCollectionKey[];
}

function stockEffectByItemId(tx: Pick<Transaction, 'status' | 'type' | 'items'>): Map<string, { effect: number; name: string }> {
    const map = new Map<string, { effect: number; name: string }>();
    if (isNonSaleStatus(tx.status)) return map;
    const sign = tx.type === 'Return' ? 1 : -1;
    for (const item of tx.items) {
        if (item.isCustom || item.isBuyback) continue;
        const prev = map.get(item.id);
        if (prev) {
            prev.effect += sign * item.quantity;
        } else {
            map.set(item.id, { effect: sign * item.quantity, name: item.name });
        }
    }
    return map;
}

export function applyUpdateTransaction(
    state: DomainCollectionsState,
    transactionId: string,
    updatedTransactionData: Omit<Transaction, 'id'>,
    options: DomainMutationOptions = {},
): UpdateTransactionResult {
    validateTransactionPayload(updatedTransactionData);

    const originalTransaction = state.transactions.find(t => t.id === transactionId);
    if (!originalTransaction) {
        throw new DomainMutationError('Transaction not found.', 'NOT_FOUND', 404);
    }

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    const wasQuotation = isNonSaleStatus(originalTransaction.status);
    const isNowSale = isFinalizedSaleStatus(updatedTransactionData.status);

    const originalEffects = stockEffectByItemId(originalTransaction);
    const updatedEffects = stockEffectByItemId(updatedTransactionData);
    const allItemIds = new Set([...originalEffects.keys(), ...updatedEffects.keys()]);

    // Net stock delta to apply to current inventory: updatedEffect - originalEffect
    // e.g. Quotation (0) -> Sale (-1): delta = -1 (deduct 1)
    // e.g. Sale (-1) -> Quotation (0): delta = +1 (restore 1)
    const stockAdjustments = new Map<string, { delta: number; name: string }>();
    for (const itemId of allItemIds) {
        const orig = originalEffects.get(itemId);
        const upd = updatedEffects.get(itemId);
        const delta = (upd?.effect ?? 0) - (orig?.effect ?? 0);
        if (delta !== 0) {
            stockAdjustments.set(itemId, { delta, name: upd?.name || orig?.name || itemId });
        }
    }

    // Validate stock availability for any net stock deduction
    if (stockAdjustments.size > 0) {
        const stockErrors: string[] = [];
        for (const [itemId, { delta, name }] of stockAdjustments.entries()) {
            if (delta >= 0) continue;
            const invItem = state.inventory.find(i => i.id === itemId);
            if (!invItem) {
                stockErrors.push(`"${name}" is no longer available in inventory.`);
                continue;
            }
            if (invItem.stock + delta < 0) {
                const needed = Math.abs(delta);
                stockErrors.push(
                    isSerialTrackedItem(invItem)
                        ? `"${name}" (SN: ${invItem.serialNumber}) is out of stock (${invItem.stock} available).`
                        : `Insufficient stock for "${name}": ${invItem.stock} available, need ${needed} more.`,
                );
            }
        }
        if (stockErrors.length > 0) {
            throw new DomainMutationError(stockErrors[0], 'STOCK_CONFLICT', 409, stockErrors);
        }
    }

    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;
    const changedKeys = new Set<DomainCollectionKey>(['transactions']);

    if (stockAdjustments.size > 0) {
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(state.inventory.map(invItem => {
            const adj = stockAdjustments.get(invItem.id);
            if (!adj) return invItem;

            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + adj.delta)
                : invItem.stock + adj.delta;

            pendingLogs.push({
                inventoryItemId: invItem.id,
                productName: resolveProductName(state.productTypes, invItem.productTypeId),
                change: newStock - invItem.stock,
                newQuantity: newStock,
                reason: wasQuotation ? 'Sale from Quotation' : 'Sale Updated',
                referenceId: originalTransaction.id,
            });
            return { ...invItem, stock: newStock };
        }));

        if (pendingLogs.length > 0) {
            nextInventory = updatedInventory;
            nextInventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn);
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    const updatedTransaction: Transaction = { ...updatedTransactionData, id: originalTransaction.id };
    const nextTransactions = state.transactions.map(t => t.id === originalTransaction.id ? updatedTransaction : t);

    const remainingWarrantyLogs = state.warrantyLogs.filter(log => log.transactionId !== originalTransaction.id);
    const createdWarrantyLogs = isNowSale && updatedTransaction.type !== 'Return'
        ? buildWarrantyLogsForTransaction(updatedTransaction, nowMs, suffixFn)
        : [];
    const nextWarrantyLogs = [...remainingWarrantyLogs, ...createdWarrantyLogs];
    if (remainingWarrantyLogs.length !== state.warrantyLogs.length || createdWarrantyLogs.length > 0) {
        changedKeys.add('warrantyLogs');
    }

    let nextScrapInventory = state.scrapInventory;
    if (wasQuotation && isNowSale) {
        const newScrapItems: ScrapItem[] = [];
        updatedTransaction.items.forEach((item, idx) => {
            if (item.isBuyback) {
                newScrapItems.push({
                    id: makeId('SCRAP', nowMs, suffixFn, idx),
                    date: updatedTransaction.date,
                    sourceTransactionId: updatedTransaction.id,
                    productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
                    category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
                    quantity: item.quantity,
                    purchasePrice: Math.abs(item.price),
                    status: 'In Stock',
                    notes: `Buyback from ${updatedTransaction.customerName}`,
                });
            }
        });
        if (newScrapItems.length > 0) {
            nextScrapInventory = [...state.scrapInventory, ...newScrapItems];
            changedKeys.add('scrapInventory');
        }
    }

    return {
        transaction: updatedTransaction,
        collections: {
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
            warrantyLogs: nextWarrantyLogs,
            scrapInventory: nextScrapInventory,
            transactions: nextTransactions,
        },
        changedKeys: [...changedKeys],
    };
}

export function getTransactionDeleteWarnings(
    transaction: Transaction,
    inventory: InventoryItem[],
): { ok: boolean; warnings: string[] } {
    const warnings: string[] = [];
    if (isNonSaleStatus(transaction.status)) return { ok: true, warnings };

    const isReturn = transaction.type === 'Return';
    const qtyByInventoryId = new Map<string, { quantity: number; name: string }>();
    for (const item of transaction.items) {
        if (item.isCustom || item.isBuyback) continue;
        const prev = qtyByInventoryId.get(item.id);
        if (prev) prev.quantity += item.quantity;
        else qtyByInventoryId.set(item.id, { quantity: item.quantity, name: item.name });
    }

    for (const [invId, req] of qtyByInventoryId.entries()) {
        const invItem = inventory.find(i => i.id === invId);
        if (!invItem) continue;
        const stockChange = isReturn ? -req.quantity : req.quantity;
        if (invItem.stock + stockChange < 0) {
            warnings.push(
                `${req.name}: would result in negative stock (${invItem.stock} available, need ${req.quantity})`,
            );
        }
    }
    return { ok: warnings.length === 0, warnings };
}

export interface DeleteTransactionResult {
    deletedTransaction: Transaction;
    collections: Pick<
        DomainCollectionsState,
        'inventory' | 'inventoryLogs' | 'warrantyLogs' | 'transactions'
    >;
    changedKeys: DomainCollectionKey[];
}

export function applyDeleteTransaction(
    state: DomainCollectionsState,
    transactionId: string,
    options: DomainMutationOptions = {},
): DeleteTransactionResult {
    const transaction = state.transactions.find(t => t.id === transactionId);
    if (!transaction) {
        throw new DomainMutationError('Transaction not found.', 'NOT_FOUND', 404);
    }

    const reversalCheck = getTransactionDeleteWarnings(transaction, state.inventory);
    if (!reversalCheck.ok) {
        throw new DomainMutationError(
            `Cannot delete transaction: ${reversalCheck.warnings[0]}`,
            'STOCK_CONFLICT',
            409,
            reversalCheck.warnings,
        );
    }

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;
    const changedKeys = new Set<DomainCollectionKey>(['transactions']);

    if (!isNonSaleStatus(transaction.status)) {
        const isReturn = transaction.type === 'Return';
        const qtyByInventoryId = new Map<string, number>();
        for (const item of transaction.items) {
            if (item.isCustom || item.isBuyback) continue;
            qtyByInventoryId.set(item.id, (qtyByInventoryId.get(item.id) || 0) + item.quantity);
        }

        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(state.inventory.map(invItem => {
            const qty = qtyByInventoryId.get(invItem.id);
            if (!qty) return invItem;

            const quantityChange = isReturn ? -qty : qty;
            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + quantityChange)
                : invItem.stock + quantityChange;

            pendingLogs.push({
                inventoryItemId: invItem.id,
                productName: resolveProductName(state.productTypes, invItem.productTypeId),
                change: newStock - invItem.stock,
                newQuantity: newStock,
                reason: `Delete reversal: ${transaction.id}`,
                referenceId: transaction.id,
            });
            return { ...invItem, stock: newStock };
        }));

        if (pendingLogs.length > 0) {
            nextInventory = updatedInventory;
            nextInventoryLogs = prependInventoryLogs(state.inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn);
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    const nextWarrantyLogs = state.warrantyLogs.filter(log => log.transactionId !== transactionId);
    if (nextWarrantyLogs.length !== state.warrantyLogs.length) {
        changedKeys.add('warrantyLogs');
    }

    const nextTransactions = state.transactions.filter(t => t.id !== transactionId);

    return {
        deletedTransaction: transaction,
        collections: {
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
            warrantyLogs: nextWarrantyLogs,
            transactions: nextTransactions,
        },
        changedKeys: [...changedKeys],
    };
}

// ---------------------------------------------------------------------------
// Purchases domain mutations
// ---------------------------------------------------------------------------

function validatePurchasePayload(purchase: Omit<Purchase, 'id'>): void {
    if (!purchase || typeof purchase !== 'object') {
        throw new DomainMutationError('Purchase payload is required.', 'VALIDATION_ERROR', 400);
    }
    if (!purchase.firmId || !purchase.supplierId) {
        throw new DomainMutationError('Firm and supplier are required for a purchase.', 'VALIDATION_ERROR', 400);
    }
    if (!Array.isArray(purchase.items) || purchase.items.length === 0) {
        throw new DomainMutationError('Purchase must include at least one item.', 'VALIDATION_ERROR', 400);
    }
    if (purchase.status !== 'Received' && purchase.status !== 'Ordered') {
        throw new DomainMutationError('Purchase status must be "Received" or "Ordered".', 'VALIDATION_ERROR', 400);
    }
}

function findBatchesForPurchaseItem(
    purchase: Purchase,
    item: PurchaseItem,
    currentInventory: InventoryItem[],
): InventoryItem[] {
    if (item.serialNumbers && item.serialNumbers.length > 0) {
        const normalized = new Set(item.serialNumbers.map(s => normalizeSerial(s).toLowerCase()).filter(Boolean));
        return currentInventory.filter(inv =>
            inv.serialNumber && normalized.has(normalizeSerial(inv.serialNumber).toLowerCase()),
        );
    }
    return currentInventory.filter(inv =>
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

function applyPurchaseStockToState(
    inventory: InventoryItem[],
    inventoryLogs: InventoryLog[],
    productTypes: ProductType[],
    purchase: Purchase,
    nowIso: string,
    nowMs: number,
    suffixFn: () => string,
): { inventory: InventoryItem[]; inventoryLogs: InventoryLog[]; changed: boolean } {
    if (purchase.status !== 'Received') {
        return { inventory, inventoryLogs, changed: false };
    }

    const allSerials: string[] = [];
    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
        allSerials.push(...serials);
    }

    const dupes = findDuplicateSerials(allSerials);
    if (dupes.length > 0) {
        throw new DomainMutationError(
            `Duplicate serial number(s) in purchase: ${dupes.join(', ')}`,
            'VALIDATION_ERROR',
            400,
        );
    }

    let working = [...inventory];
    const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
    let itemCounter = 0;

    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
        const reason = `Purchase ${purchase.supplierInvoiceNumber || purchase.id}`;

        for (const sn of serials) {
            if (isSerialInInventory(sn, working)) {
                throw new DomainMutationError(
                    `Serial "${sn}" is already in stock.`,
                    'STOCK_CONFLICT',
                    409,
                );
            }

            const soldUnit = findSerialInventoryRecord(sn, working);
            if (soldUnit && soldUnit.stock <= 0) {
                working = normalizeInventoryRecords(
                    working.map(inv =>
                        inv.id === soldUnit.id
                            ? {
                                ...inv,
                                firmId: sharedInventoryFirmId(),
                                productTypeId: item.productTypeId,
                                type: item.type,
                                serialNumber: sn,
                                batchNumber: item.batchNumber,
                                purchaseDate: purchase.date || inv.purchaseDate,
                                purchasePrice: item.unitPrice ?? inv.purchasePrice,
                                mrp: item.mrp ?? inv.mrp,
                                supplierId: purchase.supplierId,
                                stock: 1,
                            }
                            : inv,
                    ),
                );
                pendingLogs.push({
                    inventoryItemId: soldUnit.id,
                    productName: resolveProductName(productTypes, soldUnit.productTypeId),
                    change: 1,
                    newQuantity: 1,
                    reason,
                    referenceId: purchase.id,
                });
            } else {
                const newStockItem: InventoryItem = {
                    id: makeId('INV', nowMs, suffixFn, itemCounter++),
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
                pendingLogs.push({
                    inventoryItemId: newStockItem.id,
                    productName: resolveProductName(productTypes, newStockItem.productTypeId),
                    change: 1,
                    newQuantity: 1,
                    reason,
                    referenceId: purchase.id,
                });
            }
        }
    }

    if (pendingLogs.length === 0) {
        return { inventory, inventoryLogs, changed: false };
    }

    return {
        inventory: working,
        inventoryLogs: prependInventoryLogs(inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn),
        changed: true,
    };
}

function revertPurchaseStockInState(
    inventory: InventoryItem[],
    inventoryLogs: InventoryLog[],
    productTypes: ProductType[],
    purchase: Purchase,
    nowIso: string,
    nowMs: number,
    suffixFn: () => string,
): { inventory: InventoryItem[]; inventoryLogs: InventoryLog[]; changed: boolean } {
    if (purchase.status !== 'Received') {
        return { inventory, inventoryLogs, changed: false };
    }

    // Net active stock contributed by this purchase from its inventoryLogs (handles repeated edits cleanly).
    const purchaseLogs = inventoryLogs.filter(l => l.referenceId === purchase.id);
    if (purchaseLogs.length > 0) {
        const netByItem = new Map<string, { change: number; productName: string }>();
        for (const log of purchaseLogs) {
            const prev = netByItem.get(log.inventoryItemId);
            if (prev) {
                prev.change += log.change;
            } else {
                netByItem.set(log.inventoryItemId, { change: log.change, productName: log.productName });
            }
        }
        const activeEntries = [...netByItem.entries()].filter(([, entry]) => entry.change > 0);

        if (activeEntries.length > 0) {
            for (const [inventoryItemId, entry] of activeEntries) {
                const invItem = inventory.find(i => i.id === inventoryItemId);
                if (!invItem || invItem.stock < entry.change) {
                    throw new DomainMutationError(
                        'Cannot update purchase: stock from this bill has been partially sold or transferred.',
                        'STOCK_CONFLICT',
                        409,
                    );
                }
            }

            const working = [...inventory];
            const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
            for (const [inventoryItemId, entry] of activeEntries) {
                const idx = working.findIndex(i => i.id === inventoryItemId);
                if (idx >= 0) {
                    const newStock = working[idx].stock - entry.change;
                    pendingLogs.push({
                        inventoryItemId,
                        productName: entry.productName,
                        change: -entry.change,
                        newQuantity: newStock,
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
                inventoryLogs: prependInventoryLogs(inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn),
                changed: true,
            };
        }
    }

    // Fallback: match batches directly when logs are absent (e.g. imported/legacy purchases)
    for (const item of purchase.items) {
        const hasSerials = (item.serialNumbers?.length ?? 0) > 0;
        const batches = findBatchesForPurchaseItem(purchase, item, inventory);
        const qtyToRevert = hasSerials ? item.serialNumbers!.length : item.quantity;
        const available = batches.reduce((sum, b) => sum + b.stock, 0);
        if (available < qtyToRevert) {
            throw new DomainMutationError(
                'Cannot update purchase: matching stock is no longer available.',
                'STOCK_CONFLICT',
                409,
            );
        }
    }

    const working = [...inventory];
    const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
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
                productName: resolveProductName(productTypes, batch.productTypeId),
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
        inventoryLogs: prependInventoryLogs(inventoryLogs, pendingLogs, nowIso, nowMs, suffixFn),
        changed: pendingLogs.length > 0,
    };
}

function isStockAffectingPurchaseChange(original: Purchase, updated: Purchase): boolean {
    return (
        original.status !== updated.status ||
        original.date !== updated.date ||
        JSON.stringify(original.items) !== JSON.stringify(updated.items)
    );
}

export interface PurchaseMutationResult {
    purchase: Purchase;
    collections: Pick<DomainCollectionsState, 'purchases' | 'inventory' | 'inventoryLogs'>;
    changedKeys: DomainCollectionKey[];
}

export function applyAddPurchase(
    state: DomainCollectionsState,
    newPurchaseData: Omit<Purchase, 'id'> & { id?: string },
    options: DomainMutationOptions = {},
): PurchaseMutationResult {
    validatePurchasePayload(newPurchaseData);

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    const purchase: Purchase = {
        ...newPurchaseData,
        id: newPurchaseData.id?.trim() || makeId('PUR', nowMs, suffixFn),
    };

    const changedKeys = new Set<DomainCollectionKey>(['purchases']);
    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;

    if (purchase.status === 'Received') {
        const applied = applyPurchaseStockToState(
            state.inventory,
            state.inventoryLogs,
            state.productTypes,
            purchase,
            nowIso,
            nowMs,
            suffixFn,
        );
        if (applied.changed) {
            nextInventory = applied.inventory;
            nextInventoryLogs = applied.inventoryLogs;
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    return {
        purchase,
        collections: {
            purchases: [purchase, ...state.purchases],
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
        },
        changedKeys: [...changedKeys],
    };
}

export function applyUpdatePurchase(
    state: DomainCollectionsState,
    purchaseId: string,
    updatedPurchaseData: Omit<Purchase, 'id'>,
    options: DomainMutationOptions = {},
): PurchaseMutationResult {
    validatePurchasePayload(updatedPurchaseData);

    const original = state.purchases.find(p => p.id === purchaseId);
    if (!original) {
        throw new DomainMutationError('Purchase not found.', 'NOT_FOUND', 404);
    }

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    const updatedPurchase: Purchase = { ...updatedPurchaseData, id: purchaseId };
    const stockAffecting = isStockAffectingPurchaseChange(original, updatedPurchase);

    const changedKeys = new Set<DomainCollectionKey>(['purchases']);
    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;

    if (original.status === 'Received' && stockAffecting) {
        const reverted = revertPurchaseStockInState(
            nextInventory,
            nextInventoryLogs,
            state.productTypes,
            original,
            nowIso,
            nowMs,
            suffixFn,
        );
        if (reverted.changed) {
            nextInventory = reverted.inventory;
            nextInventoryLogs = reverted.inventoryLogs;
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    if (updatedPurchase.status === 'Received' && (stockAffecting || original.status !== 'Received')) {
        const applied = applyPurchaseStockToState(
            nextInventory,
            nextInventoryLogs,
            state.productTypes,
            updatedPurchase,
            nowIso,
            nowMs + 1,
            suffixFn,
        );
        if (applied.changed) {
            nextInventory = applied.inventory;
            nextInventoryLogs = applied.inventoryLogs;
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    return {
        purchase: updatedPurchase,
        collections: {
            purchases: state.purchases.map(p => p.id === purchaseId ? updatedPurchase : p),
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
        },
        changedKeys: [...changedKeys],
    };
}

export interface DeletePurchaseResult {
    deletedPurchase: Purchase;
    collections: Pick<DomainCollectionsState, 'purchases' | 'inventory' | 'inventoryLogs'>;
    changedKeys: DomainCollectionKey[];
}

export function applyDeletePurchase(
    state: DomainCollectionsState,
    purchaseId: string,
    options: DomainMutationOptions = {},
): DeletePurchaseResult {
    const purchase = state.purchases.find(p => p.id === purchaseId);
    if (!purchase) {
        throw new DomainMutationError('Purchase not found.', 'NOT_FOUND', 404);
    }

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const suffixFn = options.idPrefixSuffix ?? defaultSuffix;

    const changedKeys = new Set<DomainCollectionKey>(['purchases']);
    let nextInventory = state.inventory;
    let nextInventoryLogs = state.inventoryLogs;

    if (purchase.status === 'Received') {
        const reverted = revertPurchaseStockInState(
            state.inventory,
            state.inventoryLogs,
            state.productTypes,
            purchase,
            nowIso,
            nowMs,
            suffixFn,
        );
        if (reverted.changed) {
            nextInventory = reverted.inventory;
            nextInventoryLogs = reverted.inventoryLogs;
            changedKeys.add('inventory');
            changedKeys.add('inventoryLogs');
        }
    }

    return {
        deletedPurchase: purchase,
        collections: {
            purchases: state.purchases.filter(p => p.id !== purchaseId),
            inventory: nextInventory,
            inventoryLogs: nextInventoryLogs,
        },
        changedKeys: [...changedKeys],
    };
}
