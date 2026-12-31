import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeCashMovements } from '../utils/cashLedger.ts';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { computeProfitLoss } from '../utils/reports.ts';
import { toDateKey } from '../utils/reportPeriods.ts';
import type { Expense, PaymentVoucher, Purchase, Transaction } from '../types.ts';

function makeTxn(partial: Partial<Transaction>): Transaction {
    return {
        id: 'T1',
        firmId: 'F1',
        type: 'Sale',
        date: '2026-08-22T10:00:00.000Z',
        customerName: 'Test Customer',
        customerPhone: '9999999999',
        items: [],
        subtotal: 0,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 0,
        total: 0,
        payments: [],
        status: 'Paid',
        ...partial,
    };
}

function makePurchase(partial: Partial<Purchase>): Purchase {
    return {
        id: 'P1',
        firmId: 'F1',
        supplierId: 'S1',
        supplierInvoiceNumber: 'SUP-001',
        date: '2026-08-22T11:00:00.000Z',
        entryDate: '2026-08-22T11:00:00.000Z',
        items: [],
        subtotal: 6000,
        totalTax: 0,
        totalAmount: 6000,
        status: 'Received',
        paymentStatus: 'Paid',
        paidAmount: 6000,
        paymentMethod: 'Cash',
        ...partial,
    };
}

function makeExpense(partial: Partial<Expense>): Expense {
    return {
        id: 'E1',
        date: '2026-08-22T12:00:00.000Z',
        category: 'Utilities',
        description: 'Electricity',
        amount: 0,
        method: 'Cash',
        ...partial,
    };
}

function makeVoucher(partial: Partial<PaymentVoucher>): PaymentVoucher {
    return {
        id: 'V1',
        date: '2026-08-22T13:00:00.000Z',
        type: 'Receipt',
        firmId: 'F1',
        partyName: 'Walk-in',
        amount: 0,
        method: 'Cash',
        ...partial,
    };
}

function hasAtMostTwoDecimals(value: number): boolean {
    return Object.is(Math.round(value * 100) / 100, value);
}

describe('cross-screen cash and P&L reconciliation', () => {
    it('deducts cash-paid supplier purchases identically in computeDayBook and computeBalances', () => {
        const dayKey = '2026-08-22';
        const txns = [
            makeTxn({
                id: 'S1',
                date: `${dayKey}T09:00:00.000Z`,
                total: 15000,
                payments: [{ method: 'Cash', amount: 15000 }],
            }),
        ];
        const purchases = [
            makePurchase({
                id: 'P1',
                date: `${dayKey}T11:00:00.000Z`,
                totalAmount: 6000,
                paidAmount: 6000,
                paymentMethod: 'Cash',
            }),
        ];

        const dayBook = computeDayBook(txns, [], dayKey, 'all', [], purchases);
        const balances = computeBalances(txns, [], purchases, []);

        assert.equal(dayBook.expectedCash, 9000);
        assert.equal(balances.cashBalance, 9000);
        assert.equal(balances.bankBalance, 0);
    });

    it('routes non-cash purchases to bank outflows and ignores unpaid credit purchases', () => {
        const dayKey = '2026-08-22';
        const txns = [
            makeTxn({
                id: 'S1',
                date: `${dayKey}T09:00:00.000Z`,
                total: 20000,
                payments: [
                    { method: 'Cash', amount: 10000 },
                    { method: 'UPI', amount: 10000 },
                ],
            }),
        ];
        const purchases = [
            makePurchase({
                id: 'P-UPI',
                date: `${dayKey}T10:00:00.000Z`,
                paidAmount: 4000,
                paymentMethod: 'UPI',
            }),
            makePurchase({
                id: 'P-DEFAULT',
                date: `${dayKey}T10:30:00.000Z`,
                paidAmount: 1500,
                paymentMethod: undefined,
            }),
            makePurchase({
                id: 'P-CREDIT',
                date: `${dayKey}T11:00:00.000Z`,
                paymentStatus: 'Due',
                paidAmount: 0,
                paymentMethod: 'Cash',
            }),
        ];

        const dayBook = computeDayBook(txns, [], dayKey, 'all', [], purchases);
        const balances = computeBalances(txns, [], purchases, []);

        assert.equal(dayBook.expectedCash, 10000);
        assert.equal(balances.cashBalance, 10000);
        assert.equal(balances.bankBalance, 4500); // 10000 - 4000 - 1500
    });

    it('excludes Quotation transactions with recorded payments from all cash and P&L helpers', () => {
        const dayKey = '2026-08-22';
        const quotation = makeTxn({
            id: 'Q1',
            date: `${dayKey}T10:00:00.000Z`,
            status: 'Quotation',
            total: 2000,
            taxAmount: 305.08,
            items: [{
                id: 'I1',
                name: 'Battery',
                quantity: 1,
                price: 2000,
                purchasePrice: 1200,
                discount: { type: 'fixed', value: 0 },
            }],
            payments: [{ method: 'Cash', amount: 2000 }],
        });

        const dayBook = computeDayBook([quotation], [], dayKey, 'all', [], []);
        const balances = computeBalances([quotation], [], [], []);
        const period = computePeriodSummary([quotation], []);
        const pl = computeProfitLoss([quotation], []);

        assert.equal(dayBook.cashIn, 0);
        assert.equal(dayBook.expectedCash, 0);
        assert.equal(balances.cashBalance, 0);
        assert.equal(balances.bankBalance, 0);
        assert.equal(period.revenue, 0);
        assert.equal(period.grossProfit, 0);
        assert.equal(period.netProfit, 0);
        assert.equal(period.cashIn, 0);
        assert.equal(period.transactionCount, 0);
        assert.equal(pl.revenue, 0);
        assert.equal(pl.netRevenue, 0);
        assert.equal(pl.grossProfit, 0);
        assert.equal(pl.netProfit, 0);
    });

    it('aligns computePeriodSummary and computeProfitLoss on ex-tax 28% GST MRP sales', () => {
        const sale = makeTxn({
            id: 'MRP-1',
            priceIncludesTax: true,
            subtotal: 10000,
            taxAmount: 2800,
            total: 12800,
            items: [{
                id: 'I1',
                name: 'Exide 150Ah',
                quantity: 1,
                price: 12800,
                purchasePrice: 8000,
                gstRate: 28,
                discount: { type: 'fixed', value: 0 },
            }],
            payments: [{ method: 'Cash', amount: 12800 }],
        });

        const period = computePeriodSummary([sale], []);
        const pl = computeProfitLoss([sale], []);

        assert.equal(pl.revenue, 10000);
        assert.equal(pl.netRevenue, 10000);
        assert.equal(pl.grossProfit, 2000);
        assert.equal(pl.netProfit, 2000);

        assert.equal(period.revenue, 10000);
        assert.equal(period.grossProfit, 2000);
        assert.equal(period.netProfit, 2000);
        assert.equal(period.expenses, 0);
    });

    it('matches computePeriodSummary and computeProfitLoss on discounted invoices with loyalty redemption and additional charges', () => {
        // Ex-tax item 10000 - invoice discount 500 - loyalty 200 + installation charge 300 = 9600 ex-tax
        // GST @18% = 1728 => total = 11328; COGS = 7000 => grossProfit = 2600; expense = 600 => netProfit = 2000
        const sale = makeTxn({
            id: 'ADJ-1',
            subtotal: 10000,
            discount: { type: 'fixed', value: 500 },
            redeemedPoints: 200,
            additionalCharges: { description: 'Installation', amount: 300, gstRate: 18 },
            taxAmount: 1728,
            total: 11328,
            items: [{
                id: 'I1',
                name: 'Amaron 150Ah',
                quantity: 1,
                price: 10000,
                purchasePrice: 7000,
                gstRate: 18,
                discount: { type: 'fixed', value: 0 },
            }],
            payments: [{ method: 'UPI', amount: 11328 }],
        });
        const expenses = [makeExpense({ id: 'E1', amount: 600, category: 'Supplies' })];

        const period = computePeriodSummary([sale], expenses);
        const pl = computeProfitLoss([sale], expenses);

        assert.equal(period.revenue, pl.netRevenue);
        assert.equal(period.grossProfit, pl.grossProfit);
        assert.equal(period.expenses, pl.expenses);
        assert.equal(period.netProfit, pl.netProfit);
        assert.equal(period.revenue, 9600);
        assert.equal(period.grossProfit, 2600);
        assert.equal(period.expenses, 600);
        assert.equal(period.netProfit, 2000);
    });

    it('reconciles single-day computeDayBook with computeBalances across sales, returns, quotations, expenses, vouchers, and purchases', () => {
        const dayKey = '2026-08-22';
        const txns = [
            makeTxn({
                id: 'S1',
                date: `${dayKey}T09:00:00.000Z`,
                total: 15000,
                payments: [
                    { method: 'Cash', amount: 10000 },
                    { method: 'UPI', amount: 5000 },
                ],
            }),
            makeTxn({
                id: 'R1',
                type: 'Return',
                date: `${dayKey}T10:00:00.000Z`,
                total: 1500,
                payments: [{ method: 'Cash', amount: 1500 }],
            }),
            makeTxn({
                id: 'Q1',
                status: 'Quotation',
                date: `${dayKey}T10:30:00.000Z`,
                total: 2000,
                payments: [{ method: 'Cash', amount: 2000 }],
            }),
        ];
        const expenses = [
            makeExpense({ id: 'E1', date: `${dayKey}T11:00:00.000Z`, amount: 450, method: 'Cash' }),
            makeExpense({ id: 'E2', date: `${dayKey}T11:30:00.000Z`, amount: 300, method: 'UPI' }),
        ];
        const purchases = [
            makePurchase({ id: 'P1', date: `${dayKey}T12:00:00.000Z`, paidAmount: 3000, paymentMethod: 'Cash' }),
            makePurchase({ id: 'P2', date: `${dayKey}T12:30:00.000Z`, paidAmount: 2000, paymentMethod: 'Bank Transfer' }),
        ];
        const vouchers = [
            makeVoucher({ id: 'V1', date: `${dayKey}T13:00:00.000Z`, type: 'Receipt', amount: 5000, method: 'Cash' }),
            makeVoucher({ id: 'V2', date: `${dayKey}T14:00:00.000Z`, type: 'Payment', amount: 1000, method: 'Cash' }),
            makeVoucher({ id: 'V3', date: `${dayKey}T15:00:00.000Z`, type: 'Contra', amount: 2000, method: 'Cash' }),
        ];

        const dayBook = computeDayBook(txns, expenses, dayKey, 'all', vouchers, purchases);
        const balances = computeBalances(txns, expenses, purchases, vouchers);

        // Cash: +10000 (sale) - 1500 (return) + 5000 (receipt) - 1000 (payment) - 2000 (contra deposit) - 450 (cash exp) - 3000 (cash purchase) = 7050
        assert.equal(dayBook.expectedCash, 7050);
        assert.equal(balances.cashBalance, 7050);
        // Bank: +5000 (UPI sale) + 2000 (contra deposit) - 300 (UPI exp) - 2000 (bank purchase) = 4700
        assert.equal(balances.bankBalance, 4700);
        assert.equal(dayBook.cashDepositedToBank, 2000);
    });

    it('preserves shop-wide Contra scope when filtering computeDayBook by firm', () => {
        const dayKey = '2026-08-22';
        const txns = [
            makeTxn({ id: 'S1', firmId: 'F1', date: `${dayKey}T09:00:00.000Z`, total: 5000, payments: [{ method: 'Cash', amount: 5000 }] }),
            makeTxn({ id: 'S2', firmId: 'F2', date: `${dayKey}T09:30:00.000Z`, total: 3000, payments: [{ method: 'Cash', amount: 3000 }] }),
        ];
        const purchases = [
            makePurchase({ id: 'P1', firmId: 'F1', date: `${dayKey}T10:00:00.000Z`, paidAmount: 1000, paymentMethod: 'Cash' }),
            makePurchase({ id: 'P2', firmId: 'F2', date: `${dayKey}T10:30:00.000Z`, paidAmount: 2000, paymentMethod: 'Cash' }),
        ];
        const vouchers = [
            makeVoucher({ id: 'C1', firmId: 'F2', date: `${dayKey}T11:00:00.000Z`, type: 'Contra', amount: 1500, method: 'Cash' }),
        ];

        const f1Book = computeDayBook(txns, [], dayKey, 'F1', vouchers, purchases);
        // F1 sale (5000) - F1 cash purchase (1000) - shop-wide Contra deposit (1500) = 2500
        assert.equal(f1Book.expectedCash, 2500);
        assert.equal(f1Book.cashDepositedToBank, 1500);
    });

    it('rounds all monetary fields to paise with zero floating-point residue', () => {
        // 118.1 * 3 === 354.29999999999995 in IEEE-754 float
        const dayKey = '2026-08-22';
        const txns = [1, 2, 3].map(i =>
            makeTxn({
                id: `F-${i}`,
                date: `${dayKey}T10:0${i}:00.000Z`,
                total: 118.1,
                taxAmount: 18.02,
                items: [{
                    id: `I-${i}`,
                    name: 'Part',
                    quantity: 1,
                    price: 118.1,
                    purchasePrice: 33.33,
                    discount: { type: 'fixed', value: 0 },
                }],
                payments: [
                    { method: 'Cash', amount: 118.1 },
                    { method: 'UPI', amount: 0.1 },
                    { method: 'Card', amount: 0.2 },
                ],
            })
        );
        const expenses = [1, 2, 3].map(i =>
            makeExpense({
                id: `E-${i}`,
                date: `${dayKey}T11:0${i}:00.000Z`,
                category: 'Supplies',
                amount: 118.1,
                method: 'Cash',
            })
        );
        const purchases = [1, 2, 3].map(i =>
            makePurchase({
                id: `P-${i}`,
                date: `${dayKey}T12:0${i}:00.000Z`,
                paidAmount: 0.1,
                paymentMethod: 'Cash',
            })
        );

        const dayBook = computeDayBook(txns, expenses, dayKey, 'all', [], purchases);
        const balances = computeBalances(txns, expenses, purchases, []);
        const period = computePeriodSummary(txns, expenses);
        const pl = computeProfitLoss(txns, expenses);
        const movements = computeCashMovements(txns, expenses, purchases, []);

        assert.equal(dayBook.cashIn, 354.3);
        assert.equal(dayBook.upiIn, 0.3);
        assert.equal(dayBook.cardIn, 0.6);
        assert.equal(dayBook.cashExpenses, 354.3);
        assert.equal(dayBook.totalExpenses, 354.3);
        assert.equal(dayBook.expectedCash, -0.3);
        assert.equal(balances.cashBalance, -0.3);
        assert.equal(balances.bankBalance, 0.9);
        assert.equal(period.expenses, 354.3);
        assert.equal(pl.expenses, 354.3);
        assert.equal(pl.expenseByCategory.Supplies, 354.3);

        for (const v of [
            ...Object.values(dayBook),
            ...Object.values(balances),
            ...Object.values(movements),
            period.revenue,
            period.expenses,
            period.grossProfit,
            period.netProfit,
            period.cashIn ?? 0,
            period.upiIn ?? 0,
            period.cardIn ?? 0,
            period.cashExpenses ?? 0,
            pl.revenue,
            pl.returns,
            pl.netRevenue,
            pl.cogs,
            pl.grossProfit,
            pl.expenses,
            pl.netProfit,
            ...Object.values(pl.expenseByCategory),
        ]) {
            assert.ok(hasAtMostTwoDecimals(v), `Expected ${v} to be rounded to paise`);
        }
    });

    it('keeps ReportsPage Day Book and DailyCloseSection identical with receipt vouchers, cash purchases, and local calendar date', () => {
        const localMorning = new Date(2026, 7, 23, 1, 30, 0); // 01:30 local time
        const localDayKey = toDateKey(localMorning);
        assert.equal(localDayKey, '2026-08-23');

        const txns = [
            makeTxn({
                id: 'S1',
                date: `${localDayKey}T01:15:00`,
                total: 8000,
                payments: [
                    { method: 'Cash', amount: 5000 },
                    { method: 'UPI', amount: 2000 },
                    { method: 'Card', amount: 1000 },
                ],
            }),
        ];
        const vouchers = [
            makeVoucher({
                id: 'V-RCPT',
                date: `${localDayKey}T01:20:00`,
                type: 'Receipt',
                amount: 5000,
                method: 'Cash',
            }),
        ];
        const purchases = [
            makePurchase({
                id: 'P-CASH',
                date: `${localDayKey}T01:25:00`,
                paidAmount: 2500,
                paymentMethod: 'Cash',
            }),
        ];

        // Both DailyCloseSection and ReportsPage invoke computeDayBook with the same local day key, firm filter, vouchers, and purchases.
        const dailyCloseBook = computeDayBook(txns, [], localDayKey, 'all', vouchers, purchases);
        const reportsDayBook = computeDayBook(txns, [], toDateKey(localMorning), 'all', vouchers, purchases);

        assert.deepEqual(reportsDayBook, dailyCloseBook);
        assert.equal(reportsDayBook.cashIn, 10000);
        assert.equal(reportsDayBook.upiIn, 2000);
        assert.equal(reportsDayBook.cardIn, 1000);
        assert.equal(reportsDayBook.expectedCash, 7500);
    });
});
