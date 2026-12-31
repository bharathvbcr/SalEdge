import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildOverdueServiceNotifications,
    calculateStandbyRentalDays,
    calculateStandbySettlement,
    formatStandbyLabel,
    getAvailableStandbyBatteries,
    hasActiveLoaner,
    isServiceJobOverdue,
    isStandbyDepositVoucher,
    isStandbyLoanerOverdue,
    isStandbySerialDuplicate,
} from '../utils/standbyPool.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeProfitLoss } from '../utils/reports.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import {
    PaymentVoucher,
    ServiceJob,
    ServiceJobStatus,
    StandbyBattery,
} from '../types.ts';

function makeUnit(overrides: Partial<StandbyBattery> = {}): StandbyBattery {
    return {
        id: 'SBY-1',
        serialNumber: 'SBY-EXD-001',
        label: 'Exide Standby #1',
        capacity: '12V 100Ah',
        status: 'Available',
        condition: 'Good',
        defaultDeposit: 1000,
        defaultDailyRentalRate: 50,
        addedDate: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

function makeJob(overrides: Partial<ServiceJob> = {}): ServiceJob {
    return {
        id: 'JOB-1',
        customerName: 'Ramesh Kumar',
        customerPhone: '9876543210',
        vehicleDetails: 'Maruti Swift',
        issueDescription: 'Charging service',
        receivedDate: '2026-12-20T10:00:00.000Z',
        estimatedCompletionDate: '2026-12-22',
        status: ServiceJobStatus.IN_PROGRESS,
        priority: 'Medium',
        ...overrides,
    };
}

describe('standby pool availability & double-issue prevention', () => {
    it('lists only Available units and blocks units held by active jobs', () => {
        const u1 = makeUnit({ id: 'SBY-1', serialNumber: 'SN-001', status: 'Available' });
        const u2 = makeUnit({ id: 'SBY-2', serialNumber: 'SN-002', status: 'Checked Out', currentJobId: 'JOB-1' });
        const u3 = makeUnit({ id: 'SBY-3', serialNumber: 'SN-003', status: 'Maintenance' });
        const u4 = makeUnit({ id: 'SBY-4', serialNumber: 'SN-004', status: 'Retired' });
        // Stale-status guard: even if pool status is still 'Available', an active job referencing it must block double-issuing
        const u5 = makeUnit({ id: 'SBY-5', serialNumber: 'SN-005', status: 'Available' });

        const jobs: ServiceJob[] = [
            makeJob({
                id: 'JOB-5',
                loanerStatus: 'Given',
                standbyLoaner: {
                    standbyBatteryId: 'SBY-5',
                    serialNumber: 'SN-005',
                    label: 'Stale Unit',
                    checkoutDate: '2026-12-25T10:00:00.000Z',
                    expectedReturnDate: '2026-12-28',
                    depositAmount: 1000,
                    depositPaymentMethod: 'Cash',
                    dailyRentalRate: 50,
                    depositStatus: 'Held',
                },
            }),
        ];

        const available = getAvailableStandbyBatteries([u1, u2, u3, u4, u5], jobs);
        assert.deepEqual(available.map(u => u.id), ['SBY-1']);
    });

    it('detects duplicate serial numbers case-insensitively and ignores whitespace', () => {
        const pool = [makeUnit({ id: 'SBY-1', serialNumber: 'SBY-EXD-001' })];
        assert.equal(isStandbySerialDuplicate('  sby-exd-001 ', pool), true);
        assert.equal(isStandbySerialDuplicate('SBY-EXD-001', pool, 'SBY-1'), false);
        assert.equal(isStandbySerialDuplicate('SBY-EXD-002', pool), false);
    });

    it('preserves legacy free-text loaner detection in hasActiveLoaner', () => {
        const legacyGiven = makeJob({ loanerItemDetails: 'Old Exide 100Ah', loanerStatus: 'Given' });
        const legacyReturned = makeJob({ loanerItemDetails: 'Old Exide 100Ah', loanerStatus: 'Returned' });
        const noLoaner = makeJob();

        assert.equal(hasActiveLoaner(legacyGiven), true);
        assert.equal(hasActiveLoaner(legacyReturned), false);
        assert.equal(hasActiveLoaner(noLoaner), false);
        assert.equal(formatStandbyLabel(makeUnit()), 'Exide Standby #1 (12V 100Ah) — SN: SBY-EXD-001');
    });
});

describe('standby rental & deposit settlement calculations', () => {
    it('calculates calendar rental days accurately', () => {
        assert.equal(calculateStandbyRentalDays('2026-12-20T10:00:00.000Z', '2026-12-23'), 3);
        assert.equal(calculateStandbyRentalDays('2026-12-20', '2026-12-20'), 0);
        assert.equal(calculateStandbyRentalDays('2026-12-25', '2026-12-20'), 0);
    });

    it('computes full refund when no rental or damage deductions apply', () => {
        const res = calculateStandbySettlement({
            depositAmount: 1000,
            serviceCharge: 300,
            rentalFee: 0,
            damageDeduction: 0,
            applyDepositToService: false,
            forfeitDeposit: false,
        });
        assert.equal(res.depositRefundedAmount, 1000);
        assert.equal(res.depositAppliedToService, 0);
        assert.equal(res.forfeitedAmount, 0);
        assert.equal(res.netCustomerBalance, 300);
    });

    it('deducts rental & damage and applies remaining deposit toward service charge', () => {
        const res = calculateStandbySettlement({
            depositAmount: 1500,
            serviceCharge: 600,
            rentalFee: 200,
            damageDeduction: 100,
            applyDepositToService: true,
            forfeitDeposit: false,
        });
        // 1500 - 200 - 100 = 1200 remaining; 600 applied to service; 600 refunded
        assert.equal(res.depositAppliedToService, 600);
        assert.equal(res.depositRefundedAmount, 600);
        assert.equal(res.netCustomerBalance, 0);
    });

    it('retains entire deposit on forfeiture with zero refund', () => {
        const res = calculateStandbySettlement({
            depositAmount: 1200,
            serviceCharge: 400,
            rentalFee: 150,
            damageDeduction: 0,
            applyDepositToService: true,
            forfeitDeposit: true,
        });
        assert.equal(res.depositRefundedAmount, 0);
        assert.equal(res.depositAppliedToService, 0);
        assert.equal(res.forfeitedAmount, 1200);
    });
});

describe('voucher-backed deposit accounting guardrails', () => {
    it('reconciles Cash & Bank balances via PaymentVouchers without entering P&L or distorting customer udhaar', () => {
        const depositReceipt: PaymentVoucher = {
            id: 'VCH-1',
            date: '2026-12-20T10:00:00.000Z',
            type: 'Receipt',
            firmId: 'FIRM001',
            partyType: 'Customer',
            partyId: 'ramesh kumar|9876543210',
            partyName: 'Ramesh Kumar',
            amount: 1000,
            method: 'Cash',
            serviceJobId: 'JOB-1',
            voucherCategory: 'StandbyDeposit',
        };
        const depositRefund: PaymentVoucher = {
            id: 'VCH-2',
            date: '2026-12-22T10:00:00.000Z',
            type: 'Payment',
            firmId: 'FIRM001',
            partyType: 'Customer',
            partyId: 'ramesh kumar|9876543210',
            partyName: 'Ramesh Kumar',
            amount: 800,
            method: 'UPI',
            serviceJobId: 'JOB-1',
            voucherCategory: 'StandbyDepositRefund',
        };

        assert.equal(isStandbyDepositVoucher(depositReceipt), true);
        assert.equal(isStandbyDepositVoucher(depositRefund), true);

        // Step 1: After collecting Cash deposit
        const afterCheckout = computeBalances([], [], [], [depositReceipt]);
        assert.equal(afterCheckout.cashBalance, 1000);
        assert.equal(afterCheckout.bankBalance, 0);

        // Step 2: After refunding 800 via UPI (200 kept for rental/damage)
        const afterReturn = computeBalances([], [], [], [depositReceipt, depositRefund]);
        assert.equal(afterReturn.cashBalance, 1000);
        assert.equal(afterReturn.bankBalance, -800);

        // P&L must not include refundable security deposit vouchers
        const pl = computeProfitLoss([], []);
        assert.equal(pl.revenue, 0);
        assert.equal(pl.netProfit, 0);

        // Customer invoice udhaar must NOT be reduced by standby security deposit receipt
        const cust = computeCustomerFinancials(
            [{
                id: 'TRN-1',
                firmId: 'FIRM001',
                type: 'Sale',
                date: '2026-12-01T00:00:00.000Z',
                customerName: 'Ramesh Kumar',
                customerPhone: '9876543210',
                items: [],
                subtotal: 5000,
                discount: { type: 'fixed', value: 0 },
                taxRegime: 'Regular',
                taxAmount: 0,
                total: 5000,
                payments: [],
                status: 'Due',
            }],
            [depositReceipt, depositRefund],
            { enabled: false, earnRate: 100 }
        );
        assert.equal(cust.totalDue, 5000);
    });
});

describe('overdue standby & service job notifications', () => {
    it('flags overdue unreturned standby batteries and overdue active jobs with Charging Services links', () => {
        const now = new Date('2026-12-29T12:00:00');
        const overdueLoanerJob = makeJob({
            id: 'JOB-OVERDUE-LOANER',
            customerName: 'Amit',
            loanerStatus: 'Given',
            standbyLoaner: {
                standbyBatteryId: 'SBY-1',
                serialNumber: 'SBY-001',
                label: 'Exide 100Ah',
                checkoutDate: '2026-12-20T10:00:00.000Z',
                expectedReturnDate: '2026-12-25',
                depositAmount: 1000,
                depositPaymentMethod: 'Cash',
                dailyRentalRate: 50,
                depositStatus: 'Held',
            },
        });
        const returnedLoanerJob = makeJob({
            id: 'JOB-RETURNED',
            status: ServiceJobStatus.DELIVERED,
            loanerStatus: 'Returned',
            estimatedCompletionDate: '2026-12-20',
            standbyLoaner: {
                standbyBatteryId: 'SBY-2',
                serialNumber: 'SBY-002',
                label: 'Amaron 150Ah',
                checkoutDate: '2026-12-18T10:00:00.000Z',
                expectedReturnDate: '2026-12-20',
                returnedDate: '2026-12-20T15:00:00.000Z',
                depositAmount: 1000,
                depositPaymentMethod: 'Cash',
                dailyRentalRate: 50,
                depositStatus: 'Refunded',
            },
        });
        const overdueServiceOnlyJob = makeJob({
            id: 'JOB-OVERDUE-SVC',
            customerName: 'Priya',
            estimatedCompletionDate: '2026-12-26',
            status: ServiceJobStatus.IN_PROGRESS,
        });

        assert.equal(isStandbyLoanerOverdue(overdueLoanerJob, now), true);
        assert.equal(isStandbyLoanerOverdue(returnedLoanerJob, now), false);
        assert.equal(isServiceJobOverdue(overdueServiceOnlyJob, now), true);
        assert.equal(isServiceJobOverdue(returnedLoanerJob, now), false);

        const alerts = buildOverdueServiceNotifications(
            [overdueLoanerJob, returnedLoanerJob, overdueServiceOnlyJob],
            now
        );
        assert.equal(alerts.length, 2);
        assert.equal(alerts[0].referenceId, 'loaner-overdue-JOB-OVERDUE-LOANER');
        assert.equal(alerts[0].linkPage, 'Charging Services');
        assert.equal(alerts[0].type, 'overdue');
        assert.match(alerts[0].message, /SBY-001/);
        assert.match(alerts[0].message, /4 day\(s\) past due/);

        assert.equal(alerts[1].referenceId, 'job-overdue-JOB-OVERDUE-SVC');
        assert.equal(alerts[1].linkPage, 'Charging Services');
        assert.equal(alerts[1].type, 'overdue');
    });
});
