import crypto from 'crypto';
import type { DbStore } from '../db.js';
import type {
    AppConfig,
    Firm,
    InventoryItem,
    InventoryLog,
    ProductType,
    ScrapItem,
    ServiceJob,
    Transaction,
    WarrantyLog,
} from '../../types.js';
import {
    formatInvoiceNumber,
    getIndianFinancialYear,
    resolveFirmNumbering,
    resolveDocumentType,
    validateInvoiceNumber,
    type IndianFinancialYear,
} from '../../utils/invoiceNumbering.js';
import {
    DomainValidationError,
    applyAddTransaction,
    applyConvertQuotationToSale,
    applyUpdateTransaction,
    type TransactionState,
} from '../../utils/domainCommands.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';
import { isSerialTrackedItem, normalizeSerial, parseTransactionSerials } from '../../utils/serialNumbers.js';
import { isFinalizedSaleStatus, isNonSaleStatus, isQuotationStatus } from '../../utils/transactionStatus.js';
import { assertPeriodOpen } from './periodLocks.js';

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
    /**
     * Client-generated id for a new document. Sending the same id again
     * returns the document already recorded instead of billing twice.
     */
    transactionId?: string;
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
        serviceJobs?: ServiceJob[];
    };
    /** True when an earlier request with the same transactionId already recorded this document. */
    replayed?: boolean;
    /** True when queued mobile scans of now sold-out batteries were removed. */
    queueChanged?: boolean;
}

export interface CheckoutTestHooks {
    /** Optional hook invoked right before the SQLite transaction commits (used to test atomic rollback). */
    beforeCommit?: (committed: Transaction) => void;
}

/** Recorded by the e-invoice / e-way bill flow; a bill edit must not erase them. */
const COMPLIANCE_FIELDS = [
    'eInvoiceIrn', 'eInvoiceAckNo', 'eInvoiceAckDate', 'eInvoiceStatus',
    'eInvoiceCancelReason', 'eInvoiceCancelRemarks', 'eInvoiceCancelledAt',
    'eWayBillNo', 'eWayBillDate', 'eWayBillStatus',
    'eWayBillCancelReason', 'eWayBillCancelRemarks', 'eWayBillCancelledAt',
] as const satisfies readonly (keyof Transaction)[];

const TRANSACTION_ID_PATTERN = /^TRN[A-Za-z0-9_-]{1,60}$/;

/** Domain rejections that mean "someone else got there first" rather than "bad input". */
const CONFLICT_CODES = new Set([
    'insufficient_stock',
    'missing_inventory',
    'serial_already_in_stock',
    'already_converted',
    'duplicate_transaction',
]);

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

    if (typeof tx.total !== 'number' || !Number.isFinite(tx.total)) {
        throw new CheckoutError('Transaction total must be a number.', 400, 'invalid_total');
    }
    if (!Array.isArray(tx.payments) || tx.payments.some(p => !p || typeof p.amount !== 'number' || !Number.isFinite(p.amount))) {
        throw new CheckoutError('Payments must be a list of numeric amounts.', 400, 'invalid_payments');
    }
    if (tx.date && (typeof tx.date !== 'string' || Number.isNaN(new Date(tx.date).getTime()))) {
        throw new CheckoutError('Transaction date is not valid.', 400, 'invalid_date');
    }
}

function findFirm(config: AppConfig | undefined, firmId: string): Firm | undefined {
    const firm = config?.firms?.find(f => f.id === firmId);
    if (config?.firms?.length && !firm) {
        throw new CheckoutError(`Unknown firm "${firmId}".`, 400, 'unknown_firm');
    }
    return firm;
}

function assertGstCompliant(tx: Transaction, firm: Firm | undefined): void {
    if (tx.taxRegime !== 'Regular' && tx.taxRegime !== 'Composition') return;
    const result = validateTransactionGstCompliance(tx, firm);
    if (!result.valid) {
        throw new CheckoutError(result.error ?? 'Transaction violates GST rules.', 400, result.code);
    }
}

/** An issued document keeps its series: same firm, same financial year, same document type. */
function assertIssuedDocumentIdentity(existing: Transaction, next: Transaction): void {
    if ((existing.type ?? 'Sale') !== next.type) {
        throw new CheckoutError('A recorded sale cannot be turned into a return, or the reverse.', 400, 'type_change_prohibited');
    }
    if (isNonSaleStatus(next.status)) {
        throw new CheckoutError('A recorded bill cannot be turned back into a quotation. Record a return instead.', 400, 'invalid_status');
    }
    if (!existing.invoiceNumber) return;
    if (existing.firmId !== next.firmId) {
        throw new CheckoutError(
            `Invoice "${existing.invoiceNumber}" belongs to another firm's series and cannot be moved.`, 400, 'firm_change_prohibited',
        );
    }
    if (getIndianFinancialYear(existing.date).key !== getIndianFinancialYear(next.date).key) {
        throw new CheckoutError(
            `Invoice "${existing.invoiceNumber}" cannot be moved to another financial year.`, 400, 'financial_year_change_prohibited',
        );
    }
}

/** Reject credit notes that, together with earlier ones, return more than was sold or reuse/mismatch serials. */
export function assertReturnWithinSale(
    tx: Transaction,
    transactions: Transaction[],
    inventory: InventoryItem[] = [],
): void {
    if (tx.type !== 'Return' || isNonSaleStatus(tx.status) || !tx.originalTransactionId) return;
    const original = transactions.find(t => t.id === tx.originalTransactionId);
    if (!original) return;

    const otherActiveReturns = transactions.filter(
        t => t.id !== tx.id && t.type === 'Return' && !isNonSaleStatus(t.status) && t.originalTransactionId === original.id,
    );

    const sumById = (items: Transaction['items']) => {
        const totals = new Map<string, number>();
        for (const item of items) {
            if (item.isCustom || item.isBuyback) continue;
            totals.set(item.id, (totals.get(item.id) ?? 0) + item.quantity);
        }
        return totals;
    };

    const originalSerialsByItemId = new Map<string, Set<string>>();
    const allOriginalSerials = new Set<string>();
    for (const item of original.items) {
        if (item.isCustom || item.isBuyback) continue;
        const serials = parseTransactionSerials(item.serialNumbers);
        if (serials.length === 0) continue;
        const set = originalSerialsByItemId.get(item.id) ?? new Set<string>();
        for (const sn of serials) {
            const norm = normalizeSerial(sn).toLowerCase();
            set.add(norm);
            allOriginalSerials.add(norm);
        }
        originalSerialsByItemId.set(item.id, set);
    }

    const alreadyReturnedSerials = new Set<string>();
    for (const ret of otherActiveReturns) {
        for (const item of ret.items) {
            if (item.isCustom || item.isBuyback) continue;
            for (const sn of parseTransactionSerials(item.serialNumbers)) {
                alreadyReturnedSerials.add(normalizeSerial(sn).toLowerCase());
            }
        }
    }

    const inventoryById = new Map(inventory.map(inv => [inv.id, inv]));
    const seenInCurrentReturn = new Set<string>();

    for (const item of tx.items) {
        if (item.isCustom || item.isBuyback) continue;
        const lineSerials = parseTransactionSerials(item.serialNumbers);
        const itemOriginalSerials = originalSerialsByItemId.get(item.id);
        const invItem = inventoryById.get(item.id);
        const isSerialTracked = (itemOriginalSerials?.size ?? 0) > 0 || (invItem ? isSerialTrackedItem(invItem) : false);

        if (isSerialTracked && lineSerials.length !== item.quantity) {
            throw new CheckoutError(
                `Return quantity (${item.quantity}) for "${item.name || item.id}" must match the number of selected serial numbers (${lineSerials.length}).`,
                400,
                'return_serial_quantity_mismatch',
            );
        }

        for (const sn of lineSerials) {
            const norm = normalizeSerial(sn).toLowerCase();
            if (seenInCurrentReturn.has(norm)) {
                throw new CheckoutError(
                    `Duplicate serial "${sn}" in return.`,
                    400,
                    'duplicate_serial',
                );
            }
            seenInCurrentReturn.add(norm);

            if (itemOriginalSerials && itemOriginalSerials.size > 0) {
                if (!itemOriginalSerials.has(norm)) {
                    throw new CheckoutError(
                        `Serial "${sn}" does not belong to "${item.name || item.id}" on the original sale.`,
                        400,
                        'invalid_return_serial',
                    );
                }
            } else if (allOriginalSerials.size > 0 && !allOriginalSerials.has(norm)) {
                throw new CheckoutError(
                    `Serial "${sn}" was not sold on the original invoice.`,
                    400,
                    'invalid_return_serial',
                );
            }

            if (alreadyReturnedSerials.has(norm)) {
                throw new CheckoutError(
                    `Serial "${sn}" has already been returned on another credit note.`,
                    409,
                    'serial_already_returned',
                );
            }
        }
    }

    const sold = sumById(original.items);
    const returned = sumById(otherActiveReturns.flatMap(t => t.items));
    for (const [itemId, quantity] of sumById(tx.items)) {
        const remaining = (sold.get(itemId) ?? 0) - (returned.get(itemId) ?? 0);
        if (quantity > remaining) {
            const name = tx.items.find(i => i.id === itemId)?.name ?? itemId;
            throw new CheckoutError(
                `Cannot return ${quantity} of "${name}": only ${Math.max(0, remaining)} left to return on the original sale.`,
                409,
                'return_exceeds_sale',
            );
        }
    }
}

function isInvoiceNumberUsed(
    db: DbStore,
    firmId: string,
    financialYearKey: string,
    candidate: string,
    existingTransactions: Transaction[],
    excludeTransactionId?: string,
): boolean {
    const normalized = candidate.trim().toUpperCase();
    const holder = db.findIssuedInvoiceNumber(firmId, financialYearKey, candidate);
    if (holder !== undefined && holder !== excludeTransactionId) {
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

function reserveNumber(db: DbStore, tx: Transaction, fy: IndianFinancialYear, invoiceNumber: string): void {
    // The caller has already checked that no other transaction holds the number;
    // re-saving the same document keeps its existing reservation.
    db.reserveInvoiceNumber({
        firmId: tx.firmId,
        financialYear: fy.key,
        invoiceNumber,
        transactionId: tx.id,
        docType: resolveDocumentType(tx),
    });
}

function assignManualNumber(
    db: DbStore,
    tx: Transaction,
    fy: IndianFinancialYear,
    manual: string,
    transactions: Transaction[],
): string {
    const err = validateInvoiceNumber(manual);
    if (err) throw new CheckoutError(err, 400, 'invalid_invoice_number');
    if (isInvoiceNumberUsed(db, tx.firmId, fy.key, manual, transactions, tx.id)) {
        throw new CheckoutError(
            `Invoice number "${manual}" is already used for this firm in FY ${fy.key}.`,
            409,
            'duplicate_invoice_number',
        );
    }
    reserveNumber(db, tx, fy, manual);
    return manual;
}

/** Allocate the next number of the firm's series for this financial year and document type. */
function allocateNextNumber(
    db: DbStore,
    tx: Transaction,
    fy: IndianFinancialYear,
    firm: Firm | undefined,
    transactions: Transaction[],
): string {
    const docType = resolveDocumentType(tx);
    const numbering = resolveFirmNumbering(firm, tx.firmId);
    const rule = numbering.series[docType];
    const lastSeq = db.getInvoiceSequence(tx.firmId, fy.key, docType);

    const format = (seq: number) => formatInvoiceNumber(rule, numbering.fyFormat, numbering.separator, fy, seq);
    let nextSeq = Math.max(lastSeq + 1, rule.startingNumber);
    while (isInvoiceNumberUsed(db, tx.firmId, fy.key, format(nextSeq), transactions, tx.id)) nextSeq += 1;

    const candidate = format(nextSeq);
    const validationErr = validateInvoiceNumber(candidate);
    if (validationErr) throw new CheckoutError(validationErr, 400, 'invoice_format_invalid');

    db.setInvoiceSequence(tx.firmId, fy.key, docType, nextSeq);
    reserveNumber(db, tx, fy, candidate);
    return candidate;
}

function assignInvoiceNumber(
    db: DbStore,
    tx: Transaction,
    source: Transaction | undefined,
    firm: Firm | undefined,
    transactions: Transaction[],
): string | undefined {
    const fy = getIndianFinancialYear(tx.date);
    const manual = typeof tx.invoiceNumber === 'string' ? tx.invoiceNumber.trim() : '';
    const current = source?.invoiceNumber;

    if (source && !isNonSaleStatus(source.status)) {
        // Never retroactively renumber an issued invoice.
        if (current) {
            if (manual && manual !== current) {
                throw new CheckoutError(`Cannot renumber already-issued invoice "${current}".`, 400, 'renumber_prohibited');
            }
            return current;
        }
        // Historical unnumbered documents stay unnumbered unless one is typed in.
        return manual ? assignManualNumber(db, tx, fy, manual, transactions) : undefined;
    }

    if (source && isNonSaleStatus(tx.status)) {
        // Editing a quotation: it keeps its number unless the user typed another.
        if (current && (!manual || manual === current)) return current;
    } else if (source && manual === current) {
        // The form still carried the quotation number; the invoice needs its own.
        return allocateNextNumber(db, tx, fy, firm, transactions);
    }
    return manual
        ? assignManualNumber(db, tx, fy, manual, transactions)
        : allocateNextNumber(db, tx, fy, firm, transactions);
}

/** Return the recorded document when this transactionId was already used, or reject a clash. */
function findReplay(db: DbStore, payload: CheckoutPayload, transactions: Transaction[]): CheckoutResult | null {
    if (!payload.transactionId) return null;
    const recorded = transactions.find(t => t.id === payload.transactionId);
    if (!recorded) return null;

    const fingerprint = (t: Omit<Transaction, 'id'>) => JSON.stringify([
        t.firmId, t.type, t.total, t.customerName, t.items.map(i => [i.id, i.quantity, i.price]),
    ]);
    if (fingerprint(recorded) !== fingerprint(payload.transaction)) {
        throw new CheckoutError(
            `Transaction "${recorded.id}" was already recorded with different details.`, 409, 'duplicate_transaction',
        );
    }
    return {
        transaction: recorded,
        versions: { transactions: db.getData('transactions')?.version ?? 0 },
        collections: { transactions },
        replayed: true,
    };
}

/**
 * The only path that records or edits a bill: Sale, Return / Credit Note, Quotation,
 * or Quotation-to-Sale conversion. Everything happens inside a single SQLite BEGIN
 * IMMEDIATE transaction, so any validation error, stock shortage or unexpected
 * exception rolls back the whole document, including its invoice number.
 */
export function executeCheckout(
    db: DbStore,
    payload: CheckoutPayload,
    actor: CheckoutActor,
    hooks?: CheckoutTestHooks,
): CheckoutResult {
    try {
        return db.runImmediateTransaction(() => recordDocument(db, payload, actor, hooks));
    } catch (err) {
        if (err instanceof DomainValidationError) {
            const code = err.code ?? 'invalid_payload';
            throw new CheckoutError(err.message, CONFLICT_CODES.has(code) ? 409 : 400, code);
        }
        throw err;
    }
}

/** Records one document. The caller must already hold an immediate transaction. */
export function recordDocument(
    db: DbStore,
    payload: CheckoutPayload,
    actor: CheckoutActor,
    hooks?: CheckoutTestHooks,
): CheckoutResult {
    const input = payload.transaction;
    validateTransactionInput(input);
    if (payload.transactionId !== undefined && !TRANSACTION_ID_PATTERN.test(payload.transactionId)) {
        throw new CheckoutError('Invalid transaction id.', 400, 'invalid_id');
    }

    const state: TransactionState = {
        transactions: db.getData<Transaction[]>('transactions')?.value ?? [],
        inventory: db.getData<InventoryItem[]>('inventory')?.value ?? [],
        inventoryLogs: db.getData<InventoryLog[]>('inventoryLogs')?.value ?? [],
        warrantyLogs: db.getData<WarrantyLog[]>('warrantyLogs')?.value ?? [],
        scrapInventory: db.getData<ScrapItem[]>('scrapInventory')?.value ?? [],
        productTypes: db.getData<ProductType[]>('productTypes')?.value ?? [],
        serviceJobs: db.getData<ServiceJob[]>('serviceJobs')?.value ?? [],
    };
    const { transactions } = state;

    const find = (id: string | undefined, label: string) => {
        if (!id) return undefined;
        const found = transactions.find(t => t.id === id);
        if (!found) throw new CheckoutError(`${label} "${id}" not found.`, 404, 'not_found');
        return found;
    };
    const existing = find(payload.existingTransactionId, 'Transaction');
    const quotation = existing ? undefined : find(payload.convertFromQuotationId, 'Quotation');

    if (!existing) {
        const replay = findReplay(db, payload, transactions);
        if (replay) return replay;
    }
    if (existing?.status === 'Cancelled') {
        throw new CheckoutError('Cancelled invoices are read-only.', 409, 'transaction_cancelled');
    }
    if (quotation && !isQuotationStatus(quotation.status)) {
        throw new CheckoutError('Only quotations can be converted to a sale.', 400, 'invalid_status');
    }
    if (existing?.status === 'Converted') {
        throw new CheckoutError('This quotation was converted to an invoice and can no longer be edited.', 409, 'already_converted');
    }

    // 1. Resolve the document being recorded
    const status: Transaction['status'] = quotation && !isFinalizedSaleStatus(input.status) ? 'Paid' : input.status;
    if (status === 'Converted' || status === 'Cancelled' || (status === 'Expired' && !existing)) {
        throw new CheckoutError(`A transaction cannot be saved as "${status}".`, 400, 'invalid_status');
    }
    const source = existing ?? quotation;
    const isConversion = !!source && isNonSaleStatus(source.status) && !isNonSaleStatus(status);

    const draft: Transaction = {
        ...input,
        id: existing?.id ?? payload.transactionId ?? `TRN${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        type: quotation ? 'Sale' : input.type,
        status,
        date: input.date || existing?.date || new Date().toISOString(),
    };
    if (quotation) delete draft.validUntil;
    if (existing) {
        draft.originalTransactionId ??= existing.originalTransactionId;
        draft.originalInvoiceNumber ??= existing.originalInvoiceNumber;
        draft.quotationNumber ??= existing.quotationNumber;
        for (const field of COMPLIANCE_FIELDS) {
            if (draft[field] === undefined && existing[field] !== undefined) {
                Object.assign(draft, { [field]: existing[field] });
            }
        }
    }
    if (actor.role !== 'admin') {
        // Only admins may generate e-invoices, so staff cannot supply their results.
        for (const field of COMPLIANCE_FIELDS) {
            if (existing?.[field] === undefined) delete draft[field];
            else Object.assign(draft, { [field]: existing[field] });
        }
    }
    if (isConversion && source.invoiceNumber) draft.quotationNumber = source.invoiceNumber;
    if (draft.type === 'Return' && !draft.originalInvoiceNumber) {
        const original = transactions.find(t => t.id === draft.originalTransactionId);
        if (original?.invoiceNumber) draft.originalInvoiceNumber = original.invoiceNumber;
    }

    // 2. Validate against firm settings and history
    const firm = findFirm(db.getData<AppConfig>('config')?.value, draft.firmId);
    if (existing && !isNonSaleStatus(existing.status)) {
        assertIssuedDocumentIdentity(existing, draft);
    } else {
        // Already-issued bills are grandfathered so old data stays editable.
        assertGstCompliant(draft, firm);
    }
    assertReturnWithinSale(draft, transactions, state.inventory);

    // 3. Number it, then apply stock, warranty and scrap effects
    draft.invoiceNumber = assignInvoiceNumber(db, draft, source, firm, transactions);
    const { transaction, mutated } = quotation
        ? applyConvertQuotationToSale(state, quotation.id, draft, draft.id)
        : existing
            ? applyUpdateTransaction(state, existing.id, draft)
            : applyAddTransaction(state, draft, draft.id);

    // 4. Persist, unless this touches a closed period. Marking the source quotation
    // converted moves no money or stock, so a quote from a closed day stays usable.
    const converted = quotation && mutated.transactions?.find(t => t.id === quotation.id);
    const before = converted ? transactions.map(t => t.id === converted.id ? converted : t) : transactions;
    assertPeriodOpen(db, 'transactions', before, mutated.transactions);
    const versions: Record<string, number> = {};
    for (const [key, value] of Object.entries(mutated)) {
        if (value !== undefined) versions[key] = db.setData(key, value).version;
    }

    // A battery sold at one counter must not stay queued for another.
    const soldOut = new Set((mutated.inventory ?? []).filter(i => i.stock <= 0).map(i => i.id));
    const queueChanged = db.removeSoldSaleQueueItems(
        transaction.items.map(i => i.id).filter(id => soldOut.has(id)),
    ) > 0;

    const docSummary = isNonSaleStatus(transaction.status)
        ? 'Quotation'
        : transaction.type === 'Return'
            ? 'Credit Note'
            : transaction.taxRegime === 'Composition'
                ? 'Bill of Supply'
                : 'Tax Invoice';
    const reference = `${docSummary} ${transaction.invoiceNumber || transaction.id} for ${transaction.customerName}`;
    db.appendAuditLog({
        userId: actor.userId,
        username: actor.username,
        role: actor.role,
        action: source ? 'UPDATE' : 'CREATE',
        entityType: 'Transaction',
        entityId: transaction.id,
        details: isConversion
            ? `Converted Quotation ${transaction.quotationNumber || source.id} to ${reference} (Total: ${transaction.total})`
            : `${existing ? 'Updated' : 'Created'} ${reference} (Firm: ${transaction.firmId}, Total: ${transaction.total})`,
    });

    hooks?.beforeCommit?.(transaction);

    return { transaction, versions, collections: mutated, queueChanged };
}
