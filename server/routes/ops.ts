import { Router, Request, Response } from 'express';
import { getData, setData, runInTransaction } from '../db.js';
import { appendAuditLog } from './audit.js';
import type {
    AppNotification,
    CustomerProfile,
    DailyClose,
    HeldBill,
    InventoryItem,
    InventoryLog,
    MonthlyClose,
    ProductType,
    ScrapItem,
    ServiceJob,
    Transaction,
    WarrantyLog,
    YearlyClose,
} from '../../types.js';
import { ServiceJobStatus } from '../../types.js';
import { isSerialTrackedItem, clampSerialStock, parseTransactionSerials } from '../../utils/serialNumbers.js';
import { computeWarrantyEnds } from '../../utils/warrantyDates.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../../utils/transactionStatus.js';

const MAX_INVENTORY_LOGS = 1000;
const MAX_NOTIFICATIONS = 50;
const MAX_STOCK_QUANTITY = 10_000;
const MAX_STOCK_ADJUST_DELTA = 500;

class OpsError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCollection<T>(key: string): T[] {
    const env = getData<T[]>(key);
    return Array.isArray(env?.value) ? env.value : [];
}

function normalizeInventoryRecords(items: InventoryItem[]): InventoryItem[] {
    return items
        .map(item => isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item)
        .filter(item => item.stock > 0 || isSerialTrackedItem(item));
}

function getProductName(productTypes: ProductType[], productTypeId: string): string {
    const product = productTypes.find(p => p.id === productTypeId);
    return product ? `${product.brandName} ${product.name}` : 'Unknown Product';
}

function isDateInClosedPeriod(isoDate: string, firmId?: string): string | null {
    const parsed = new Date(isoDate);
    if (Number.isNaN(parsed.getTime())) return null;

    const dateStr = parsed.toISOString().slice(0, 10);
    const year = parsed.getUTCFullYear();
    const month = parsed.getUTCMonth() + 1;

    const dailyCloses = readCollection<DailyClose>('dailyCloses');
    const dailyHit = dailyCloses.find(c =>
        c.date === dateStr && (!c.firmId || c.firmId === 'all' || c.firmId === firmId)
    );
    if (dailyHit) return `Day ${dateStr} is closed`;

    const monthlyCloses = readCollection<MonthlyClose>('monthlyCloses');
    const monthHit = monthlyCloses.find(c => c.year === year && c.month === month);
    if (monthHit) return `Month ${month}/${year} is closed`;

    const yearlyCloses = readCollection<YearlyClose>('yearlyCloses');
    const yearHit = yearlyCloses.find(c => c.year === year);
    if (yearHit) return `Year ${year} is closed`;

    return null;
}

function buildWarrantyLogsForTransaction(transaction: Transaction): WarrantyLog[] {
    const newLogs: WarrantyLog[] = [];
    const now = Date.now();
    let idx = 0;

    for (const item of transaction.items) {
        if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = item.serialNumbers.split(',').map(s => s.trim()).filter(Boolean);
            for (const serial of serials) {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0,
                );
                newLogs.push({
                    id: `WTY-${now}-${idx++}`,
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

function validateTransactionPayload(body: unknown): Omit<Transaction, 'id'> & { id?: string } {
    if (!isPlainObject(body)) {
        throw new OpsError(400, 'Expected a single transaction object, not a collection payload.');
    }
    const tx = body as unknown as Partial<Transaction>;
    if (!tx.firmId || typeof tx.firmId !== 'string') {
        throw new OpsError(400, 'firmId is required.');
    }
    if (tx.type !== 'Sale' && tx.type !== 'Return') {
        throw new OpsError(400, 'Transaction type must be "Sale" or "Return".');
    }
    if (
        tx.status !== 'Paid' &&
        tx.status !== 'Due' &&
        tx.status !== 'Quotation' &&
        tx.status !== 'Converted' &&
        tx.status !== 'Expired'
    ) {
        throw new OpsError(400, 'Transaction status must be "Paid", "Due", "Quotation", "Converted", or "Expired".');
    }
    if (!tx.customerName || typeof tx.customerName !== 'string' || !tx.customerName.trim()) {
        throw new OpsError(400, 'customerName is required.');
    }
    if (!tx.date || typeof tx.date !== 'string' || Number.isNaN(new Date(tx.date).getTime())) {
        throw new OpsError(400, 'Valid ISO date is required.');
    }
    if (!Array.isArray(tx.items) || tx.items.length === 0) {
        throw new OpsError(400, 'Transaction must contain at least one item.');
    }
    for (const item of tx.items) {
        if (!isPlainObject(item) || typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
            throw new OpsError(400, 'Each transaction item must have a positive numeric quantity.');
        }
        if (typeof item.price !== 'number' || !Number.isFinite(item.price)) {
            throw new OpsError(400, 'Each transaction item must have a finite numeric price.');
        }
    }
    if (typeof tx.total !== 'number' || !Number.isFinite(tx.total)) {
        throw new OpsError(400, 'Transaction total must be a finite number.');
    }
    if (!Array.isArray(tx.payments)) {
        throw new OpsError(400, 'Transaction payments must be an array.');
    }
    return tx as Omit<Transaction, 'id'> & { id?: string };
}

function stripComplianceFieldsForStaff(tx: Transaction, existing?: Transaction): Transaction {
    return {
        ...tx,
        eInvoiceIrn: existing?.eInvoiceIrn,
        eInvoiceAckNo: existing?.eInvoiceAckNo,
        eInvoiceAckDate: existing?.eInvoiceAckDate,
        eInvoiceStatus: existing?.eInvoiceStatus,
        eWayBillNo: existing?.eWayBillNo,
        eWayBillDate: existing?.eWayBillDate,
        eWayBillStatus: existing?.eWayBillStatus,
    };
}

function handleOpsError(res: Response, err: unknown): void {
    if (err instanceof OpsError) {
        res.status(err.status).json({ error: err.message });
        return;
    }
    console.error('[ops] Unexpected error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Operational request failed' });
}

export const opsRouter = Router();

// ---------------------------------------------------------------------------
// Transactions: create, update (non-closed), forbid delete for staff
// ---------------------------------------------------------------------------

opsRouter.post('/transactions', (req: Request, res: Response) => {
    try {
        const input = validateTransactionPayload(req.body);
        const isStaff = req.user?.role !== 'admin';

        if (isStaff) {
            const closedReason = isDateInClosedPeriod(input.date, input.firmId);
            if (closedReason) {
                throw new OpsError(403, `Cannot record transaction: ${closedReason}.`);
            }
        }

        const result = runInTransaction(() => {
            const transactions = readCollection<Transaction>('transactions');
            const txId = typeof input.id === 'string' && input.id.trim()
                ? input.id.trim()
                : `TRN${Date.now()}`;

            if (transactions.some(t => t.id === txId)) {
                throw new OpsError(409, `Transaction ${txId} already exists.`);
            }

            let newTransaction: Transaction = { ...input, id: txId };
            if (isStaff) {
                newTransaction = stripComplianceFieldsForStaff(newTransaction);
            }

            const isReturn = newTransaction.type === 'Return';
            const versions: Record<string, number> = {};
            const collections: Record<string, unknown> = {};

            if (!isNonSaleStatus(newTransaction.status)) {
                const inventory = readCollection<InventoryItem>('inventory');
                const productTypes = readCollection<ProductType>('productTypes');
                const inventoryLogs = readCollection<InventoryLog>('inventoryLogs');
                const warrantyLogs = readCollection<WarrantyLog>('warrantyLogs');
                const scrapInventory = readCollection<ScrapItem>('scrapInventory');

                // Validate stock availability before mutating anything.
                const qtyByItemId = new Map<string, number>();
                for (const item of newTransaction.items) {
                    if (item.isCustom || item.isBuyback) continue;
                    qtyByItemId.set(item.id, (qtyByItemId.get(item.id) || 0) + item.quantity);
                }

                const pendingLogs: InventoryLog[] = [];
                const nowIso = new Date().toISOString();
                const nowMs = Date.now();
                let logIdx = 0;

                for (const [itemId, qty] of qtyByItemId.entries()) {
                    const invItem = inventory.find(i => i.id === itemId);
                    if (!invItem) {
                        throw new OpsError(400, `Inventory item "${itemId}" not found.`);
                    }
                    if (!isReturn && invItem.stock < qty) {
                        throw new OpsError(
                            400,
                            `Insufficient stock for ${getProductName(productTypes, invItem.productTypeId)} (available: ${invItem.stock}, requested: ${qty}).`,
                        );
                    }
                }

                const updatedInventory = normalizeInventoryRecords(inventory.map(invItem => {
                    const qty = qtyByItemId.get(invItem.id);
                    if (!qty) return invItem;
                    const quantityChange = isReturn ? qty : -qty;
                    const newStock = isSerialTrackedItem(invItem)
                        ? clampSerialStock(invItem.stock + quantityChange)
                        : invItem.stock + quantityChange;
                    pendingLogs.push({
                        id: `LOG-${nowMs}-${logIdx++}`,
                        date: nowIso,
                        inventoryItemId: invItem.id,
                        productName: getProductName(productTypes, invItem.productTypeId),
                        change: newStock - invItem.stock,
                        newQuantity: newStock,
                        reason: isReturn ? 'Sales Return' : 'Sale',
                        referenceId: newTransaction.id,
                    });
                    return { ...invItem, stock: newStock };
                }));

                if (pendingLogs.length > 0) {
                    const invRes = setData('inventory', updatedInventory);
                    versions.inventory = invRes.version;
                    collections.inventory = updatedInventory;

                    const nextLogs = [...pendingLogs.reverse(), ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);
                    const logsRes = setData('inventoryLogs', nextLogs);
                    versions.inventoryLogs = logsRes.version;
                    collections.inventoryLogs = nextLogs;
                }

                // Warranty logs
                if (isReturn && newTransaction.originalTransactionId) {
                    const returnedSerials = new Set(
                        newTransaction.items.flatMap(item => parseTransactionSerials(item.serialNumbers))
                    );
                    if (returnedSerials.size > 0) {
                        const nextWarranty = warrantyLogs.filter(log =>
                            !(log.transactionId === newTransaction.originalTransactionId &&
                                returnedSerials.has(log.serialNumber))
                        );
                        const wtyRes = setData('warrantyLogs', nextWarranty);
                        versions.warrantyLogs = wtyRes.version;
                        collections.warrantyLogs = nextWarranty;
                    }
                } else if (!isReturn) {
                    const createdWarranties = buildWarrantyLogsForTransaction(newTransaction);
                    if (createdWarranties.length > 0) {
                        const nextWarranty = [...warrantyLogs, ...createdWarranties];
                        const wtyRes = setData('warrantyLogs', nextWarranty);
                        versions.warrantyLogs = wtyRes.version;
                        collections.warrantyLogs = nextWarranty;
                    }
                }

                // Buyback scrap items
                const newScraps: ScrapItem[] = [];
                let scrapIdx = 0;
                for (const item of newTransaction.items) {
                    if (item.isBuyback) {
                        newScraps.push({
                            id: `SCRAP${nowMs}-${scrapIdx++}`,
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
                }
                if (newScraps.length > 0) {
                    const nextScrap = [...scrapInventory, ...newScraps];
                    const scrapRes = setData('scrapInventory', nextScrap);
                    versions.scrapInventory = scrapRes.version;
                    collections.scrapInventory = nextScrap;
                }
            }

            const nextTransactions = [newTransaction, ...transactions];
            const txRes = setData('transactions', nextTransactions);
            versions.transactions = txRes.version;
            collections.transactions = nextTransactions;

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_TRANSACTION_CREATE',
                entityType: 'Transaction',
                entityId: newTransaction.id,
                details: `${newTransaction.type} (${newTransaction.status}) for ${newTransaction.customerName}, total ${newTransaction.total}`,
            });

            return { transaction: newTransaction, collections, versions };
        });

        res.status(201).json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.patch('/transactions/:id', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const input = validateTransactionPayload(req.body);
        const isStaff = req.user?.role !== 'admin';

        const result = runInTransaction(() => {
            const transactions = readCollection<Transaction>('transactions');
            const original = transactions.find(t => t.id === id);
            if (!original) {
                throw new OpsError(404, 'Transaction not found.');
            }

            if (isStaff) {
                const origClosed = isDateInClosedPeriod(original.date, original.firmId);
                if (origClosed) {
                    throw new OpsError(403, `Cannot modify closed-period transaction: ${origClosed}.`);
                }
                const nextClosed = isDateInClosedPeriod(input.date, input.firmId);
                if (nextClosed) {
                    throw new OpsError(403, `Cannot move transaction into closed period: ${nextClosed}.`);
                }
            }

            const wasQuotation = isNonSaleStatus(original.status);
            const isNowSale = isFinalizedSaleStatus(input.status);

            const stockAdjustments = new Map<string, number>();
            const originalQuantities = new Map<string, number>();
            for (const i of original.items) {
                if (i.isCustom || i.isBuyback) continue;
                originalQuantities.set(i.id, (originalQuantities.get(i.id) || 0) + i.quantity);
            }
            const updatedQuantities = new Map<string, number>();
            for (const i of input.items) {
                if (i.isCustom || i.isBuyback) continue;
                updatedQuantities.set(i.id, (updatedQuantities.get(i.id) || 0) + i.quantity);
            }

            const allItemIds = new Set([...originalQuantities.keys(), ...updatedQuantities.keys()]);
            for (const itemId of allItemIds) {
                const origQty = wasQuotation ? 0 : (originalQuantities.get(itemId) || 0);
                const updQty = isNowSale ? (updatedQuantities.get(itemId) || 0) : 0;
                const adjustment = origQty - updQty;
                if (adjustment !== 0) stockAdjustments.set(itemId, adjustment);
            }

            const versions: Record<string, number> = {};
            const collections: Record<string, unknown> = {};

            if (stockAdjustments.size > 0) {
                const inventory = readCollection<InventoryItem>('inventory');
                const productTypes = readCollection<ProductType>('productTypes');
                const inventoryLogs = readCollection<InventoryLog>('inventoryLogs');

                for (const [itemId, change] of stockAdjustments.entries()) {
                    const invItem = inventory.find(i => i.id === itemId);
                    if (!invItem) {
                        throw new OpsError(400, `Inventory item "${itemId}" not found.`);
                    }
                    if (invItem.stock + change < 0) {
                        throw new OpsError(
                            400,
                            `Insufficient stock for ${getProductName(productTypes, invItem.productTypeId)} (available: ${invItem.stock}).`,
                        );
                    }
                }

                const pendingLogs: InventoryLog[] = [];
                const nowIso = new Date().toISOString();
                const nowMs = Date.now();
                let logIdx = 0;

                const updatedInventory = normalizeInventoryRecords(inventory.map(invItem => {
                    const change = stockAdjustments.get(invItem.id);
                    if (change === undefined) return invItem;
                    const newStock = isSerialTrackedItem(invItem)
                        ? clampSerialStock(invItem.stock + change)
                        : invItem.stock + change;
                    pendingLogs.push({
                        id: `LOG-${nowMs}-${logIdx++}`,
                        date: nowIso,
                        inventoryItemId: invItem.id,
                        productName: getProductName(productTypes, invItem.productTypeId),
                        change: newStock - invItem.stock,
                        newQuantity: newStock,
                        reason: wasQuotation ? 'Sale from Quotation' : 'Sale Updated',
                        referenceId: original.id,
                    });
                    return { ...invItem, stock: newStock };
                }));

                const invRes = setData('inventory', updatedInventory);
                versions.inventory = invRes.version;
                collections.inventory = updatedInventory;

                const nextLogs = [...pendingLogs.reverse(), ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);
                const logsRes = setData('inventoryLogs', nextLogs);
                versions.inventoryLogs = logsRes.version;
                collections.inventoryLogs = nextLogs;
            }

            let updatedTransaction: Transaction = { ...input, id: original.id };
            if (isStaff) {
                updatedTransaction = stripComplianceFieldsForStaff(updatedTransaction, original);
            }

            const nextTransactions = transactions.map(t => t.id === original.id ? updatedTransaction : t);
            const txRes = setData('transactions', nextTransactions);
            versions.transactions = txRes.version;
            collections.transactions = nextTransactions;

            const warrantyLogs = readCollection<WarrantyLog>('warrantyLogs');
            const filteredWarranty = warrantyLogs.filter(log => log.transactionId !== original.id);
            const rebuiltWarranty = isNowSale && updatedTransaction.type !== 'Return'
                ? [...filteredWarranty, ...buildWarrantyLogsForTransaction(updatedTransaction)]
                : filteredWarranty;
            const wtyRes = setData('warrantyLogs', rebuiltWarranty);
            versions.warrantyLogs = wtyRes.version;
            collections.warrantyLogs = rebuiltWarranty;

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_TRANSACTION_UPDATE',
                entityType: 'Transaction',
                entityId: original.id,
                details: `Updated ${updatedTransaction.type} (${original.status} -> ${updatedTransaction.status})`,
            });

            return { transaction: updatedTransaction, collections, versions };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.post('/transactions/:id/convert', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const input = validateTransactionPayload(req.body);
        const isStaff = req.user?.role !== 'admin';

        if (isStaff) {
            const closedReason = isDateInClosedPeriod(input.date, input.firmId);
            if (closedReason) {
                throw new OpsError(403, `Cannot convert quotation into closed period: ${closedReason}.`);
            }
        }

        const result = runInTransaction(() => {
            const transactions = readCollection<Transaction>('transactions');
            const quotation = transactions.find(t => t.id === id);
            if (!quotation) {
                throw new OpsError(404, 'Quotation not found.');
            }
            if (!isNonSaleStatus(quotation.status)) {
                throw new OpsError(400, 'Only quotations can be converted to a sale.');
            }

            const newId = typeof input.id === 'string' && input.id.trim()
                ? input.id.trim()
                : `TRN${Date.now()}`;
            if (transactions.some(t => t.id === newId)) {
                throw new OpsError(409, `Transaction ${newId} already exists.`);
            }

            let newInvoice: Transaction = {
                ...input,
                id: newId,
                type: 'Sale',
                status: isFinalizedSaleStatus(input.status) ? input.status : 'Paid',
                validUntil: undefined,
            };
            if (isStaff) {
                newInvoice = stripComplianceFieldsForStaff(newInvoice);
            }

            const versions: Record<string, number> = {};
            const collections: Record<string, unknown> = {};

            const inventory = readCollection<InventoryItem>('inventory');
            const productTypes = readCollection<ProductType>('productTypes');
            const inventoryLogs = readCollection<InventoryLog>('inventoryLogs');
            const warrantyLogs = readCollection<WarrantyLog>('warrantyLogs');
            const scrapInventory = readCollection<ScrapItem>('scrapInventory');

            const qtyByItemId = new Map<string, number>();
            for (const item of newInvoice.items) {
                if (item.isCustom || item.isBuyback) continue;
                qtyByItemId.set(item.id, (qtyByItemId.get(item.id) || 0) + item.quantity);
            }

            for (const [itemId, qty] of qtyByItemId.entries()) {
                const invItem = inventory.find(i => i.id === itemId);
                if (!invItem) {
                    throw new OpsError(400, `Inventory item "${itemId}" not found.`);
                }
                if (invItem.stock < qty) {
                    throw new OpsError(
                        400,
                        `Insufficient stock for ${getProductName(productTypes, invItem.productTypeId)} (available: ${invItem.stock}, requested: ${qty}).`,
                    );
                }
            }

            const pendingLogs: InventoryLog[] = [];
            const nowIso = new Date().toISOString();
            const nowMs = Date.now();
            let logIdx = 0;

            const updatedInventory = normalizeInventoryRecords(inventory.map(invItem => {
                const qty = qtyByItemId.get(invItem.id);
                if (!qty) return invItem;
                const newStock = isSerialTrackedItem(invItem)
                    ? clampSerialStock(invItem.stock - qty)
                    : invItem.stock - qty;
                pendingLogs.push({
                    id: `LOG-${nowMs}-${logIdx++}`,
                    date: nowIso,
                    inventoryItemId: invItem.id,
                    productName: getProductName(productTypes, invItem.productTypeId),
                    change: newStock - invItem.stock,
                    newQuantity: newStock,
                    reason: 'Sale from Quotation',
                    referenceId: newInvoice.id,
                });
                return { ...invItem, stock: newStock };
            }));

            if (pendingLogs.length > 0) {
                const invRes = setData('inventory', updatedInventory);
                versions.inventory = invRes.version;
                collections.inventory = updatedInventory;

                const nextLogs = [...pendingLogs.reverse(), ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);
                const logsRes = setData('inventoryLogs', nextLogs);
                versions.inventoryLogs = logsRes.version;
                collections.inventoryLogs = nextLogs;
            }

            const createdWarranties = buildWarrantyLogsForTransaction(newInvoice);
            if (createdWarranties.length > 0) {
                const nextWarranty = [...warrantyLogs, ...createdWarranties];
                const wtyRes = setData('warrantyLogs', nextWarranty);
                versions.warrantyLogs = wtyRes.version;
                collections.warrantyLogs = nextWarranty;
            }

            const newScraps: ScrapItem[] = [];
            let scrapIdx = 0;
            for (const item of newInvoice.items) {
                if (item.isBuyback) {
                    newScraps.push({
                        id: `SCRAP${nowMs}-${scrapIdx++}`,
                        date: newInvoice.date,
                        sourceTransactionId: newInvoice.id,
                        productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
                        category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
                        quantity: item.quantity,
                        purchasePrice: Math.abs(item.price),
                        status: 'In Stock',
                        notes: `Buyback from ${newInvoice.customerName}`,
                    });
                }
            }
            if (newScraps.length > 0) {
                const nextScrap = [...scrapInventory, ...newScraps];
                const scrapRes = setData('scrapInventory', nextScrap);
                versions.scrapInventory = scrapRes.version;
                collections.scrapInventory = nextScrap;
            }

            const nextTransactions = [
                newInvoice,
                ...transactions.map(t =>
                    t.id === quotation.id
                        ? { ...t, status: 'Converted' as const, convertedToTransactionId: newInvoice.id }
                        : t
                ),
            ];
            const txRes = setData('transactions', nextTransactions);
            versions.transactions = txRes.version;
            collections.transactions = nextTransactions;

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_QUOTATION_CONVERT',
                entityType: 'Transaction',
                entityId: newInvoice.id,
                details: `Converted quotation ${quotation.id} to invoice ${newInvoice.id}, total ${newInvoice.total}`,
            });

            return { transaction: newInvoice, collections, versions };
        });

        res.status(201).json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.delete('/transactions/:id', (req: Request, res: Response) => {
    if (req.user?.role !== 'admin') {
        appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'staff',
            action: 'OPS_TRANSACTION_DELETE_FORBIDDEN',
            entityType: 'Transaction',
            entityId: req.params.id,
            details: 'Blocked staff attempt to delete historical transaction',
        });
        res.status(403).json({ error: 'Staff accounts cannot delete historical transactions.' });
        return;
    }
    res.status(400).json({ error: 'Use admin data management to delete transactions.' });
});

// ---------------------------------------------------------------------------
// Inventory: bounded stock adjustments & stock takes
// ---------------------------------------------------------------------------

opsRouter.post('/inventory/adjust', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a stock adjustment object.');
        }
        const { inventoryItemId, newQuantity, reason } = req.body as {
            inventoryItemId?: unknown;
            newQuantity?: unknown;
            reason?: unknown;
        };

        if (typeof inventoryItemId !== 'string' || !inventoryItemId.trim()) {
            throw new OpsError(400, 'inventoryItemId is required.');
        }
        if (typeof newQuantity !== 'number' || !Number.isInteger(newQuantity) || newQuantity < 0 || newQuantity > MAX_STOCK_QUANTITY) {
            throw new OpsError(400, `newQuantity must be an integer between 0 and ${MAX_STOCK_QUANTITY}.`);
        }
        if (typeof reason !== 'string' || !reason.trim()) {
            throw new OpsError(400, 'Adjustment reason is required.');
        }

        const result = runInTransaction(() => {
            const inventory = readCollection<InventoryItem>('inventory');
            const productTypes = readCollection<ProductType>('productTypes');
            const inventoryLogs = readCollection<InventoryLog>('inventoryLogs');

            const itemToAdjust = inventory.find(item => item.id === inventoryItemId);
            if (!itemToAdjust) {
                throw new OpsError(404, 'Inventory item not found.');
            }
            if (isSerialTrackedItem(itemToAdjust) && newQuantity > 1) {
                throw new OpsError(400, 'Serial-tracked batteries can only be in stock (1) or sold (0).');
            }
            if (Math.abs(newQuantity - itemToAdjust.stock) > MAX_STOCK_ADJUST_DELTA) {
                throw new OpsError(400, `Stock adjustment delta cannot exceed ${MAX_STOCK_ADJUST_DELTA} units in a single operation.`);
            }

            const updatedInventory = normalizeInventoryRecords(
                inventory.map(item => item.id === inventoryItemId ? { ...item, stock: newQuantity } : item)
            );
            const newLog: InventoryLog = {
                id: `LOG-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                date: new Date().toISOString(),
                inventoryItemId,
                productName: getProductName(productTypes, itemToAdjust.productTypeId),
                change: newQuantity - itemToAdjust.stock,
                newQuantity,
                reason: `Stock Adjustment: ${reason.trim()}`,
            };
            const nextLogs = [newLog, ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);

            const invRes = setData('inventory', updatedInventory);
            const logsRes = setData('inventoryLogs', nextLogs);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_STOCK_ADJUST',
                entityType: 'Inventory',
                entityId: inventoryItemId,
                details: `${itemToAdjust.stock} -> ${newQuantity} (${reason.trim()})`,
            });

            return {
                collections: { inventory: updatedInventory, inventoryLogs: nextLogs },
                versions: { inventory: invRes.version, inventoryLogs: logsRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.post('/inventory/stock-take', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body) || !Array.isArray(req.body.adjustments)) {
            throw new OpsError(400, 'Expected { adjustments: [...] } payload.');
        }
        const adjustments = req.body.adjustments as { inventoryItemId?: unknown; countedQty?: unknown }[];

        for (const adj of adjustments) {
            if (!isPlainObject(adj) || typeof adj.inventoryItemId !== 'string' || !adj.inventoryItemId.trim()) {
                throw new OpsError(400, 'Each adjustment must specify inventoryItemId.');
            }
            if (typeof adj.countedQty !== 'number' || !Number.isInteger(adj.countedQty) || adj.countedQty < 0 || adj.countedQty > MAX_STOCK_QUANTITY) {
                throw new OpsError(400, `countedQty must be an integer between 0 and ${MAX_STOCK_QUANTITY}.`);
            }
        }

        const result = runInTransaction(() => {
            const inventory = readCollection<InventoryItem>('inventory');
            const productTypes = readCollection<ProductType>('productTypes');
            const inventoryLogs = readCollection<InventoryLog>('inventoryLogs');

            const sessionId = `STK-${Date.now()}`;
            const nowIso = new Date().toISOString();
            const nowMs = Date.now();
            const pendingLogs: InventoryLog[] = [];
            let logIdx = 0;

            const adjMap = new Map<string, number>();
            for (const adj of adjustments) {
                adjMap.set(adj.inventoryItemId as string, adj.countedQty as number);
            }

            const updated = inventory.map(item => {
                const rawQty = adjMap.get(item.id);
                if (rawQty === undefined || rawQty === item.stock) return item;
                if (isSerialTrackedItem(item) && rawQty > 1) {
                    throw new OpsError(400, `Serial-tracked item ${item.id} countedQty must be 0 or 1.`);
                }
                if (Math.abs(rawQty - item.stock) > MAX_STOCK_ADJUST_DELTA) {
                    throw new OpsError(400, `Stock take variance for ${item.id} exceeds max delta of ${MAX_STOCK_ADJUST_DELTA}.`);
                }
                const countedQty = isSerialTrackedItem(item) ? clampSerialStock(rawQty) : rawQty;
                pendingLogs.push({
                    id: `LOG-${nowMs}-${logIdx++}`,
                    date: nowIso,
                    inventoryItemId: item.id,
                    productName: getProductName(productTypes, item.productTypeId),
                    change: countedQty - item.stock,
                    newQuantity: countedQty,
                    reason: `Stock Take ${sessionId}`,
                    referenceId: sessionId,
                });
                return { ...item, stock: countedQty };
            });

            if (pendingLogs.length === 0) {
                return { adjustedCount: 0, collections: {}, versions: {} };
            }

            const updatedInventory = normalizeInventoryRecords(updated);
            const nextLogs = [...pendingLogs.reverse(), ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);

            const invRes = setData('inventory', updatedInventory);
            const logsRes = setData('inventoryLogs', nextLogs);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_STOCK_TAKE',
                entityType: 'Inventory',
                entityId: sessionId,
                details: `Adjusted ${pendingLogs.length} inventory item(s)`,
            });

            return {
                adjustedCount: pendingLogs.length,
                collections: { inventory: updatedInventory, inventoryLogs: nextLogs },
                versions: { inventory: invRes.version, inventoryLogs: logsRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Service Jobs (including warranty/RMA claims)
// ---------------------------------------------------------------------------

opsRouter.post('/service-jobs', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single service job object.');
        }
        const body = req.body as Partial<ServiceJob>;
        if (!body.customerName || typeof body.customerName !== 'string' || !body.customerName.trim()) {
            throw new OpsError(400, 'customerName is required.');
        }
        if (!body.issueDescription || typeof body.issueDescription !== 'string' || !body.issueDescription.trim()) {
            throw new OpsError(400, 'issueDescription is required.');
        }

        const result = runInTransaction(() => {
            const serviceJobs = readCollection<ServiceJob>('serviceJobs');
            const job: ServiceJob = {
                ...(body as Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>),
                id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `JOB${Date.now()}`,
                customerName: body.customerName!.trim(),
                customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : '',
                vehicleDetails: typeof body.vehicleDetails === 'string' ? body.vehicleDetails : '',
                issueDescription: body.issueDescription!.trim(),
                priority: body.priority === 'Low' || body.priority === 'High' ? body.priority : 'Medium',
                status: body.status ?? ServiceJobStatus.PENDING,
                receivedDate: body.receivedDate || new Date().toISOString(),
            };
            const nextJobs = [job, ...serviceJobs];
            const jobRes = setData('serviceJobs', nextJobs);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_SERVICE_JOB_CREATE',
                entityType: 'ServiceJob',
                entityId: job.id,
                details: `Created service job for ${job.customerName}`,
            });

            return {
                serviceJob: job,
                collections: { serviceJobs: nextJobs },
                versions: { serviceJobs: jobRes.version },
            };
        });

        res.status(201).json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.patch('/service-jobs/:id', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single service job update object.');
        }
        const { id } = req.params;
        const updates = req.body as Partial<ServiceJob>;

        const result = runInTransaction(() => {
            const serviceJobs = readCollection<ServiceJob>('serviceJobs');
            const existing = serviceJobs.find(j => j.id === id);
            if (!existing) {
                throw new OpsError(404, 'Service job not found.');
            }
            const updated: ServiceJob = { ...existing, ...updates, id: existing.id };
            const nextJobs = serviceJobs.map(j => j.id === id ? updated : j);
            const jobRes = setData('serviceJobs', nextJobs);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_SERVICE_JOB_UPDATE',
                entityType: 'ServiceJob',
                entityId: id,
                details: `Updated service job status=${updated.status}`,
            });

            return {
                serviceJob: updated,
                collections: { serviceJobs: nextJobs },
                versions: { serviceJobs: jobRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Warranty Logs
// ---------------------------------------------------------------------------

opsRouter.post('/warranty-logs', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single warranty log object.');
        }
        const body = req.body as Partial<WarrantyLog>;
        if (!body.serialNumber || typeof body.serialNumber !== 'string') {
            throw new OpsError(400, 'serialNumber is required.');
        }
        if (!body.customerName || typeof body.customerName !== 'string') {
            throw new OpsError(400, 'customerName is required.');
        }

        const result = runInTransaction(() => {
            const logs = readCollection<WarrantyLog>('warrantyLogs');
            const entry: WarrantyLog = {
                ...(body as Omit<WarrantyLog, 'id'>),
                id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `WTY-${Date.now()}`,
            };
            const nextLogs = [...logs, entry];
            const wtyRes = setData('warrantyLogs', nextLogs);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_WARRANTY_LOG_CREATE',
                entityType: 'WarrantyLog',
                entityId: entry.id,
                details: `Recorded warranty log for serial ${entry.serialNumber}`,
            });

            return {
                warrantyLog: entry,
                collections: { warrantyLogs: nextLogs },
                versions: { warrantyLogs: wtyRes.version },
            };
        });

        res.status(201).json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.patch('/warranty-logs/:id', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single warranty log update object.');
        }
        const { id } = req.params;
        const updates = req.body as Partial<WarrantyLog>;

        const result = runInTransaction(() => {
            const logs = readCollection<WarrantyLog>('warrantyLogs');
            const existing = logs.find(l => l.id === id);
            if (!existing) {
                throw new OpsError(404, 'Warranty log not found.');
            }
            const updated: WarrantyLog = { ...existing, ...updates, id: existing.id };
            const nextLogs = logs.map(l => l.id === id ? updated : l);
            const wtyRes = setData('warrantyLogs', nextLogs);

            return {
                warrantyLog: updated,
                collections: { warrantyLogs: nextLogs },
                versions: { warrantyLogs: wtyRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Scrap Inventory
// ---------------------------------------------------------------------------

opsRouter.post('/scrap', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single scrap item object.');
        }
        const body = req.body as Partial<ScrapItem>;
        if (!body.productName || typeof body.productName !== 'string') {
            throw new OpsError(400, 'productName is required.');
        }

        const result = runInTransaction(() => {
            const scrapInventory = readCollection<ScrapItem>('scrapInventory');
            const item: ScrapItem = {
                ...(body as Omit<ScrapItem, 'id'>),
                id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `SCRAP${Date.now()}`,
                date: body.date || new Date().toISOString(),
                category: body.category || 'Battery',
                quantity: typeof body.quantity === 'number' && body.quantity > 0 ? body.quantity : 1,
                purchasePrice: typeof body.purchasePrice === 'number' && Number.isFinite(body.purchasePrice) ? body.purchasePrice : 0,
                status: body.status || 'In Stock',
            };
            const nextScrap = [...scrapInventory, item];
            const scrapRes = setData('scrapInventory', nextScrap);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_SCRAP_CREATE',
                entityType: 'ScrapItem',
                entityId: item.id,
                details: `Added scrap item ${item.productName}`,
            });

            return {
                scrapItem: item,
                collections: { scrapInventory: nextScrap },
                versions: { scrapInventory: scrapRes.version },
            };
        });

        res.status(201).json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.patch('/scrap/:id', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a scrap update object.');
        }
        const { id } = req.params;
        const { status, notes } = req.body as { status?: unknown; notes?: unknown };
        if (status !== 'In Stock' && status !== 'Sold' && status !== 'Disposed') {
            throw new OpsError(400, 'Valid status ("In Stock", "Sold", or "Disposed") is required.');
        }

        const result = runInTransaction(() => {
            const scrapInventory = readCollection<ScrapItem>('scrapInventory');
            const existing = scrapInventory.find(s => s.id === id);
            if (!existing) {
                throw new OpsError(404, 'Scrap item not found.');
            }
            const updated: ScrapItem = {
                ...existing,
                status,
                ...(typeof notes === 'string' ? { notes } : {}),
            };
            const nextScrap = scrapInventory.map(s => s.id === id ? updated : s);
            const scrapRes = setData('scrapInventory', nextScrap);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_SCRAP_UPDATE',
                entityType: 'ScrapItem',
                entityId: id,
                details: `Marked scrap ${existing.productName} as ${status}`,
            });

            return {
                scrapItem: updated,
                collections: { scrapInventory: nextScrap },
                versions: { scrapInventory: scrapRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Customer Profiles
// ---------------------------------------------------------------------------

opsRouter.put('/customers/:id', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single customer profile object.');
        }
        const id = decodeURIComponent(req.params.id);
        const body = req.body as Partial<CustomerProfile>;
        if (!id.trim()) {
            throw new OpsError(400, 'Customer profile id is required.');
        }
        if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
            throw new OpsError(400, 'Customer name is required.');
        }

        const result = runInTransaction(() => {
            const profiles = readCollection<CustomerProfile>('customerProfiles');
            const profile: CustomerProfile = {
                ...body,
                id,
                name: body.name!.trim(),
                phone: typeof body.phone === 'string' ? body.phone : '',
            };
            const idx = profiles.findIndex(p => p.id === id);
            const nextProfiles = idx >= 0
                ? profiles.map(p => p.id === id ? profile : p)
                : [...profiles, profile];
            const cpRes = setData('customerProfiles', nextProfiles);

            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
                action: 'OPS_CUSTOMER_UPSERT',
                entityType: 'CustomerProfile',
                entityId: id,
                details: `Saved customer profile ${profile.name}`,
            });

            return {
                customerProfile: profile,
                collections: { customerProfiles: nextProfiles },
                versions: { customerProfiles: cpRes.version },
            };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// App Notifications (sync, mark read, dismiss)
// ---------------------------------------------------------------------------

opsRouter.post('/notifications/sync', (req: Request, res: Response) => {
    try {
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected notification sync payload.');
        }
        const { syncKey, notifications } = req.body as {
            syncKey?: unknown;
            notifications?: unknown;
        };
        if (typeof syncKey !== 'string') {
            throw new OpsError(400, 'syncKey string is required.');
        }
        if (notifications !== undefined && !Array.isArray(notifications)) {
            throw new OpsError(400, 'notifications must be an array when provided.');
        }

        const result = runInTransaction(() => {
            const versions: Record<string, number> = {};
            const collections: Record<string, unknown> = {};

            const keyRes = setData('notificationSyncKey', syncKey);
            versions.notificationSyncKey = keyRes.version;
            collections.notificationSyncKey = syncKey;

            const existing = readCollection<AppNotification>('appNotifications');
            const incoming = (notifications as Omit<AppNotification, 'id'>[] | undefined) ?? [];

            if (incoming.length > 0) {
                const existingRefs = new Set(existing.map(n => `${n.type}-${n.referenceId || n.title}`));
                const nowMs = Date.now();
                const toAdd: AppNotification[] = incoming
                    .filter(n => isPlainObject(n) && typeof n.title === 'string' && !existingRefs.has(`${n.type}-${n.referenceId || n.title}`))
                    .map((n, i) => ({ ...n, id: `NOTIF-${nowMs}-${i}` }));
                if (toAdd.length > 0) {
                    const nextNotifs = [...toAdd, ...existing].slice(0, MAX_NOTIFICATIONS);
                    const notifRes = setData('appNotifications', nextNotifs);
                    versions.appNotifications = notifRes.version;
                    collections.appNotifications = nextNotifs;
                }
            }

            return { collections, versions };
        });

        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.patch('/notifications/:id/read', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const result = runInTransaction(() => {
            const existing = readCollection<AppNotification>('appNotifications');
            const nextNotifs = existing.map(n => n.id === id ? { ...n, read: true } : n);
            const notifRes = setData('appNotifications', nextNotifs);
            return {
                collections: { appNotifications: nextNotifs },
                versions: { appNotifications: notifRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.post('/notifications/mark-all-read', (_req: Request, res: Response) => {
    try {
        const result = runInTransaction(() => {
            const existing = readCollection<AppNotification>('appNotifications');
            const nextNotifs = existing.map(n => ({ ...n, read: true }));
            const notifRes = setData('appNotifications', nextNotifs);
            return {
                collections: { appNotifications: nextNotifs },
                versions: { appNotifications: notifRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.delete('/notifications/:id', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const result = runInTransaction(() => {
            const existing = readCollection<AppNotification>('appNotifications');
            const nextNotifs = existing.filter(n => n.id !== id);
            const notifRes = setData('appNotifications', nextNotifs);
            return {
                collections: { appNotifications: nextNotifs },
                versions: { appNotifications: notifRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Held Bills: counter-level parked drafts (single-bill upsert/delete/prune)
// ---------------------------------------------------------------------------

function isHeldBillExpiredServer(bill: HeldBill, nowMs: number): boolean {
    if (!bill.expiresAt) return false;
    const exp = Date.parse(bill.expiresAt);
    return Number.isFinite(exp) && exp <= nowMs;
}

opsRouter.put('/held-bills/:id', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        if (!isPlainObject(req.body)) {
            throw new OpsError(400, 'Expected a single held bill object.');
        }
        const body = req.body as unknown as Partial<HeldBill>;
        if (!body.label || typeof body.label !== 'string') {
            throw new OpsError(400, 'Held bill label is required.');
        }
        if (!body.savedAt || typeof body.savedAt !== 'string') {
            throw new OpsError(400, 'Held bill savedAt is required.');
        }
        const held: HeldBill = { ...(body as HeldBill), id };
        const result = runInTransaction(() => {
            const nowMs = Date.now();
            const existing = readCollection<HeldBill>('heldBills');
            const active = existing.filter(b => b.id !== id && !isHeldBillExpiredServer(b, nowMs));
            const next = [held, ...active];
            const heldRes = setData('heldBills', next);
            return {
                heldBill: held,
                collections: { heldBills: next },
                versions: { heldBills: heldRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.post('/held-bills/prune', (_req: Request, res: Response) => {
    try {
        const result = runInTransaction(() => {
            const nowMs = Date.now();
            const existing = readCollection<HeldBill>('heldBills');
            const next = existing.filter(b => !isHeldBillExpiredServer(b, nowMs));
            const heldRes = setData('heldBills', next);
            return {
                removedCount: existing.length - next.length,
                collections: { heldBills: next },
                versions: { heldBills: heldRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.delete('/held-bills/:id', (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const result = runInTransaction(() => {
            const existing = readCollection<HeldBill>('heldBills');
            const next = existing.filter(b => b.id !== id);
            const heldRes = setData('heldBills', next);
            return {
                collections: { heldBills: next },
                versions: { heldBills: heldRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});

opsRouter.delete('/held-bills', (_req: Request, res: Response) => {
    try {
        const result = runInTransaction(() => {
            const heldRes = setData('heldBills', []);
            return {
                collections: { heldBills: [] as HeldBill[] },
                versions: { heldBills: heldRes.version },
            };
        });
        res.json(result);
    } catch (err) {
        handleOpsError(res, err);
    }
});
