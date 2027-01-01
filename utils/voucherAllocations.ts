import type { PaymentVoucher, Purchase, Transaction, VoucherAllocation } from '../types.js';
import { roundPaise } from '../indianGST.js';
import { legacyCustomerKey } from './customerMigration.js';
import { isStandbyDepositVoucher } from './standbyPool.js';

const BALANCE_EPSILON = 0.005;

export interface OpenBillSummary {
    billType: 'Sale' | 'Purchase';
    billId: string;
    billNumber: string;
    date: string;
    dueDate?: string;
    totalAmount: number;
    directPaid: number;
    allocatedPaid: number;
    remainingBalance: number;
}

/**
 * Total amount allocated to a specific Sale invoice or Purchase bill across
 * all standalone payment vouchers. Ignores Contra and standby deposit vouchers
 * as well as mismatched voucher directions.
 */
export function getAllocatedAmountForBill(
    billType: 'Sale' | 'Purchase',
    billId: string,
    paymentVouchers: readonly PaymentVoucher[] = [],
    excludeVoucherId?: string,
): number {
    if (!billId || paymentVouchers.length === 0) return 0;
    const expectedVoucherType = billType === 'Sale' ? 'Receipt' : 'Payment';
    let total = 0;

    for (const voucher of paymentVouchers) {
        if (excludeVoucherId && voucher.id === excludeVoucherId) continue;
        if (voucher.type !== expectedVoucherType) continue;
        if (isStandbyDepositVoucher(voucher)) continue;
        if (!Array.isArray(voucher.allocations) || voucher.allocations.length === 0) continue;

        for (const alloc of voucher.allocations) {
            if (
                alloc.type === 'Against Bill' &&
                alloc.billType === billType &&
                alloc.billId === billId &&
                Number.isFinite(alloc.amount) &&
                alloc.amount > 0
            ) {
                total += alloc.amount;
            }
        }
    }

    return roundPaise(total);
}

/** Sum of `Against Bill` allocation amounts on a single voucher. */
export function getVoucherAgainstBillTotal(voucher: Pick<PaymentVoucher, 'allocations'>): number {
    if (!Array.isArray(voucher.allocations) || voucher.allocations.length === 0) return 0;
    const total = voucher.allocations.reduce((sum, alloc) => {
        if (alloc.type !== 'Against Bill' || !Number.isFinite(alloc.amount) || alloc.amount <= 0) return sum;
        return sum + alloc.amount;
    }, 0);
    return roundPaise(total);
}

/**
 * Portion of a voucher not tied to specific bills (i.e. Advance / On Account,
 * or full amount for legacy vouchers without an allocations array).
 */
export function getVoucherUnallocatedAmount(voucher: Pick<PaymentVoucher, 'amount' | 'allocations'>): number {
    const againstBills = getVoucherAgainstBillTotal(voucher);
    return Math.max(0, roundPaise(voucher.amount - againstBills));
}

/**
 * Remaining balance owed on a finalized Sale invoice after subtracting both
 * point-of-sale payments (`tx.payments`) and bill-allocated Receipt vouchers.
 */
export function computeSaleRemainingBalance(
    tx: Pick<Transaction, 'status' | 'type' | 'total' | 'payments'> & { id?: string },
    paymentVouchers: readonly PaymentVoucher[] = [],
    excludeVoucherId?: string,
): number {
    if ((tx.status !== 'Paid' && tx.status !== 'Due') || tx.type === 'Return') return 0;
    const directPaid = (tx.payments ?? []).reduce((sum, p) => sum + p.amount, 0);
    const allocated = tx.id ? getAllocatedAmountForBill('Sale', tx.id, paymentVouchers, excludeVoucherId) : 0;
    return Math.max(0, roundPaise(tx.total - directPaid - allocated));
}

/**
 * Remaining balance owed on a Purchase bill after subtracting both point-of-purchase
 * `paidAmount` and bill-allocated Payment vouchers.
 */
export function computePurchaseRemainingBalance(
    purchase: Pick<Purchase, 'id' | 'totalAmount' | 'paidAmount'>,
    paymentVouchers: readonly PaymentVoucher[] = [],
    excludeVoucherId?: string,
): number {
    const directPaid = Number.isFinite(purchase.paidAmount) ? purchase.paidAmount : 0;
    const allocated = getAllocatedAmountForBill('Purchase', purchase.id, paymentVouchers, excludeVoucherId);
    return Math.max(0, roundPaise(purchase.totalAmount - directPaid - allocated));
}

/**
 * Derives `Transaction.status` ('Paid' | 'Due') for a finalized non-Return sale
 * without mutating `Transaction.payments`.
 */
export function deriveSaleStatus(
    tx: Pick<Transaction, 'id' | 'status' | 'type' | 'total' | 'payments'>,
    paymentVouchers: readonly PaymentVoucher[] = [],
): Transaction['status'] {
    if ((tx.status !== 'Paid' && tx.status !== 'Due') || tx.type === 'Return') {
        return tx.status;
    }
    const remaining = computeSaleRemainingBalance(tx, paymentVouchers);
    return remaining <= BALANCE_EPSILON ? 'Paid' : 'Due';
}

/**
 * Derives `Purchase.paymentStatus` ('Paid' | 'Partial' | 'Due') from
 * point-of-purchase `paidAmount` plus bill-allocated Payment vouchers,
 * without mutating `Purchase.paidAmount`.
 */
export function derivePurchasePaymentStatus(
    purchase: Pick<Purchase, 'id' | 'totalAmount' | 'paidAmount'>,
    paymentVouchers: readonly PaymentVoucher[] = [],
): Purchase['paymentStatus'] {
    const directPaid = Number.isFinite(purchase.paidAmount) ? purchase.paidAmount : 0;
    const allocated = getAllocatedAmountForBill('Purchase', purchase.id, paymentVouchers);
    const totalPaid = roundPaise(directPaid + allocated);
    const totalAmount = roundPaise(purchase.totalAmount);

    if (totalAmount <= BALANCE_EPSILON || totalPaid >= totalAmount - BALANCE_EPSILON) {
        return 'Paid';
    }
    if (totalPaid > BALANCE_EPSILON) {
        return 'Partial';
    }
    return 'Due';
}

export function matchesCustomerTransaction(
    tx: Pick<Transaction, 'customerId' | 'customerName' | 'customerPhone'>,
    partyId: string,
    customerLegacyKey?: string,
): boolean {
    const normalizedPartyId = partyId.trim().toLowerCase();
    if (!normalizedPartyId) return false;
    if (tx.customerId && tx.customerId.trim().toLowerCase() === normalizedPartyId) return true;
    const txLegacyKey = legacyCustomerKey(tx.customerName, tx.customerPhone);
    if (txLegacyKey === normalizedPartyId) return true;
    if (customerLegacyKey && txLegacyKey === customerLegacyKey) return true;
    return false;
}

/**
 * Lists all open bills for a customer (Sale invoices) or supplier (Purchase bills),
 * sorted oldest-first (FIFO) for bill-by-bill settlement.
 */
export function getOpenBillsForParty(params: {
    partyType: 'Customer' | 'Supplier';
    partyId: string;
    customerLegacyKey?: string;
    transactions: readonly Transaction[];
    purchases: readonly Purchase[];
    paymentVouchers: readonly PaymentVoucher[];
    excludeVoucherId?: string;
}): OpenBillSummary[] {
    const {
        partyType,
        partyId,
        customerLegacyKey,
        transactions,
        purchases,
        paymentVouchers,
        excludeVoucherId,
    } = params;
    if (!partyId.trim()) return [];

    const bills: OpenBillSummary[] = [];

    if (partyType === 'Customer') {
        for (const tx of transactions) {
            if ((tx.status !== 'Paid' && tx.status !== 'Due') || tx.type === 'Return') continue;
            if (!matchesCustomerTransaction(tx, partyId, customerLegacyKey)) continue;
            const directPaid = roundPaise((tx.payments ?? []).reduce((sum, p) => sum + p.amount, 0));
            const allocatedPaid = getAllocatedAmountForBill('Sale', tx.id, paymentVouchers, excludeVoucherId);
            const remainingBalance = Math.max(0, roundPaise(tx.total - directPaid - allocatedPaid));
            if (remainingBalance <= BALANCE_EPSILON) continue;

            bills.push({
                billType: 'Sale',
                billId: tx.id,
                billNumber: tx.invoiceNumber || tx.id,
                date: tx.date,
                dueDate: tx.paymentDueDate,
                totalAmount: roundPaise(tx.total),
                directPaid,
                allocatedPaid,
                remainingBalance,
            });
        }
    } else {
        for (const p of purchases) {
            if (p.supplierId !== partyId) continue;
            const directPaid = roundPaise(Number.isFinite(p.paidAmount) ? p.paidAmount : 0);
            const allocatedPaid = getAllocatedAmountForBill('Purchase', p.id, paymentVouchers, excludeVoucherId);
            const remainingBalance = Math.max(0, roundPaise(p.totalAmount - directPaid - allocatedPaid));
            if (remainingBalance <= BALANCE_EPSILON) continue;

            bills.push({
                billType: 'Purchase',
                billId: p.id,
                billNumber: p.supplierInvoiceNumber || p.id,
                date: p.date,
                dueDate: p.paymentDueDate,
                totalAmount: roundPaise(p.totalAmount),
                directPaid,
                allocatedPaid,
                remainingBalance,
            });
        }
    }

    return bills.sort((a, b) => {
        const aTime = Date.parse(a.date) || 0;
        const bTime = Date.parse(b.date) || 0;
        if (aTime !== bTime) return aTime - bTime;
        return a.billNumber.localeCompare(b.billNumber);
    });
}

/**
 * Allocates `amount` across open bills in FIFO order (oldest first) and
 * classifies any remaining unallocated amount as `Advance` or `On Account`.
 */
export function autoAllocateFifo(
    amount: number,
    openBills: readonly OpenBillSummary[],
    remainderType: 'Advance' | 'On Account' = 'On Account',
): VoucherAllocation[] {
    let remaining = roundPaise(Math.max(0, amount));
    if (remaining <= BALANCE_EPSILON) return [];

    const sorted = [...openBills].sort((a, b) => {
        const aTime = Date.parse(a.date) || 0;
        const bTime = Date.parse(b.date) || 0;
        if (aTime !== bTime) return aTime - bTime;
        return a.billNumber.localeCompare(b.billNumber);
    });

    const allocations: VoucherAllocation[] = [];
    for (const bill of sorted) {
        if (remaining <= BALANCE_EPSILON) break;
        const available = roundPaise(Math.max(0, bill.remainingBalance));
        if (available <= BALANCE_EPSILON) continue;
        const applied = roundPaise(Math.min(remaining, available));
        if (applied > BALANCE_EPSILON) {
            allocations.push({
                type: 'Against Bill',
                billType: bill.billType,
                billId: bill.billId,
                billNumber: bill.billNumber,
                amount: applied,
            });
            remaining = roundPaise(remaining - applied);
        }
    }

    if (remaining > BALANCE_EPSILON) {
        allocations.push({
            type: remainderType,
            amount: remaining,
        });
    }

    return allocations;
}

/** Human-readable allocation summary for Banking table, receipts, and WhatsApp. */
export function formatVoucherAllocationSummary(
    voucher: Pick<PaymentVoucher, 'allocations'>,
    currencySymbol = '₹',
): string {
    if (!Array.isArray(voucher.allocations) || voucher.allocations.length === 0) {
        return 'On Account';
    }
    return voucher.allocations
        .map(alloc => {
            const amt = `${currencySymbol}${roundPaise(alloc.amount).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            if (alloc.type === 'Against Bill') {
                return `Bill #${alloc.billNumber || alloc.billId || 'Ref'} (${amt})`;
            }
            return `${alloc.type} (${amt})`;
        })
        .join(', ');
}
