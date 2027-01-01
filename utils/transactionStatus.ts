import type { PaymentVoucher, Transaction } from '../types.js';
import { getAllocatedAmountForBill } from './voucherAllocations.js';

export type TransactionStatus = Transaction['status'];
export type EffectiveQuotationStatus = 'Open' | 'Converted' | 'Expired';

const QUOTATION_STATUSES: ReadonlySet<TransactionStatus> = new Set([
    'Quotation',
    'Converted',
    'Expired',
]);

/** True for quotation-lifecycle documents only; use it for wording and routing, not totals. */
export function isQuotationStatus(status: TransactionStatus): boolean {
    return QUOTATION_STATUSES.has(status);
}

export function isQuotationTransaction(t: Pick<Transaction, 'status'>): boolean {
    return isQuotationStatus(t.status);
}

/**
 * Returns true for quotations (open, converted, expired) and cancelled bills.
 * These records must never affect stock quantities, GST returns, revenue charts,
 * drawer balances, or customer spend/dues.
 */
export function isNonSaleStatus(status: TransactionStatus): boolean {
    return status === 'Cancelled' || isQuotationStatus(status);
}

export function isNonSaleTransaction(t: Pick<Transaction, 'status'>): boolean {
    return isNonSaleStatus(t.status);
}

/**
 * True for records that never count toward any total: revenue, GST, dues, cash,
 * stock movement or accounting exports. Every report and export filters through
 * this, so a new non-counting status only has to be added to `isNonSaleStatus`.
 */
export function isExcludedFromTotals(t: Pick<Transaction, 'status'>): boolean {
    return isNonSaleStatus(t.status);
}

/** Returns true only for finalized billable transactions (Paid or Due). */
export function isFinalizedSaleStatus(status: TransactionStatus): boolean {
    return status === 'Paid' || status === 'Due';
}

export function isFinalizedSaleTransaction(t: Pick<Transaction, 'status'>): boolean {
    return isFinalizedSaleStatus(t.status);
}

/**
 * Amount the customer still owes on a bill. Zero for quotations, credit notes
 * and any other non-billable status, so reminders and UPI links never ask for it.
 */
export function computeTransactionBalanceDue(
    t: Pick<Transaction, 'status' | 'type' | 'total' | 'payments'> & { id?: string },
    paymentVouchers?: readonly PaymentVoucher[],
): number {
    if (!isFinalizedSaleTransaction(t) || t.type === 'Return') return 0;
    const paid = t.payments.reduce((sum, p) => sum + p.amount, 0);
    const allocated = t.id && paymentVouchers?.length
        ? getAllocatedAmountForBill('Sale', t.id, paymentVouchers)
        : 0;
    return Math.max(0, Math.round((t.total - paid - allocated) * 100) / 100);
}

/** Formats a Date as local YYYY-MM-DD for timezone-safe date-only comparison. */
export function toLocalDateKey(date: Date = new Date()): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Returns a default quotation validity date string (YYYY-MM-DD), N days from `baseDate`. */
export function defaultValidUntilDate(baseDate?: string, days = 7): string {
    const base = baseDate ? new Date(`${baseDate.slice(0, 10)}T00:00:00`) : new Date();
    if (Number.isNaN(base.getTime())) {
        const fallback = new Date();
        fallback.setDate(fallback.getDate() + days);
        return toLocalDateKey(fallback);
    }
    base.setDate(base.getDate() + days);
    return toLocalDateKey(base);
}

/**
 * Extracts a YYYY-MM-DD date key from a `validUntil` string (either `YYYY-MM-DD`
 * or an ISO timestamp). Returns null if empty or unparseable.
 */
function extractValidUntilDateKey(validUntil?: string): string | null {
    if (!validUntil) return null;
    const trimmed = validUntil.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return toLocalDateKey(parsed);
}

/**
 * Returns true when a quotation is explicitly marked 'Expired' OR its `validUntil`
 * date is strictly before today.
 */
export function isQuotationExpired(
    t: Pick<Transaction, 'status' | 'validUntil'>,
    now: Date = new Date(),
): boolean {
    if (t.status === 'Expired') return true;
    if (t.status !== 'Quotation') return false;
    const validKey = extractValidUntilDateKey(t.validUntil);
    if (!validKey) return false;
    return toLocalDateKey(now) > validKey;
}

/**
 * Maps any quotation-lifecycle transaction to its display/filter bucket:
 * 'Open' | 'Converted' | 'Expired'. Returns null for finalized sales/returns.
 */
export function getEffectiveQuotationStatus(
    t: Pick<Transaction, 'status' | 'validUntil'>,
    now: Date = new Date(),
): EffectiveQuotationStatus | null {
    if (t.status === 'Converted') return 'Converted';
    if (t.status === 'Expired') return 'Expired';
    if (t.status === 'Quotation') {
        return isQuotationExpired(t, now) ? 'Expired' : 'Open';
    }
    return null;
}

/** Returns the effective Transaction['status'], promoting past-due 'Quotation' to 'Expired'. */
export function getEffectiveTransactionStatus(
    t: Pick<Transaction, 'status' | 'validUntil'>,
    now: Date = new Date(),
): TransactionStatus {
    if (t.status === 'Quotation' && isQuotationExpired(t, now)) {
        return 'Expired';
    }
    return t.status;
}
