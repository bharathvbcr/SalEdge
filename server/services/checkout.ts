import crypto from 'crypto';
import {
    appendAuditLog,
    getData,
    getDb,
    runImmediateTransaction,
    setData,
} from '../db.js';
import type {
    AppConfig,
    InventoryItem,
    InventoryLog,
    ProductType,
    ScrapItem,
    Transaction,
    WarrantyLog,
} from '../../types.js';
import {
    formatInvoiceNumber,
    getIndianFinancialYear,
    mergeInvoiceNumbering,
    resolveDocumentType,
    validateInvoiceNumber,
} from '../../utils/invoiceNumbering.js';
import {
    clampSerialStock,
    isSerialTrackedItem,
    parseTransactionSerials,
    validateUniqueCartSerials,
} from '../../utils/serialNumbers.js';
import { computeWarrantyEnds } from '../../utils/warrantyDates.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../../utils/transactionStatus.js';

const MAX_INVENTORY_LOGS = 1000;

export class CheckoutError extends Error {
    status: number;
    code: string;
    constructor(message: string, status = 400, code = 'checkout_error') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export interface CheckoutActor {
    userId?: number;
    username: string;
    role: string;
}

export interface CheckoutPayload {
    transaction: Omit<Transaction, 'id'>;
    existingTransactionId?: string;
    /** When set, creates a new finalized Sale invoice and marks the referenced quotation as 'Converted'. */
    convertFromQuotationId?: string;
}

export interface CheckoutResult {
    transaction: Transaction;
    versions: Record<string, number>;
    collections: {
        transactions: Transaction[];
        inventory?: InventoryItem[];
        inventoryLogs?: InventoryLog[];
        scrapInventory?: ScrapItem[];
        warrantyLogs?: WarrantyLog[];
    };
}

export interface CheckoutTestHooks {
    /** Optional hook invoked right before the SQLite transaction commits (used to test atomic rollback). */
    beforeCommit?: (committed: Transaction) => void;
}

function generateId(prefix: string): string {
    return `${prefix}${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

function getProductName(productTypes: ProductType[], productTypeId: string): string {
    const pt = productTypes.find(p => p.id === productTypeId);
    return pt ? `${pt.brandName} ${pt.name}` : 'Unknown Product';
}

function buildWarrantyLogs(transaction: Transaction): WarrantyLog[] {
    const created: WarrantyLog[] = [];
    const now = Date.now();
    let idx = 0;
    for (const item of transaction.items) {
        if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = parseTransactionSerials(item.serialNumbers);
            for (const serial of serials) {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0,
                );
                created.push({
                    id: `WTY-${now}-${idx++}-${crypto.randomBytes(2).toString('hex')}`,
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
    return created;
}

function validateTransactionInput(tx: Omit<Transaction, 'id'>): void {
    if (!tx || typeof tx !== 'object') {
        throw new CheckoutError('Transaction payload is required.', 400, 'invalid_payload');
    }
    if (!tx.firmId || typeof tx.firmId !== 'string' || !tx.firmId.trim()) {
        throw new CheckoutError('A valid firmId is required.', 400, 'invalid_firm');
    }
    if (tx.type !== 'Sale' && tx.type !== 'Return') {
        throw new CheckoutError('Transaction type must be "Sale" or "Return".', 400, 'invalid_type');
    }
    if (!isFinalizedSaleStatus(tx.status) && !isNonSaleStatus(tx.status)) {
        throw new CheckoutError('Transaction status must be "Paid", "Due", "Quotation", "Converted", or "Expired".', 400, 'invalid_status');
    }
    if (!tx.customerName || typeof tx.customerName !== 'string' || !tx.customerName.trim()) {
        throw new CheckoutError('Customer name is required.', 400, 'invalid_customer');
    }
    if (!Array.isArray(tx.items) || tx.items.length === 0) {
        throw new CheckoutError('At least one line item is required.', 400, 'empty_items');
    }

    for (const item of tx.items) {
        if (!item || typeof item !== 'object') {
            throw new CheckoutError('Invalid line item in cart.', 400, 'invalid_item');
        }
        if (typeof item.quantity !== 'number' || !Number.isInteger(item.quantity) || item.quantity <= 0) {
            throw new CheckoutError(`Invalid quantity for item "${item.name || item.id}".`, 400, 'invalid_quantity');
        }
        if (typeof item.price !== 'number' || !Number.isFinite(item.price)) {
            throw new CheckoutError(`Invalid price for item "${item.name || item.id}".`, 400, 'invalid_price');
        }
    }

    if (!isNonSaleStatus(tx.status) && tx.type !== 'Return') {
        const serials = tx.items
            .filter(item => !item.isCustom && !item.isBuyback)
            .flatMap(item => parseTransactionSerials(item.serialNumbers));
        const dupError = validateUniqueCartSerials(serials);
        if (dupError) {
            throw new CheckoutError(dupError, 400, 'duplicate_serial');
        }
    }
}

function isInvoiceNumberUsed(
    firmId: string,
    financialYearKey: string,
    candidate: string,
    existingTransactions: Transaction[],
    excludeTransactionId?: string,
): boolean {
    const db = getDb();
    const normalized = candidate.trim().toUpperCase();
    const row = db.prepare(`
        SELECT transaction_id FROM issued_invoice_numbers
        WHERE firm_id = ? AND financial_year = ? AND UPPER(invoice_number) = ?
    `).get(firmId, financialYearKey, normalized) as { transaction_id: string } | undefined;
    if (row && row.transaction_id !== excludeTransactionId) {
        return true;
    }

    for (const t of existingTransactions) {
        if (t.id === excludeTransactionId) continue;
        if (t.firmId !== firmId || !t.invoiceNumber) continue;
        try {
            const txFy = getIndianFinancialYear(t.date);
            if (txFy.key === financialYearKey && t.invoiceNumber.trim().toUpperCase() === normalized) {
                return true;
            }
        } catch {
            // Ignore malformed legacy dates when checking collisions
        }
    }
    return false;
}

/**
 * Atomically executes a POS or Mobile Companion checkout (Sale, Return/Credit Note,
 * Quotation, or Quotation-to-Sale conversion) inside a single SQLite BEGIN IMMEDIATE
 * transaction. Any validation error, stock shortage, or unexpected exception rolls back
 * the entire transaction — including invoice sequence allocation.
 */
export function executeCheckout(
    payload: CheckoutPayload,
    actor: CheckoutActor,
    hooks?: CheckoutTestHooks,
): CheckoutResult {
    return runImmediateTransaction(() => {
        const db = getDb();
        const txInput = payload.transaction;
        validateTransactionInput(txInput);

        const dateIso = txInput.date && !Number.isNaN(new Date(txInput.date).getTime())
            ? txInput.date
            : new Date().toISOString();
        const fy = getIndianFinancialYear(dateIso);

        // Load persisted collections from app_data
        const config = getData<AppConfig>('config')?.value;
        const firm = config?.firms?.find(f => f.id === txInput.firmId);
        if (config?.firms?.length && !firm) {
            throw new CheckoutError(`Unknown firm "${txInput.firmId}".`, 400, 'unknown_firm');
        }

        const existingTransactions = getData<Transaction[]>('transactions')?.value ?? [];
        const inventory = getData<InventoryItem[]>('inventory')?.value ?? [];
        const productTypes = getData<ProductType[]>('productTypes')?.value ?? [];
        const inventoryLogs = getData<InventoryLog[]>('inventoryLogs')?.value ?? [];
        const scrapInventory = getData<ScrapItem[]>('scrapInventory')?.value ?? [];
        const warrantyLogs = getData<WarrantyLog[]>('warrantyLogs')?.value ?? [];

        const existingTx = payload.existingTransactionId
            ? existingTransactions.find(t => t.id === payload.existingTransactionId)
            : undefined;
        if (payload.existingTransactionId && !existingTx) {
            throw new CheckoutError(`Transaction "${payload.existingTransactionId}" not found.`, 404, 'not_found');
        }

        const sourceQuotation = payload.convertFromQuotationId
            ? existingTransactions.find(t => t.id === payload.convertFromQuotationId)
            : undefined;
        if (payload.convertFromQuotationId && !sourceQuotation) {
            throw new CheckoutError(`Quotation "${payload.convertFromQuotationId}" not found.`, 404, 'not_found');
        }
        if (sourceQuotation && !isNonSaleStatus(sourceQuotation.status)) {
            throw new CheckoutError('Only quotations can be converted to an invoice.', 400, 'invalid_conversion');
        }

        const effectiveStatus: Transaction['status'] = sourceQuotation
            ? (isFinalizedSaleStatus(txInput.status) ? txInput.status : 'Paid')
            : txInput.status;
        const effectiveType: Transaction['type'] = sourceQuotation ? 'Sale' : txInput.type;

        const isConversion = Boolean(sourceQuotation) || (!!existingTx && isNonSaleStatus(existingTx.status) && !isNonSaleStatus(effectiveStatus));
        const isUpdateOfCommitted = !!existingTx && !isNonSaleStatus(existingTx.status);
        const isReturn = effectiveType === 'Return';

        // 1. Validate & compute inventory adjustments BEFORE committing anything
        const stockAdjustments = new Map<string, number>();
        if (!existingTx) {
            if (!isNonSaleStatus(effectiveStatus)) {
                for (const item of txInput.items) {
                    if (item.isCustom || item.isBuyback) continue;
                    const delta = isReturn ? item.quantity : -item.quantity;
                    stockAdjustments.set(item.id, (stockAdjustments.get(item.id) ?? 0) + delta);
                }
            }
        } else {
            const wasQuotation = isNonSaleStatus(existingTx.status);
            const isNowActive = !isNonSaleStatus(effectiveStatus);
            const origMap = new Map<string, number>();
            const nextMap = new Map<string, number>();

            if (!wasQuotation) {
                for (const item of existingTx.items) {
                    if (item.isCustom || item.isBuyback) continue;
                    origMap.set(item.id, (origMap.get(item.id) ?? 0) + item.quantity);
                }
            }
            if (isNowActive) {
                for (const item of txInput.items) {
                    if (item.isCustom || item.isBuyback) continue;
                    nextMap.set(item.id, (nextMap.get(item.id) ?? 0) + item.quantity);
                }
            }

            const allIds = new Set([...origMap.keys(), ...nextMap.keys()]);
            for (const itemId of allIds) {
                const origQty = origMap.get(itemId) ?? 0;
                const nextQty = nextMap.get(itemId) ?? 0;
                const delta = isReturn ? (nextQty - origQty) : (origQty - nextQty);
                if (delta !== 0) {
                    stockAdjustments.set(itemId, delta);
                }
            }
        }

        const pendingLogs: InventoryLog[] = [];
        let inventoryChanged = false;
        const txId = existingTx ? existingTx.id : generateId('TRN');

        const updatedInventory = inventory.map(invItem => {
            const delta = stockAdjustments.get(invItem.id);
            if (delta === undefined || delta === 0) return invItem;

            if (delta < 0 && invItem.stock + delta < 0) {
                const name = getProductName(productTypes, invItem.productTypeId);
                throw new CheckoutError(
                    `Insufficient stock for "${name}" (available: ${invItem.stock}, requested: ${Math.abs(delta)}).`,
                    409,
                    'insufficient_stock',
                );
            }

            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + delta)
                : invItem.stock + delta;

            const actualChange = newStock - invItem.stock;
            inventoryChanged = true;
            pendingLogs.push({
                id: generateId('LOG'),
                date: new Date().toISOString(),
                inventoryItemId: invItem.id,
                productName: getProductName(productTypes, invItem.productTypeId),
                change: actualChange,
                newQuantity: newStock,
                reason: isConversion
                    ? 'Sale from Quotation'
                    : existingTx
                        ? 'Sale Updated'
                        : isReturn
                            ? 'Sales Return'
                            : 'Sale',
                referenceId: txId,
            });
            return { ...invItem, stock: newStock };
        });

        // Ensure every deducted non-custom/non-buyback item actually existed in inventory
        for (const [itemId, delta] of stockAdjustments.entries()) {
            if (delta < 0 && !inventory.some(inv => inv.id === itemId)) {
                throw new CheckoutError(
                    `Inventory item "${itemId}" no longer exists in stock.`,
                    409,
                    'missing_inventory',
                );
            }
        }

        // 2. Allocate or validate GST Rule 46 invoice number
        const docType = resolveDocumentType({
            type: effectiveType,
            status: effectiveStatus,
            taxRegime: txInput.taxRegime,
        });

        const rawManual = typeof txInput.invoiceNumber === 'string' ? txInput.invoiceNumber.trim() : '';
        let assignedInvoiceNumber: string;
        const conversionSource = sourceQuotation ?? existingTx;
        let preservedQuotationNumber = txInput.quotationNumber ?? conversionSource?.quotationNumber;

        if (isUpdateOfCommitted) {
            // Guardrail: never retroactively renumber historical filed invoices
            if (existingTx.invoiceNumber) {
                if (rawManual && rawManual !== existingTx.invoiceNumber) {
                    throw new CheckoutError(
                        `Cannot renumber already-issued invoice "${existingTx.invoiceNumber}".`,
                        400,
                        'renumber_prohibited',
                    );
                }
                assignedInvoiceNumber = existingTx.invoiceNumber;
            } else if (rawManual) {
                const err = validateInvoiceNumber(rawManual);
                if (err) throw new CheckoutError(err, 400, 'invalid_invoice_number');
                if (isInvoiceNumberUsed(txInput.firmId, fy.key, rawManual, existingTransactions, existingTx.id)) {
                    throw new CheckoutError(
                        `Invoice number "${rawManual}" is already used for this firm in FY ${fy.key}.`,
                        409,
                        'duplicate_invoice_number',
                    );
                }
                assignedInvoiceNumber = rawManual;
                db.prepare(`
                    INSERT INTO issued_invoice_numbers (firm_id, financial_year, invoice_number, transaction_id, doc_type, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(txInput.firmId, fy.key, assignedInvoiceNumber, txId, docType, new Date().toISOString());
            } else {
                // Keep historical unnumbered transaction untouched unless explicitly numbered
                assignedInvoiceNumber = '';
            }
        } else {
            // New transaction OR Quotation-to-Sale conversion
            if (isConversion && conversionSource?.invoiceNumber) {
                preservedQuotationNumber = conversionSource.invoiceNumber;
            }

            // If converting a quotation and the UI still carried the quotation number, treat as auto-generate
            const effectiveManual = (isConversion && rawManual && rawManual === conversionSource?.invoiceNumber)
                ? ''
                : rawManual;

            if (effectiveManual) {
                const err = validateInvoiceNumber(effectiveManual);
                if (err) throw new CheckoutError(err, 400, 'invalid_invoice_number');
                if (isInvoiceNumberUsed(txInput.firmId, fy.key, effectiveManual, existingTransactions, existingTx?.id)) {
                    throw new CheckoutError(
                        `Invoice number "${effectiveManual}" is already used for this firm in FY ${fy.key}.`,
                        409,
                        'duplicate_invoice_number',
                    );
                }
                assignedInvoiceNumber = effectiveManual;
                db.prepare(`
                    INSERT INTO issued_invoice_numbers (firm_id, financial_year, invoice_number, transaction_id, doc_type, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(txInput.firmId, fy.key, assignedInvoiceNumber, txId, docType, new Date().toISOString());
            } else {
                const numbering = mergeInvoiceNumbering(firm?.financials?.invoiceNumbering, txInput.firmId);
                const rule = numbering.series[docType];

                const seqRow = db.prepare(`
                    SELECT last_seq FROM invoice_sequences
                    WHERE firm_id = ? AND financial_year = ? AND doc_type = ?
                `).get(txInput.firmId, fy.key, docType) as { last_seq: number } | undefined;

                let nextSeq = Math.max((seqRow?.last_seq ?? 0) + 1, rule.startingNumber);
                let candidate = formatInvoiceNumber(rule, numbering.fyFormat, numbering.separator, fy, nextSeq);

                while (isInvoiceNumberUsed(txInput.firmId, fy.key, candidate, existingTransactions, existingTx?.id)) {
                    nextSeq += 1;
                    candidate = formatInvoiceNumber(rule, numbering.fyFormat, numbering.separator, fy, nextSeq);
                }

                const validationErr = validateInvoiceNumber(candidate);
                if (validationErr) {
                    throw new CheckoutError(validationErr, 400, 'invoice_format_invalid');
                }

                const nowIso = new Date().toISOString();
                db.prepare(`
                    INSERT INTO invoice_sequences (firm_id, financial_year, doc_type, last_seq, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(firm_id, financial_year, doc_type) DO UPDATE SET
                        last_seq = excluded.last_seq,
                        updated_at = excluded.updated_at
                `).run(txInput.firmId, fy.key, docType, nextSeq, nowIso);

                db.prepare(`
                    INSERT INTO issued_invoice_numbers (firm_id, financial_year, invoice_number, transaction_id, doc_type, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(txInput.firmId, fy.key, candidate, txId, docType, nowIso);

                assignedInvoiceNumber = candidate;
            }
        }

        // 3. Resolve originalInvoiceNumber for Returns / Credit Notes
        let resolvedOriginalInvoiceNumber = txInput.originalInvoiceNumber;
        if (isReturn && txInput.originalTransactionId && !resolvedOriginalInvoiceNumber) {
            const origTx = existingTransactions.find(t => t.id === txInput.originalTransactionId);
            if (origTx?.invoiceNumber) {
                resolvedOriginalInvoiceNumber = origTx.invoiceNumber;
            }
        }

        const committedTx: Transaction = {
            ...txInput,
            id: txId,
            type: effectiveType,
            status: effectiveStatus,
            validUntil: sourceQuotation ? undefined : txInput.validUntil,
            date: dateIso,
            invoiceNumber: assignedInvoiceNumber || undefined,
            ...(resolvedOriginalInvoiceNumber ? { originalInvoiceNumber: resolvedOriginalInvoiceNumber } : {}),
            ...(preservedQuotationNumber ? { quotationNumber: preservedQuotationNumber } : {}),
        };

        // 4. Update transactions collection
        const updatedTransactions = sourceQuotation
            ? [
                committedTx,
                ...existingTransactions.map(t =>
                    t.id === sourceQuotation.id
                        ? { ...t, status: 'Converted' as const, convertedToTransactionId: committedTx.id }
                        : t,
                ),
            ]
            : existingTx
                ? existingTransactions.map(t => (t.id === existingTx.id ? committedTx : t))
                : [committedTx, ...existingTransactions];

        const versions: Record<string, number> = {};
        const collections: CheckoutResult['collections'] = {
            transactions: updatedTransactions,
        };

        const txWrite = setData('transactions', updatedTransactions);
        versions.transactions = txWrite.version;

        // 5. Persist inventory & inventory logs if changed
        if (inventoryChanged) {
            const invWrite = setData('inventory', updatedInventory);
            versions.inventory = invWrite.version;
            collections.inventory = updatedInventory;

            const updatedLogs = [...pendingLogs, ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);
            const logsWrite = setData('inventoryLogs', updatedLogs);
            versions.inventoryLogs = logsWrite.version;
            collections.inventoryLogs = updatedLogs;
        }

        // 6. Update scrapInventory for buybacks (on new active sale or quotation conversion)
        if ((!existingTx || isConversion) && !isNonSaleStatus(committedTx.status)) {
            const newScrapItems: ScrapItem[] = [];
            for (const item of committedTx.items) {
                if (item.isBuyback) {
                    newScrapItems.push({
                        id: generateId('SCRAP'),
                        date: committedTx.date,
                        sourceTransactionId: committedTx.id,
                        productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
                        category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
                        quantity: item.quantity,
                        purchasePrice: Math.abs(item.price),
                        status: 'In Stock',
                        notes: `Buyback from ${committedTx.customerName}`,
                    });
                }
            }
            if (newScrapItems.length > 0) {
                const updatedScrap = [...scrapInventory, ...newScrapItems];
                const scrapWrite = setData('scrapInventory', updatedScrap);
                versions.scrapInventory = scrapWrite.version;
                collections.scrapInventory = updatedScrap;
            }
        }

        // 7. Update warrantyLogs
        let updatedWarrantyLogs = warrantyLogs;
        let warrantyChanged = false;

        if (existingTx) {
            const filtered = updatedWarrantyLogs.filter(log => log.transactionId !== existingTx.id);
            if (filtered.length !== updatedWarrantyLogs.length) {
                updatedWarrantyLogs = filtered;
                warrantyChanged = true;
            }
        }

        if (!isNonSaleStatus(committedTx.status)) {
            if (isReturn && committedTx.originalTransactionId) {
                const returnedSerials = new Set(
                    committedTx.items.flatMap(item => parseTransactionSerials(item.serialNumbers)),
                );
                if (returnedSerials.size > 0) {
                    const filtered = updatedWarrantyLogs.filter(log =>
                        !(log.transactionId === committedTx.originalTransactionId &&
                            returnedSerials.has(log.serialNumber)),
                    );
                    if (filtered.length !== updatedWarrantyLogs.length) {
                        updatedWarrantyLogs = filtered;
                        warrantyChanged = true;
                    }
                }
            } else if (!isReturn) {
                const addedWarranties = buildWarrantyLogs(committedTx);
                if (addedWarranties.length > 0) {
                    updatedWarrantyLogs = [...updatedWarrantyLogs, ...addedWarranties];
                    warrantyChanged = true;
                }
            }
        }

        if (warrantyChanged) {
            const wtyWrite = setData('warrantyLogs', updatedWarrantyLogs);
            versions.warrantyLogs = wtyWrite.version;
            collections.warrantyLogs = updatedWarrantyLogs;
        }

        // 8. Append immutable audit log entry inside the same SQLite transaction
        const actionLabel = isConversion
            ? 'UPDATE'
            : existingTx
                ? 'UPDATE'
                : 'CREATE';
        const docSummary = isNonSaleStatus(committedTx.status)
            ? 'Quotation'
            : isReturn
                ? 'Credit Note'
                : committedTx.taxRegime === 'Composition'
                    ? 'Bill of Supply'
                    : 'Tax Invoice';

        appendAuditLog({
            userId: actor.userId,
            username: actor.username,
            role: actor.role,
            action: actionLabel,
            entityType: 'Transaction',
            entityId: committedTx.id,
            details: isConversion
                ? `Converted Quotation ${preservedQuotationNumber || conversionSource?.id} to ${docSummary} ${committedTx.invoiceNumber || committedTx.id} for ${committedTx.customerName} (Total: ${committedTx.total})`
                : `${existingTx ? 'Updated' : 'Created'} ${docSummary} ${committedTx.invoiceNumber || committedTx.id} for ${committedTx.customerName} (Firm: ${committedTx.firmId}, Total: ${committedTx.total})`,
        });

        // Optional test hook to simulate mid-transaction crash / failure before commit
        hooks?.beforeCommit?.(committedTx);

        return {
            transaction: committedTx,
            versions,
            collections,
        };
    });
}
