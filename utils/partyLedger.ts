import type { PaymentVoucher, Purchase, Supplier, Transaction } from '../types.js';
import { roundPaise } from '../indianGST.js';
import { isExcludedFromTotals, toLocalDateKey } from './transactionStatus.js';
import { isStandbyDepositVoucher } from './standbyPool.js';
import { normalizeCustomerPhone } from './customerMigration.js';
import { escapeCsvCell } from './exportEscaping.js';

export type PartyType = 'Customer' | 'Supplier';

export interface PartyLedgerEntry {
    date: string;
    description: string;
    voucherType: string;
    ref?: string;
    debit: number;
    credit: number;
    balance: number;
}

export interface PartyStatementResult {
    partyType: PartyType;
    partyId: string;
    partyName: string;
    partyPhone?: string;
    partyGstin?: string;
    partyAddress?: string;
    firmName?: string;
    currencySymbol: string;
    from: string | null;
    to: string | null;
    openingBalance: number;
    totalDebit: number;
    totalCredit: number;
    closingBalance: number;
    entries: PartyLedgerEntry[];
}

export interface SupplierFinancialSummary {
    totalPurchased: number;
    totalPaid: number;
    totalPayable: number;
    purchaseCount: number;
    voucherCount: number;
}

/**
 * Canonical customer key matching CustomersPage and PaymentVoucher.partyId:
 * "<lowercase trimmed name>|<trimmed phone>".
 */
export function normalizeCustomerKey(name: string, phone?: string): string {
    return `${name.toLowerCase().trim()}|${normalizeCustomerPhone(phone)}`;
}

/**
 * Parses a date string into a local Date without UTC-shift bugs for YYYY-MM-DD
 * strings. Returns null if unparseable.
 */
export function parseDateValue(value: string): Date | null {
    const trimmed = value.trim();
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (ymd) {
        const y = Number(ymd[1]);
        const m = Number(ymd[2]) - 1;
        const d = Number(ymd[3]);
        const dt = new Date(y, m, d, 0, 0, 0, 0);
        return Number.isNaN(dt.getTime()) ? null : dt;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseBoundaryStart(from?: string | null): Date | null {
    if (!from || !from.trim()) return null;
    const d = parseDateValue(from);
    if (!d) return null;
    d.setHours(0, 0, 0, 0);
    return d;
}

function parseBoundaryEnd(to?: string | null): Date | null {
    if (!to || !to.trim()) return null;
    const d = parseDateValue(to);
    if (!d) return null;
    d.setHours(23, 59, 59, 999);
    return d;
}

/**
 * Returns Indian Financial Year date range (April 1 – March 31) as YYYY-MM-DD.
 * offsetYears = 0 -> current FY, -1 -> previous FY.
 */
export function getFinancialYearRange(offsetYears = 0, referenceDate = new Date()): { from: string; to: string } {
    const year = referenceDate.getFullYear();
    const month = referenceDate.getMonth(); // 0 = Jan, 3 = Apr
    const fyStartYear = (month >= 3 ? year : year - 1) + offsetYears;
    return {
        from: `${fyStartYear}-04-01`,
        to: `${fyStartYear + 1}-03-31`,
    };
}

/** The balance carried over from earlier books opens the ledger, whatever is dated before it. */
function openingBalanceRow(
    party: { openingBalance?: number; openingBalanceDate?: string },
    rows: RawLedgerRow[],
    increasesOn: 'debit' | 'credit'
): RawLedgerRow[] {
    const amount = party.openingBalance ?? 0;
    if (!Number.isFinite(amount) || amount === 0) return [];
    const earliest = rows.length > 0 ? rows.reduce((a, b) => (b.sortTime < a.sortTime ? b : a)) : null;
    const own = party.openingBalanceDate ? parseDateValue(party.openingBalanceDate) : null;
    const useEarliest = earliest !== null && (!own || earliest.sortTime < own.getTime());
    const up = Math.max(amount, 0);
    const down = Math.max(-amount, 0);
    return [{
        date: own ? party.openingBalanceDate! : earliest?.date ?? new Date().toISOString(),
        sortTime: useEarliest ? earliest.sortTime : own?.getTime() ?? 0,
        sortOrder: -1,
        description: 'Opening Balance',
        voucherType: 'Opening Balance',
        ref: 'OPENING',
        debit: increasesOn === 'debit' ? up : down,
        credit: increasesOn === 'debit' ? down : up,
    }];
}

interface RawLedgerRow {
    date: string;
    sortTime: number;
    sortOrder: number; // 0 = invoice/bill, 1 = payment/receipt
    description: string;
    voucherType: string;
    ref?: string;
    debit: number;
    credit: number;
}

function finalizeStatement(
    rawEntries: RawLedgerRow[],
    meta: {
        partyType: PartyType;
        partyId: string;
        partyName: string;
        partyPhone?: string;
        partyGstin?: string;
        partyAddress?: string;
        firmName?: string;
        currencySymbol: string;
        from?: string | null;
        to?: string | null;
    },
    balanceMode: 'receivable' | 'payable'
): PartyStatementResult {
    const sorted = [...rawEntries].sort((a, b) => {
        if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime;
        return a.sortOrder - b.sortOrder;
    });

    const startBound = parseBoundaryStart(meta.from);
    const endBound = parseBoundaryEnd(meta.to);

    const deltaOf = (row: { debit: number; credit: number }) =>
        balanceMode === 'receivable' ? row.debit - row.credit : row.credit - row.debit;

    let openingBalance = 0;
    let totalDebit = 0;
    let totalCredit = 0;
    const periodRows: RawLedgerRow[] = [];

    for (const row of sorted) {
        if (startBound && row.sortTime < startBound.getTime()) {
            openingBalance += deltaOf(row);
            continue;
        }
        if (endBound && row.sortTime > endBound.getTime()) {
            continue;
        }
        periodRows.push(row);
        totalDebit += row.debit;
        totalCredit += row.credit;
    }

    openingBalance = roundPaise(openingBalance);
    totalDebit = roundPaise(totalDebit);
    totalCredit = roundPaise(totalCredit);

    let running = openingBalance;
    const entries: PartyLedgerEntry[] = periodRows.map(row => {
        running = roundPaise(running + deltaOf(row));
        return {
            date: row.date,
            description: row.description,
            voucherType: row.voucherType,
            ref: row.ref,
            debit: roundPaise(row.debit),
            credit: roundPaise(row.credit),
            balance: running,
        };
    });

    const closingBalance = entries.length > 0 ? entries[entries.length - 1].balance : openingBalance;

    return {
        partyType: meta.partyType,
        partyId: meta.partyId,
        partyName: meta.partyName,
        partyPhone: meta.partyPhone,
        partyGstin: meta.partyGstin,
        partyAddress: meta.partyAddress,
        firmName: meta.firmName,
        currencySymbol: meta.currencySymbol,
        from: meta.from?.trim() || null,
        to: meta.to?.trim() || null,
        openingBalance,
        totalDebit,
        totalCredit,
        closingBalance,
        entries,
    };
}

export interface ComputeCustomerStatementOptions {
    customerId: string;
    customerName?: string;
    customerPhone?: string;
    openingBalance?: number;
    openingBalanceDate?: string;
    transactions: Transaction[];
    paymentVouchers: PaymentVoucher[];
    from?: string | null;
    to?: string | null;
    firmId?: string | null;
    firmName?: string;
    currencySymbol?: string;
}

/**
 * Computes a date-filtered customer statement with opening balance carry-forward.
 * Strictly excludes `Quotation` transactions so draft quotes never pollute
 * customer ledgers or opening/closing balances.
 */
export function computeCustomerStatement(options: ComputeCustomerStatementOptions): PartyStatementResult {
    const normalizedId = options.customerId.toLowerCase().trim();
    const firmFilter = options.firmId && options.firmId !== 'all' ? options.firmId : null;

    let resolvedName = options.customerName || '';
    let resolvedPhone = options.customerPhone || '';
    let resolvedGstin: string | undefined;
    let resolvedAddress: string | undefined;

    if (!resolvedName && normalizedId.includes('|')) {
        const [n, p] = options.customerId.split('|');
        resolvedName = n?.trim() || '';
        resolvedPhone = p?.trim() || '';
    }

    // Bills and vouchers recorded before customers had ids are matched by name and phone.
    const isLegacyId = options.customerId.includes('|');
    const legacyKey = normalizeCustomerKey(resolvedName, resolvedPhone);

    const rawEntries: RawLedgerRow[] = [];

    for (const t of options.transactions) {
        if (firmFilter && t.firmId !== firmFilter) continue;
        // Quotations are non-binding and cancelled bills are void; neither may appear in a ledger.
        if (isExcludedFromTotals(t)) continue;

        const matchesId = Boolean(t.customerId) && t.customerId === options.customerId;
        const matchesKey = (isLegacyId || !t.customerId)
            && normalizeCustomerKey(t.customerName || '', t.customerPhone || '') === legacyKey;
        if (!matchesId && !matchesKey) continue;

        if (!resolvedName && t.customerName) resolvedName = t.customerName;
        if (!resolvedPhone && t.customerPhone) resolvedPhone = t.customerPhone;
        if (!resolvedGstin && t.customerGst) resolvedGstin = t.customerGst;
        if (!resolvedAddress && t.billingAddress) resolvedAddress = t.billingAddress;

        const dt = parseDateValue(t.date);
        const sortTime = dt ? dt.getTime() : 0;
        const refLabel = t.invoiceNumber || t.id;

        if (t.type === 'Return') {
            rawEntries.push({
                date: t.date,
                sortTime,
                sortOrder: 0,
                description: `Return / Credit Note #${refLabel}`,
                voucherType: 'Credit Note',
                ref: t.id,
                debit: 0,
                credit: t.total,
            });
            for (const p of t.payments ?? []) {
                if (p.amount > 0) {
                    rawEntries.push({
                        date: t.date,
                        sortTime,
                        sortOrder: 1,
                        description: `Refund (${p.method}${p.referenceNumber ? ` [Ref: ${p.referenceNumber}]` : ''}) for #${refLabel}`,
                        voucherType: 'Payment',
                        ref: t.id,
                        debit: p.amount,
                        credit: 0,
                    });
                }
            }
        } else {
            rawEntries.push({
                date: t.date,
                sortTime,
                sortOrder: 0,
                description: `Invoice #${refLabel}`,
                voucherType: 'Sales',
                ref: t.id,
                debit: t.total,
                credit: 0,
            });
            for (const p of t.payments ?? []) {
                if (p.amount > 0) {
                    rawEntries.push({
                        date: t.date,
                        sortTime,
                        sortOrder: 1,
                        description: `Payment (${p.method}${p.referenceNumber ? ` [Ref: ${p.referenceNumber}]` : ''}) for #${refLabel}`,
                        voucherType: 'Receipt',
                        ref: t.id,
                        debit: 0,
                        credit: p.amount,
                    });
                }
            }
        }
    }

    for (const v of options.paymentVouchers) {
        if (firmFilter && v.firmId !== firmFilter) continue;
        // Refundable standby deposits are held money, not payment of a bill, so they stay out of dues.
        if (v.partyType !== 'Customer' || isStandbyDepositVoucher(v)) continue;
        const vKey = (v.partyId || '').toLowerCase().trim();
        if (vKey !== normalizedId && vKey !== legacyKey) continue;

        if (!resolvedName && v.partyName) resolvedName = v.partyName;
        const dt = parseDateValue(v.date);
        const sortTime = dt ? dt.getTime() : 0;
        const refSuffix = [v.referenceNumber ? `Ref: ${v.referenceNumber}` : '', v.notes || '']
            .filter(Boolean)
            .join(' - ');

        if (v.type === 'Receipt') {
            rawEntries.push({
                date: v.date,
                sortTime,
                sortOrder: 1,
                description: `Payment Received (${v.method})${refSuffix ? ` - ${refSuffix}` : ''}`,
                voucherType: 'Receipt',
                ref: v.id,
                debit: 0,
                credit: v.amount,
            });
        } else if (v.type === 'Payment') {
            rawEntries.push({
                date: v.date,
                sortTime,
                sortOrder: 1,
                description: `Refund Paid (${v.method})${refSuffix ? ` - ${refSuffix}` : ''}`,
                voucherType: 'Payment',
                ref: v.id,
                debit: v.amount,
                credit: 0,
            });
        }
    }

    // Opening balances belong to the party, not to one firm.
    if (!firmFilter) rawEntries.push(...openingBalanceRow(options, rawEntries, 'debit'));

    return finalizeStatement(
        rawEntries,
        {
            partyType: 'Customer',
            partyId: options.customerId,
            partyName: resolvedName || options.customerId,
            partyPhone: resolvedPhone || undefined,
            partyGstin: resolvedGstin,
            partyAddress: resolvedAddress,
            firmName: options.firmName,
            currencySymbol: options.currencySymbol || '₹',
            from: options.from,
            to: options.to,
        },
        'receivable'
    );
}

export interface ComputeSupplierStatementOptions {
    supplier: Supplier;
    purchases: Purchase[];
    paymentVouchers: PaymentVoucher[];
    from?: string | null;
    to?: string | null;
    firmId?: string | null;
    firmName?: string;
    currencySymbol?: string;
}

/**
 * Computes a date-filtered supplier statement (payable convention: Credit =
 * purchase bill increasing payable; Debit = payment reducing payable) with
 * opening balance carry-forward.
 */
export function computeSupplierStatement(options: ComputeSupplierStatementOptions): PartyStatementResult {
    const { supplier, purchases, paymentVouchers } = options;
    const firmFilter = options.firmId && options.firmId !== 'all' ? options.firmId : null;
    const rawEntries: RawLedgerRow[] = [];

    for (const p of purchases) {
        if (p.supplierId !== supplier.id) continue;
        if (firmFilter && p.firmId !== firmFilter) continue;

        const dt = parseDateValue(p.date);
        const sortTime = dt ? dt.getTime() : 0;
        const refLabel = p.supplierInvoiceNumber || p.id;

        rawEntries.push({
            date: p.date,
            sortTime,
            sortOrder: 0,
            description: `Purchase Bill #${refLabel}${p.status === 'Ordered' ? ' (Ordered)' : ''}`,
            voucherType: 'Purchase',
            ref: p.id,
            debit: 0,
            credit: p.totalAmount,
        });

        if (p.paidAmount > 0) {
            rawEntries.push({
                date: p.date,
                sortTime,
                sortOrder: 1,
                description: `Payment (${p.paymentMethod || 'Cash'}) for Bill #${refLabel}`,
                voucherType: 'Payment',
                ref: p.id,
                debit: p.paidAmount,
                credit: 0,
            });
        }
    }

    for (const v of paymentVouchers) {
        if (firmFilter && v.firmId !== firmFilter) continue;
        if (v.partyType !== 'Supplier' || v.partyId !== supplier.id) continue;

        const dt = parseDateValue(v.date);
        const sortTime = dt ? dt.getTime() : 0;
        const refSuffix = [v.referenceNumber ? `Ref: ${v.referenceNumber}` : '', v.notes || '']
            .filter(Boolean)
            .join(' - ');

        if (v.type === 'Payment') {
            rawEntries.push({
                date: v.date,
                sortTime,
                sortOrder: 1,
                description: `Payment Voucher (${v.method})${refSuffix ? ` - ${refSuffix}` : ''}`,
                voucherType: 'Payment',
                ref: v.id,
                debit: v.amount,
                credit: 0,
            });
        } else if (v.type === 'Receipt') {
            rawEntries.push({
                date: v.date,
                sortTime,
                sortOrder: 1,
                description: `Receipt / Refund from Supplier (${v.method})${refSuffix ? ` - ${refSuffix}` : ''}`,
                voucherType: 'Receipt',
                ref: v.id,
                debit: 0,
                credit: v.amount,
            });
        }
    }

    if (!firmFilter) rawEntries.push(...openingBalanceRow(supplier, rawEntries, 'credit'));

    return finalizeStatement(
        rawEntries,
        {
            partyType: 'Supplier',
            partyId: supplier.id,
            partyName: supplier.name,
            partyPhone: supplier.phone,
            partyGstin: supplier.gstin,
            partyAddress: supplier.address,
            firmName: options.firmName,
            currencySymbol: options.currencySymbol || '₹',
            from: options.from,
            to: options.to,
        },
        'payable'
    );
}

/**
 * Shared supplier KPI summary matching computeSupplierStatement's closing balance.
 */
export function computeSupplierSummary(
    supplierId: string,
    purchases: Purchase[],
    paymentVouchers: PaymentVoucher[],
    firmId?: string | null,
    openingBalance = 0
): SupplierFinancialSummary {
    const firmFilter = firmId && firmId !== 'all' ? firmId : null;
    const supplierPurchases = purchases.filter(
        p => p.supplierId === supplierId && (!firmFilter || p.firmId === firmFilter)
    );
    const supplierVouchers = paymentVouchers.filter(
        v => v.partyType === 'Supplier' && v.partyId === supplierId && (!firmFilter || v.firmId === firmFilter)
    );

    let totalPurchased = 0;
    let totalPaid = 0;

    for (const p of supplierPurchases) {
        totalPurchased += p.totalAmount;
        totalPaid += p.paidAmount;
    }

    for (const v of supplierVouchers) {
        if (v.type === 'Payment') {
            totalPaid += v.amount;
        } else if (v.type === 'Receipt') {
            totalPaid -= v.amount;
        }
    }

    return {
        totalPurchased: roundPaise(totalPurchased),
        totalPaid: roundPaise(totalPaid),
        totalPayable: roundPaise(totalPurchased - totalPaid),
        purchaseCount: supplierPurchases.length,
        voucherCount: supplierVouchers.length,
    };
}

/**
 * Formats a PartyStatementResult as an RFC-4180 CSV with Opening Balance
 * carry-forward and Closing Balance summary rows.
 */
export function formatStatementCsv(statement: PartyStatementResult): string {
    const lines: string[] = [];
    lines.push(['Date', 'Voucher Type', 'Reference', 'Description', 'Debit', 'Credit', 'Balance'].join(','));

    lines.push(
        [
            statement.from || '',
            'Opening',
            '',
            'Opening Balance b/f',
            '',
            '',
            statement.openingBalance.toFixed(2),
        ]
            .map(escapeCsvCell)
            .join(',')
    );

    for (const entry of statement.entries) {
        const dt = parseDateValue(entry.date);
        const dateStr = dt ? toLocalDateKey(dt) : entry.date;
        lines.push(
            [
                dateStr,
                entry.voucherType,
                entry.ref || '',
                entry.description,
                entry.debit > 0 ? entry.debit.toFixed(2) : '',
                entry.credit > 0 ? entry.credit.toFixed(2) : '',
                entry.balance.toFixed(2),
            ]
                .map(escapeCsvCell)
                .join(',')
        );
    }

    lines.push(
        [
            statement.to || '',
            'Closing',
            '',
            'Closing Balance c/f',
            statement.totalDebit.toFixed(2),
            statement.totalCredit.toFixed(2),
            statement.closingBalance.toFixed(2),
        ]
            .map(escapeCsvCell)
            .join(',')
    );

    return lines.join('\n');
}
