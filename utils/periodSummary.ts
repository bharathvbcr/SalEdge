import { Transaction, Expense, Purchase, PaymentVoucher } from '../types.ts';
import { PeriodSummarySnapshot, MonthlyBreakdownRow } from '../types.ts';
import { computeCashMovements } from './cashLedger.ts';
import { computeProfitLoss } from './reports.ts';
import { isNonSaleTransaction } from './transactionStatus.ts';

export type DayBookTotals = {
    cashIn: number;
    upiIn: number;
    cardIn: number;
    bankIn: number;
    cashExpenses: number;
    totalExpenses: number;
    expectedCash: number;
    /** Cash moved into the bank via Contra deposits (reduces drawer). */
    cashDepositedToBank: number;
};

/**
 * Expected drawer contents for a day.
 *
 * Includes standalone Receipt/Payment vouchers and cash-paid supplier purchases —
 * udhaar collections and cash supplier payments are real drawer movements that
 * previously caused false shortages. Contra vouchers move money between the
 * drawer and the bank: method Cash = deposit (cash→bank), any other method =
 * withdrawal (bank→cash).
 */
export function computeDayBook(
    transactions: Transaction[],
    expenses: Expense[],
    dateKey: string,
    firmId?: string,
    paymentVouchers: PaymentVoucher[] = [],
    purchases: Purchase[] = []
): DayBookTotals {
    const inDay = (date: string) => date.startsWith(dateKey);
    const inDayInFirm = (date: string, ownerFirmId: string) => {
        return inDay(date) && (!firmId || firmId === 'all' || ownerFirmId === firmId);
    };

    const dayTxns = transactions.filter(t => !isNonSaleTransaction(t) && t.status !== 'Cancelled' && inDayInFirm(t.date, t.firmId));
    const dayExps = expenses.filter(e => inDay(e.date));
    const dayPurchases = purchases.filter(p => inDayInFirm(p.date, p.firmId));
    // Contra entries move money between the drawer and the bank, so they are
    // shop-wide rather than per-firm.
    const dayVouchers = paymentVouchers.filter(v =>
        v.type === 'Contra' ? inDay(v.date) : inDayInFirm(v.date, v.firmId)
    );

    const movements = computeCashMovements(dayTxns, dayExps, dayPurchases, dayVouchers);

    return {
        cashIn: movements.cashIn,
        upiIn: movements.upiIn,
        cardIn: movements.cardIn,
        bankIn: movements.bankIn,
        cashExpenses: movements.cashExpenses,
        totalExpenses: movements.totalExpenses,
        expectedCash: movements.cashBalance,
        cashDepositedToBank: movements.cashDepositedToBank,
    };
}

export function computePeriodSummary(
    transactions: Transaction[],
    expenses: Expense[]
): PeriodSummarySnapshot {
    const pl = computeProfitLoss(transactions, expenses);
    const movements = computeCashMovements(transactions, expenses);
    const transactionCount = transactions.filter(
        t => !isNonSaleTransaction(t) && t.status !== 'Cancelled' && t.type !== 'Return'
    ).length;

    return {
        revenue: pl.netRevenue,
        expenses: pl.expenses,
        grossProfit: pl.grossProfit,
        netProfit: pl.netProfit,
        transactionCount,
        cashIn: movements.cashIn,
        upiIn: movements.upiIn,
        cardIn: movements.cardIn,
        cashExpenses: movements.cashExpenses,
    };
}

export function computeMonthlyBreakdownForYear(
    transactions: Transaction[],
    expenses: Expense[],
    year: number
): MonthlyBreakdownRow[] {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const rows: MonthlyBreakdownRow[] = [];

    for (let month = 0; month < 12; month++) {
        const start = new Date(year, month, 1);
        const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
        const monthTxns = transactions.filter(t => {
            const d = new Date(t.date);
            return d >= start && d <= end;
        });
        const monthExps = expenses.filter(e => {
            const d = new Date(e.date);
            return d >= start && d <= end;
        });
        const summary = computePeriodSummary(monthTxns, monthExps);
        rows.push({
            month: month + 1,
            label: monthNames[month],
            revenue: summary.revenue,
            expenses: summary.expenses,
            profit: summary.netProfit,
            transactionCount: summary.transactionCount,
        });
    }

    return rows;
}
