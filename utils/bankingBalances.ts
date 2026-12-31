import { Transaction, Expense, Purchase, PaymentVoucher } from '../types.ts';
import { computeCashMovements } from './cashLedger.ts';

export function computeBalances(
    transactions: Transaction[],
    expenses: Expense[],
    purchases: Purchase[],
    paymentVouchers: PaymentVoucher[]
) {
    const { cashBalance, bankBalance } = computeCashMovements(
        transactions,
        expenses,
        purchases,
        paymentVouchers
    );
    return { cashBalance, bankBalance };
}
