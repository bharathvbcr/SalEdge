import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildDeliveredServiceJob,
    buildServiceTransaction,
    computeServiceTaxBreakdown,
    DEFAULT_SERVICE_SAC,
    shouldCountServiceJobInCustomerSpend,
} from '../utils/serviceDelivery.ts';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeGstr3b } from '../utils/gstReports.ts';
import { computeHsnSummary, computeProfitLoss, computeReceivablesAging } from '../utils/reports.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { Firm, PaymentVoucher, ServiceJob, ServiceJobStatus, Transaction } from '../types.ts';

const REGULAR_FIRM: Firm = {
    id: 'FIRM001',
    shopDetails: {
        name: 'Usha Traders',
        address: '123 Battery Lane, Delhi',
        phone: '9876543210',
        email: 'usha@example.com',
        gstin: '07AAAAA0000A1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const COMPOSITION_FIRM: Firm = {
    id: 'FIRM002',
    shopDetails: {
        name: 'Bharath Battery Care',
        address: '456 Power Street, Delhi',
        phone: '9123456780',
        email: 'bharath@example.com',
        gstin: '07BBBBB1111B1Z2',
    },
    financials: {
        taxRegime: 'Composition',
        gstRate: 1,
        currencySymbol: '₹',
    },
};

function makeJob(partial: Partial<ServiceJob> = {}): ServiceJob {
    return {
        id: 'JOB1001',
        customerName: 'Ravi Kumar',
        customerPhone: '9876543210',
        vehicleDetails: 'Maruti Swift DL-5C-1234',
        issueDescription: 'Full battery recharge & distilled water top-up',
        receivedDate: '2026-12-28T09:00:00.000Z',
        status: ServiceJobStatus.COMPLETED,
        chargeAmount: 150,
        priority: 'Medium',
        ...partial,
    };
}

describe('serviceDelivery: POS transaction posting & reconciliation', () => {
    it('delivering a Rs 150 Cash charging job increases Daily Close cashIn/expectedCash and Banking cashBalance by Rs 150', () => {
        const deliveredDate = '2026-12-29T10:30:00.000Z';
        const txData = buildServiceTransaction({
            job: makeJob({ chargeAmount: 150 }),
            firm: REGULAR_FIRM,
            chargeAmount: 150,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            sacCode: DEFAULT_SERVICE_SAC,
            deliveredDate,
        });

        assert.ok(txData, 'Expected a POS transaction to be created');
        const tx: Transaction = { ...txData, id: 'TRN-SVC-1' };

        const dayBook = computeDayBook([tx], [], '2026-12-29', REGULAR_FIRM.id);
        assert.equal(dayBook.cashIn, 150);
        assert.equal(dayBook.expectedCash, 150);
        assert.equal(dayBook.upiIn, 0);

        const balances = computeBalances([tx], [], [], []);
        assert.equal(balances.cashBalance, 150);
        assert.equal(balances.bankBalance, 0);

        // Custom item guardrails: never deduct stock or generate warranty logs
        assert.equal(tx.items.length, 1);
        assert.equal(tx.items[0].isCustom, true);
        assert.equal(tx.items[0].purchasePrice, 0);
        assert.equal(tx.items[0].serialNumbers, undefined);
    });

    it('delivering a Rs 200 UPI charging job increases Daily Close upiIn and Banking bankBalance by Rs 200', () => {
        const deliveredDate = '2026-12-29T11:00:00.000Z';
        const txData = buildServiceTransaction({
            job: makeJob({ id: 'JOB1002', chargeAmount: 200 }),
            firm: REGULAR_FIRM,
            chargeAmount: 200,
            paymentMethod: 'UPI',
            paymentStatus: 'Paid',
            sacCode: DEFAULT_SERVICE_SAC,
            deliveredDate,
        });

        assert.ok(txData);
        const tx: Transaction = { ...txData, id: 'TRN-SVC-2' };

        const dayBook = computeDayBook([tx], [], '2026-12-29', REGULAR_FIRM.id);
        assert.equal(dayBook.upiIn, 200);
        assert.equal(dayBook.cashIn, 0);
        assert.equal(dayBook.expectedCash, 0);

        const balances = computeBalances([tx], [], [], []);
        assert.equal(balances.cashBalance, 0);
        assert.equal(balances.bankBalance, 200);
    });

    it('includes delivered service transaction in P&L, PeriodSummary, GSTR-3B, and HSN/SAC summary', () => {
        const deliveredDate = '2026-12-29T12:00:00.000Z';
        const txData = buildServiceTransaction({
            job: makeJob({ id: 'JOB1003', chargeAmount: 236 }),
            firm: REGULAR_FIRM,
            chargeAmount: 236, // 200 taxable + 36 GST (18% CGST 18 + SGST 18)
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            sacCode: '9985',
            deliveredDate,
        });

        assert.ok(txData);
        const tx: Transaction = { ...txData, id: 'TRN-SVC-3' };

        assert.equal(tx.taxRegime, 'Regular');
        assert.equal(tx.taxAmount, 36);
        assert.equal(tx.totalCgst, 18);
        assert.equal(tx.totalSgst, 18);
        assert.equal(tx.totalIgst, 0);
        assert.equal(tx.placeOfSupply, '07');
        assert.equal(tx.items[0].hsnCode, '9985');
        assert.equal(tx.items[0].gstRate, 18);

        // P&L: full service margin (COGS = 0)
        const pnl = computeProfitLoss([tx], []);
        assert.equal(pnl.revenue, 200);
        assert.equal(pnl.cogs, 0);
        assert.equal(pnl.grossProfit, 200);
        assert.equal(pnl.netProfit, 200);

        // PeriodSummary (used in Dashboard/DailyClose snapshots)
        const period = computePeriodSummary([tx], []);
        assert.equal(period.revenue, 200);
        assert.equal(period.grossProfit, 200);
        assert.equal(period.netProfit, 200);
        assert.equal(period.transactionCount, 1);

        // GSTR-3B
        const gstr3b = computeGstr3b([tx], []);
        assert.equal(gstr3b.outwardTaxable, 200);
        assert.equal(gstr3b.outwardTax, 36);
        assert.equal(gstr3b.outwardCgst, 18);
        assert.equal(gstr3b.outwardSgst, 18);

        // HSN/SAC summary
        const hsn = computeHsnSummary([tx], [], 18);
        assert.equal(hsn.length, 1);
        assert.equal(hsn[0].hsn, '9985');
        assert.equal(hsn[0].cgst, 18);
        assert.equal(hsn[0].sgst, 18);
        assert.equal(hsn[0].totalValue, 236);
    });

    it('applies Composition firm tax regime with zero GST breakdown', () => {
        const tax = computeServiceTaxBreakdown(150, COMPOSITION_FIRM, '9985');
        assert.equal(tax.taxRegime, 'Composition');
        assert.equal(tax.taxAmount, 0);
        assert.equal(tax.cgst, 0);
        assert.equal(tax.sgst, 0);

        const txData = buildServiceTransaction({
            job: makeJob({ chargeAmount: 150 }),
            firm: COMPOSITION_FIRM,
            chargeAmount: 150,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });
        assert.ok(txData);
        assert.equal(txData.taxRegime, 'Composition');
        assert.equal(txData.taxAmount, 0);
        assert.equal(txData.total, 150);
    });

    it('supports Due (udhaar) delivery with unpaid transaction appearing in receivables aging and customer dues', () => {
        const txData = buildServiceTransaction({
            job: makeJob({ id: 'JOB1004', chargeAmount: 300 }),
            firm: REGULAR_FIRM,
            chargeAmount: 300,
            paymentMethod: 'Cash',
            paymentStatus: 'Due',
            paymentDueDate: '2027-01-05',
            sacCode: '9985',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });

        assert.ok(txData);
        const tx: Transaction = { ...txData, id: 'TRN-SVC-DUE' };
        assert.equal(tx.status, 'Due');
        assert.equal(tx.payments.length, 0);
        assert.equal(tx.paymentDueDate, '2027-01-05');

        // Drawer cash and bank balance remain 0 until collected
        const balances = computeBalances([tx], [], [], []);
        assert.equal(balances.cashBalance, 0);
        assert.equal(balances.bankBalance, 0);

        // Appears in Receivables Aging
        const aging = computeReceivablesAging([tx]);
        assert.equal(aging.aging.total.count, 1);
        assert.equal(aging.aging.total.amount, 300);

        // Appears in Customer Dues, and clears when a Banking Receipt voucher is posted
        const beforeVoucher = computeCustomerFinancials([tx], [], { enabled: true, earnRate: 100 });
        assert.equal(beforeVoucher.totalDue, 300);
        assert.equal(beforeVoucher.totalSpent, 300);

        const voucher: PaymentVoucher = {
            id: 'VCH1',
            date: '2026-12-30T10:00:00.000Z',
            type: 'Receipt',
            firmId: REGULAR_FIRM.id,
            partyType: 'Customer',
            partyId: 'ravi kumar|9876543210',
            partyName: 'Ravi Kumar',
            amount: 300,
            method: 'UPI',
        };
        const afterVoucher = computeCustomerFinancials([tx], [voucher], { enabled: true, earnRate: 100 });
        assert.equal(afterVoucher.totalDue, 0);
    });

    it('zero-charge warranty/courtesy delivery does NOT create a zero-rupee invoice', () => {
        const job = makeJob({ id: 'JOB-WARRANTY', chargeAmount: 0 });
        const txData = buildServiceTransaction({
            job,
            firm: REGULAR_FIRM,
            chargeAmount: 0,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });

        assert.equal(txData, null);

        const updatedJob = buildDeliveredServiceJob({
            job,
            firmId: REGULAR_FIRM.id,
            chargeAmount: 0,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });
        assert.equal(updatedJob.status, ServiceJobStatus.DELIVERED);
        assert.equal(updatedJob.transactionId, undefined);
        assert.equal(updatedJob.paymentStatus, undefined);
        assert.equal(updatedJob.paymentMethod, undefined);
        assert.equal(updatedJob.deliveredDate, '2026-12-29T12:00:00.000Z');
    });

    it('guards against duplicate posting when re-triggering delivery on a job with an existing transactionId', () => {
        const alreadyBilledJob = makeJob({
            id: 'JOB-BILLED',
            status: ServiceJobStatus.IN_PROGRESS, // e.g., re-opened to edit notes
            chargeAmount: 150,
            firmId: REGULAR_FIRM.id,
            deliveredDate: '2026-12-28T15:00:00.000Z',
            paymentMethod: 'UPI',
            paymentStatus: 'Paid',
            transactionId: 'TRN-ORIGINAL-1',
        });

        const secondTx = buildServiceTransaction({
            job: alreadyBilledJob,
            firm: REGULAR_FIRM,
            chargeAmount: 150,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });
        assert.equal(secondTx, null, 'Must never create a second transaction when transactionId exists');

        const redelivered = buildDeliveredServiceJob({
            job: alreadyBilledJob,
            firmId: COMPOSITION_FIRM.id,
            chargeAmount: 200,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid',
            deliveredDate: '2026-12-29T12:00:00.000Z',
        });
        assert.equal(redelivered.status, ServiceJobStatus.DELIVERED);
        assert.equal(redelivered.transactionId, 'TRN-ORIGINAL-1');
        assert.equal(redelivered.deliveredDate, '2026-12-28T15:00:00.000Z');
        assert.equal(redelivered.paymentMethod, 'UPI');
        assert.equal(redelivered.firmId, REGULAR_FIRM.id);
    });
});

describe('serviceDelivery: customer spend & loyalty deduplication', () => {
    it('skips Pending, In Progress, and Completed jobs from customer spend and loyalty points', () => {
        assert.equal(shouldCountServiceJobInCustomerSpend(makeJob({ status: ServiceJobStatus.PENDING })), false);
        assert.equal(shouldCountServiceJobInCustomerSpend(makeJob({ status: ServiceJobStatus.IN_PROGRESS })), false);
        assert.equal(shouldCountServiceJobInCustomerSpend(makeJob({ status: ServiceJobStatus.COMPLETED })), false);
    });

    it('excludes delivered jobs linked to a transaction to avoid double counting, while keeping legacy delivered jobs', () => {
        const linkedJob = makeJob({
            id: 'JOB-LINKED',
            status: ServiceJobStatus.DELIVERED,
            chargeAmount: 500,
            transactionId: 'TRN-500',
        });
        const legacyJob = makeJob({
            id: 'JOB-LEGACY',
            status: ServiceJobStatus.DELIVERED,
            chargeAmount: 250,
        });

        assert.equal(shouldCountServiceJobInCustomerSpend(linkedJob), false);
        assert.equal(shouldCountServiceJobInCustomerSpend(legacyJob), true);

        // Simulate combined customer aggregation across transactions + serviceJobs
        const loyalty = { enabled: true, earnRate: 100 };
        const linkedTx: Transaction = {
            ...(buildServiceTransaction({
                job: makeJob({ id: 'JOB-LINKED', chargeAmount: 500 }),
                firm: REGULAR_FIRM,
                chargeAmount: 500,
                paymentMethod: 'Cash',
                paymentStatus: 'Paid',
                deliveredDate: '2026-12-29T10:00:00.000Z',
            })!),
            id: 'TRN-500',
        };

        const txFinancials = computeCustomerFinancials([linkedTx], [], loyalty);
        const jobs = [
            makeJob({ id: 'JOB-PENDING', status: ServiceJobStatus.PENDING, chargeAmount: 900 }),
            makeJob({ id: 'JOB-INPROG', status: ServiceJobStatus.IN_PROGRESS, chargeAmount: 400 }),
            linkedJob,
            legacyJob,
        ];

        let totalSpent = txFinancials.totalSpent;
        let loyaltyPoints = txFinancials.loyaltyPoints;
        for (const j of jobs) {
            if (shouldCountServiceJobInCustomerSpend(j)) {
                const amt = j.chargeAmount || 0;
                totalSpent += amt;
                loyaltyPoints += Math.floor(amt / loyalty.earnRate);
            }
        }

        // 500 (from linkedTx once) + 250 (from legacyJob) = 750; pending/in-progress = 0
        assert.equal(totalSpent, 750);
        // 5 pts (from linkedTx) + 2 pts (from legacyJob) = 7 pts
        assert.equal(loyaltyPoints, 7);
    });
});
