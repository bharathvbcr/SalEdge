import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    mergeServiceJobUpdate,
    ServiceDeliveryConfirmation,
    settleServiceDelivery,
    settleStandbyLoaner,
    StandbySettlementRequest,
    syncServiceJobWithInvoice,
    unlinkDeletedServiceInvoice,
} from '../utils/serviceDelivery.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeGstr3b } from '../utils/gstReports.ts';
import { computeProfitLoss } from '../utils/reports.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { hasPersistedTaxLines } from '../utils/gstBackfill.ts';
import { Firm, PaymentMethod, PaymentVoucher, ServiceJob, ServiceJobStatus, Transaction } from '../types.ts';

const FIRM: Firm = {
    id: 'FIRM001',
    shopDetails: { name: 'Shop', address: 'Delhi', phone: '1', email: 'a@example.com', gstin: '07AAAAA0000A1Z5' },
    financials: { taxRegime: 'Regular', gstRate: 18, currencySymbol: '₹' },
};
const NOW = '2026-12-29T10:00:00.000Z';

/** In-memory books driven through the same functions the app context uses. */
function openBooks(options: { deposit: number; charge: number; method?: PaymentMethod }) {
    const method = options.method ?? 'Cash';
    const transactions: Transaction[] = [];
    const vouchers: PaymentVoucher[] = [{
        id: 'VCH-DEP', date: NOW, type: 'Receipt', firmId: FIRM.id, partyType: 'Customer', partyId: 'ravi|98', partyName: 'Ravi',
        amount: options.deposit, method, serviceJobId: 'JOB-1', voucherCategory: 'StandbyDeposit',
    }];
    let job: ServiceJob = {
        id: 'JOB-1', customerName: 'Ravi', customerPhone: '98', vehicleDetails: '', issueDescription: 'Recharge', priority: 'Medium',
        receivedDate: NOW, status: ServiceJobStatus.COMPLETED, chargeAmount: options.charge, loanerStatus: 'Given',
        standbyLoaner: {
            standbyBatteryId: 'SBY-1', serialNumber: 'SN-1', label: 'Standby', checkoutDate: NOW, expectedReturnDate: '2026-12-30',
            depositAmount: options.deposit, depositPaymentMethod: method, dailyRentalRate: 50, depositStatus: 'Held', depositReceiptVoucherId: 'VCH-DEP',
        },
    };
    let seq = 0;
    const posting = {
        depositFirmId: FIRM.id,
        nowIso: NOW,
        newVoucherId: () => `VCH-${++seq}`,
        postTransaction: (tx: Omit<Transaction, 'id'>) => {
            const id = `TRN-${transactions.length + 1}`;
            transactions.push({ ...tx, id });
            return id;
        },
    };
    return {
        transactions,
        vouchers,
        get job() { return job; },
        set job(next: ServiceJob) { job = next; },
        settle(request: Partial<StandbySettlementRequest>) {
            const result = settleStandbyLoaner({
                job, loaner: job.standbyLoaner!, firm: FIRM, ...posting,
                request: {
                    returnCondition: 'Good', rentalFeeCharged: 0, damageDeduction: 0, applyDepositToService: false,
                    forfeitDeposit: false, refundPaymentMethod: method, ...request,
                },
            });
            vouchers.push(...result.vouchers);
            job = { ...job, loanerStatus: 'Returned', standbyLoaner: result.loaner };
        },
        deliver(confirmation: Partial<ServiceDeliveryConfirmation> = {}) {
            const result = settleServiceDelivery({
                job, firm: FIRM, ...posting,
                confirmation: { chargeAmount: job.chargeAmount ?? 0, firmId: FIRM.id, paymentMethod: 'Cash', paymentStatus: 'Paid', sacCode: '9985', ...confirmation },
            });
            vouchers.push(...result.vouchers);
            job = result.job;
        },
        totals() {
            const balances = computeBalances(transactions, [], [], vouchers);
            const customer = computeCustomerFinancials(transactions, vouchers, { enabled: false, earnRate: 100 });
            return { cash: balances.cashBalance, bank: balances.bankBalance, due: customer.totalDue, spent: customer.totalSpent };
        },
    };
}

describe('standby deposit and service delivery are counted once', () => {
    it('full refund: only the service charge remains', () => {
        const books = openBooks({ deposit: 1000, charge: 300 });
        assert.equal(books.totals().cash, 1000);
        books.settle({});
        assert.equal(books.job.status, ServiceJobStatus.COMPLETED, 'settling never delivers an unbilled job');
        books.deliver();
        assert.deepEqual(books.totals(), { cash: 300, bank: 0, due: 0, spent: 300 });
        assert.equal(books.transactions.length, 1);
    });

    it('deposit applied to the service charge pays the invoice without a second receipt', () => {
        const books = openBooks({ deposit: 1500, charge: 600 });
        books.settle({ rentalFeeCharged: 200, damageDeduction: 100, applyDepositToService: true });
        // 300 kept as income, 600 still held for the service charge, 600 refunded.
        assert.equal(books.totals().cash, 900);
        assert.equal(books.totals().spent, 300);
        books.deliver();
        assert.deepEqual(books.totals(), { cash: 900, bank: 0, due: 0, spent: 900 });
        const invoice = books.transactions[1];
        assert.equal(invoice.status, 'Paid');
        assert.deepEqual(invoice.payments, [{ method: 'Cash', amount: 600 }]);
        assert.equal(books.job.standbyLoaner?.depositAppliedTransactionId, invoice.id);
        assert.ok(books.transactions.every(hasPersistedTaxLines));

        // GST on service (600) and rental (200), none on damage compensation.
        const expectedTax = Math.round((600 * 18 / 118 + 200 * 18 / 118) * 100) / 100;
        assert.ok(Math.abs(computeGstr3b(books.transactions, []).outwardTax - expectedTax) < 0.02);
        assert.ok(Math.abs(computeProfitLoss(books.transactions, []).netProfit - (900 - expectedTax)) < 0.02);

        // Re-delivering posts nothing further.
        books.deliver();
        assert.deepEqual(books.totals(), { cash: 900, bank: 0, due: 0, spent: 900 });
        assert.equal(books.transactions.length, 2);
    });

    it('collects the rest of the charge, or leaves only the rest due', () => {
        const paid = openBooks({ deposit: 500, charge: 800, method: 'Bank Transfer' });
        paid.settle({ applyDepositToService: true });
        paid.deliver({ paymentMethod: 'Cash' });
        assert.deepEqual(paid.totals(), { cash: 300, bank: 500, due: 0, spent: 800 });

        const due = openBooks({ deposit: 500, charge: 800 });
        due.settle({ applyDepositToService: true });
        due.deliver({ paymentStatus: 'Due' });
        assert.deepEqual(due.totals(), { cash: 500, bank: 0, due: 300, spent: 800 });
        assert.equal(due.job.paymentStatus, 'Due');
    });

    it('refunds held deposit the final charge does not need', () => {
        const lower = openBooks({ deposit: 1000, charge: 600 });
        lower.settle({ applyDepositToService: true });
        lower.deliver({ chargeAmount: 250 });
        assert.deepEqual(lower.totals(), { cash: 250, bank: 0, due: 0, spent: 250 });
        assert.equal(lower.job.standbyLoaner?.depositRefundedAmount, 750);

        const free = openBooks({ deposit: 1000, charge: 600 });
        free.settle({ applyDepositToService: true });
        free.deliver({ chargeAmount: 0 });
        assert.deepEqual(free.totals(), { cash: 0, bank: 0, due: 0, spent: 0 });
        assert.equal(free.transactions.length, 0);
    });

    it('collects rental and damage beyond the deposit', () => {
        const paid = openBooks({ deposit: 200, charge: 0 });
        paid.settle({ rentalFeeCharged: 150, damageDeduction: 250, balancePaymentMethod: 'UPI' });
        assert.deepEqual(paid.totals(), { cash: 200, bank: 200, due: 0, spent: 400 });

        const due = openBooks({ deposit: 200, charge: 0 });
        due.settle({ rentalFeeCharged: 150, damageDeduction: 250, balancePaymentMethod: 'Due' });
        assert.deepEqual(due.totals(), { cash: 200, bank: 0, due: 200, spent: 400 });
    });

    it('books a forfeited deposit as untaxed income once and ignores accrued rental', () => {
        const books = openBooks({ deposit: 1200, charge: 0 });
        books.settle({ forfeitDeposit: true, rentalFeeCharged: 150, applyDepositToService: true });
        assert.deepEqual(books.totals(), { cash: 1200, bank: 0, due: 0, spent: 1200 });
        assert.equal(computeProfitLoss(books.transactions, []).netProfit, 1200);
        assert.equal(books.transactions[0].taxAmount, 0);
        assert.equal(books.job.standbyLoaner?.chargesTransactionId, books.transactions[0].id);
    });

    it('deleting the service invoice frees the deposit so the job can be billed again', () => {
        const books = openBooks({ deposit: 600, charge: 600 });
        books.settle({ applyDepositToService: true });
        books.deliver();
        const [invoice] = books.transactions.splice(0);
        books.vouchers.splice(0, books.vouchers.length, ...books.vouchers.filter(v => v.appliedToTransactionId !== invoice.id));
        books.job = unlinkDeletedServiceInvoice(books.job, invoice.id);
        assert.equal(books.job.status, ServiceJobStatus.COMPLETED);
        assert.equal(books.totals().cash, 600);
        books.deliver();
        assert.deepEqual(books.totals(), { cash: 600, bank: 0, due: 0, spent: 600 });
    });
});

describe('service job edits cannot disturb billing', () => {
    it('a stale form keeps the invoice, charge and settled deposit', () => {
        const books = openBooks({ deposit: 500, charge: 300 });
        const stale = { ...books.job, notes: 'Edited', chargeAmount: 999 };
        books.settle({});
        books.deliver();
        const merged = mergeServiceJobUpdate(books.job, stale);
        assert.equal(merged.notes, 'Edited');
        assert.equal(merged.transactionId, books.job.transactionId);
        assert.equal(merged.chargeAmount, 300);
        assert.equal(merged.loanerStatus, 'Returned');
        assert.deepEqual(merged.standbyLoaner, books.job.standbyLoaner);
    });

    it('still allows rate and due-date edits while the standby is out', () => {
        const { job } = openBooks({ deposit: 500, charge: 300 });
        const merged = mergeServiceJobUpdate(job, {
            ...job,
            chargeAmount: 350,
            standbyLoaner: { ...job.standbyLoaner!, dailyRentalRate: 75, expectedReturnDate: '2027-01-05', depositAmount: 0 },
        });
        assert.equal(merged.chargeAmount, 350);
        assert.equal(merged.standbyLoaner?.dailyRentalRate, 75);
        assert.equal(merged.standbyLoaner?.expectedReturnDate, '2027-01-05');
        assert.equal(merged.standbyLoaner?.depositAmount, 500);
    });

    it('follows an edited invoice', () => {
        const books = openBooks({ deposit: 0, charge: 300 });
        books.settle({});
        books.deliver();
        const synced = syncServiceJobWithInvoice(books.job, { ...books.transactions[0], total: 450, status: 'Due', payments: [] });
        assert.equal(synced.chargeAmount, 450);
        assert.equal(synced.paymentStatus, 'Due');
    });
});
