import { Transaction, Expense, Purchase, PaymentVoucher } from '../types.ts';
import { roundPaise } from '../indianGST.ts';
import { isNonSaleTransaction } from './transactionStatus.ts';

export type CashMovements = {
    cashIn: number;
    upiIn: number;
    cardIn: number;
    bankIn: number;
    cashExpenses: number;
    nonCashExpenses: number;
    totalExpenses: number;
    cashPurchases: number;
    nonCashPurchases: number;
    /** Cash moved into the bank via Contra deposits (reduces drawer). */
    cashDepositedToBank: number;
    /** Net drawer cash delta (cashIn - cashExpenses - cashPurchases). */
    cashBalance: number;
    /** Net bank delta (upiIn + cardIn + bankIn - nonCashExpenses - nonCashPurchases). */
    bankBalance: number;
};

/**
 * Shared cash-movement reducer used by both Banking Balances and Day Book /
 * Daily Close so cash drawer and bank deltas follow one canonical set of rules:
 * - Quotations and Cancelled transactions are excluded entirely.
 * - Return (credit note) payments are negated (money leaves drawer / bank).
 * - Receipt vouchers add, Payment vouchers subtract.
 * - Contra vouchers transfer between drawer and bank (method Cash = drawer → bank;
 *   any other method = bank → drawer).
 * - Expenses default to Cash when method is omitted.
 * - Purchases with paidAmount > 0 deduct from drawer cash when paymentMethod is
 *   Cash and from bank outflows otherwise (defaulting to Bank Transfer).
 */
export function computeCashMovements(
    transactions: Transaction[],
    expenses: Expense[],
    purchases: Purchase[] = [],
    paymentVouchers: PaymentVoucher[] = []
): CashMovements {
    let cashIn = 0;
    let upiIn = 0;
    let cardIn = 0;
    let bankIn = 0;
    let cashDepositedToBank = 0;
    let cashExpenses = 0;
    let nonCashExpenses = 0;
    let totalExpenses = 0;
    let cashPurchases = 0;
    let nonCashPurchases = 0;

    transactions.forEach(t => {
        if (isNonSaleTransaction(t) || t.status === 'Cancelled') return;
        // Return (credit note) payments are refunds: money leaves the drawer /
        // bank. Payment amounts are stored positive for returns, so flip the
        // direction instead of adding the payout as income.
        const direction = t.type === 'Return' ? -1 : 1;
        t.payments.forEach(p => {
            const delta = direction * p.amount;
            if (p.method === 'Cash') cashIn += delta;
            else if (p.method === 'UPI') upiIn += delta;
            else if (p.method === 'Card') cardIn += delta;
            else bankIn += delta;
        });
    });

    paymentVouchers.forEach(v => {
        if (v.type === 'Contra') {
            // Contra = transfer between own accounts. Method Cash means the
            // drawer was deposited into the bank; any other method means a
            // withdrawal from the bank into the drawer.
            if (v.method === 'Cash') {
                cashIn -= v.amount;
                bankIn += v.amount;
                cashDepositedToBank += v.amount;
            } else {
                cashIn += v.amount;
                bankIn -= v.amount;
            }
            return;
        }

        const delta = v.type === 'Receipt' ? v.amount : -v.amount;
        if (v.method === 'Cash') cashIn += delta;
        else if (v.method === 'UPI') upiIn += delta;
        else if (v.method === 'Card') cardIn += delta;
        else bankIn += delta;
    });

    expenses.forEach(e => {
        totalExpenses += e.amount;
        const method = e.method ?? 'Cash';
        if (method === 'Cash') cashExpenses += e.amount;
        else nonCashExpenses += e.amount;
    });

    purchases.forEach(p => {
        if (p.paidAmount > 0) {
            const method = p.paymentMethod ?? 'Bank Transfer';
            if (method === 'Cash') cashPurchases += p.paidAmount;
            else nonCashPurchases += p.paidAmount;
        }
    });

    const cashBalance = cashIn - cashExpenses - cashPurchases;
    const bankBalance = upiIn + cardIn + bankIn - nonCashExpenses - nonCashPurchases;

    return {
        cashIn: roundPaise(cashIn),
        upiIn: roundPaise(upiIn),
        cardIn: roundPaise(cardIn),
        bankIn: roundPaise(bankIn),
        cashExpenses: roundPaise(cashExpenses),
        nonCashExpenses: roundPaise(nonCashExpenses),
        totalExpenses: roundPaise(totalExpenses),
        cashPurchases: roundPaise(cashPurchases),
        nonCashPurchases: roundPaise(nonCashPurchases),
        cashDepositedToBank: roundPaise(cashDepositedToBank),
        cashBalance: roundPaise(cashBalance),
        bankBalance: roundPaise(bankBalance),
    };
}
