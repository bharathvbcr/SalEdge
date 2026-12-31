import {
    AppNotification,
    PaymentVoucher,
    ServiceJob,
    ServiceJobStatus,
    StandbyBattery,
} from '../types.ts';
import { roundPaise } from '../indianGST.ts';
import { normalizeSerial } from './serialNumbers.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Returns true if the voucher is a standby battery security deposit receipt, refund or application. */
export function isStandbyDepositVoucher(voucher: PaymentVoucher): boolean {
    return (
        voucher.voucherCategory === 'StandbyDeposit' ||
        voucher.voucherCategory === 'StandbyDepositRefund' ||
        voucher.voucherCategory === 'StandbyDepositApplied' ||
        Boolean(voucher.serviceJobId)
    );
}

/** Formats a pool standby battery into a concise human-readable label. */
export function formatStandbyLabel(unit: Pick<StandbyBattery, 'label' | 'serialNumber' | 'capacity'>): string {
    const cap = unit.capacity?.trim() ? ` (${unit.capacity.trim()})` : '';
    return `${unit.label}${cap} — SN: ${unit.serialNumber}`;
}

/** Returns true if a service job currently has an unreturned standby battery (pool-backed or legacy). */
export function hasActiveLoaner(job: ServiceJob): boolean {
    if (job.standbyLoaner) {
        return !job.standbyLoaner.returnedDate && job.loanerStatus !== 'Returned';
    }
    return Boolean(job.loanerItemDetails && job.loanerStatus !== 'Returned');
}

/** Checks if a serial number already exists in the standby pool (case/whitespace normalized). */
export function isStandbySerialDuplicate(
    serialNumber: string,
    pool: StandbyBattery[],
    excludeId?: string
): boolean {
    const target = normalizeSerial(serialNumber).toLowerCase();
    if (!target) return false;
    return pool.some(
        unit => unit.id !== excludeId && normalizeSerial(unit.serialNumber).toLowerCase() === target
    );
}

/**
 * Returns standby batteries that are genuinely available for checkout:
 * - Pool status must be 'Available'
 * - Not referenced by any active (unreturned) service job (guards against stale state / double-issuing)
 */
export function getAvailableStandbyBatteries(
    pool: StandbyBattery[],
    serviceJobs: ServiceJob[],
    excludeJobId?: string
): StandbyBattery[] {
    const activeIds = new Set<string>();
    const activeSerials = new Set<string>();

    for (const job of serviceJobs) {
        if (excludeJobId && job.id === excludeJobId) continue;
        if (!hasActiveLoaner(job) || !job.standbyLoaner) continue;
        activeIds.add(job.standbyLoaner.standbyBatteryId);
        const norm = normalizeSerial(job.standbyLoaner.serialNumber).toLowerCase();
        if (norm) activeSerials.add(norm);
    }

    return pool.filter(unit => {
        if (unit.status !== 'Available') return false;
        if (activeIds.has(unit.id)) return false;
        if (activeSerials.has(normalizeSerial(unit.serialNumber).toLowerCase())) return false;
        return true;
    });
}

/** Parse a date string (YYYY-MM-DD or ISO) to local midnight timestamp for calendar-day math. */
function toLocalDayStart(dateInput: string | Date): number | null {
    if (dateInput instanceof Date) {
        if (Number.isNaN(dateInput.getTime())) return null;
        return new Date(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate()).getTime();
    }
    const trimmed = dateInput.trim();
    if (!trimmed) return null;
    const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnlyMatch) {
        const y = Number(dateOnlyMatch[1]);
        const m = Number(dateOnlyMatch[2]) - 1;
        const d = Number(dateOnlyMatch[3]);
        return new Date(y, m, d).getTime();
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
}

/** Calculates billable rental days between checkout date and return date (minimum 0). */
export function calculateStandbyRentalDays(
    checkoutDate: string,
    returnDate: string | Date = new Date()
): number {
    const start = toLocalDayStart(checkoutDate);
    const end = toLocalDayStart(returnDate);
    if (start === null || end === null) return 0;
    return Math.max(0, Math.round((end - start) / MS_PER_DAY));
}

export interface StandbySettlementInput {
    depositAmount: number;
    serviceCharge: number;
    rentalFee: number;
    damageDeduction: number;
    applyDepositToService: boolean;
    forfeitDeposit: boolean;
}

export interface StandbySettlementResult {
    depositAmount: number;
    rentalFeeCharged: number;
    damageDeduction: number;
    depositAppliedToService: number;
    depositRefundedAmount: number;
    forfeitedAmount: number;
    totalCharges: number;
    /** Rental + damage not covered by the deposit, collected separately. */
    standbyBalanceDue: number;
    /** Positive = customer pays shop; Negative = shop refunds customer (net). */
    netCustomerBalance: number;
}

/**
 * Computes deposit settlement on standby battery return or forfeiture.
 * - On forfeiture: entire deposit is retained by shop (refund = 0, applied to service = 0).
 * - On refund: rentalFee + damageDeduction are deducted from deposit first; remaining deposit
 *   can optionally be applied toward the service charge, and any leftover is refunded.
 */
export function calculateStandbySettlement(input: StandbySettlementInput): StandbySettlementResult {
    const depositAmount = roundPaise(Math.max(0, Number(input.depositAmount) || 0));
    const serviceCharge = roundPaise(Math.max(0, Number(input.serviceCharge) || 0));
    // A forfeited deposit replaces rental and damage charges.
    const rentalFeeCharged = input.forfeitDeposit ? 0 : roundPaise(Math.max(0, Number(input.rentalFee) || 0));
    const damageDeduction = input.forfeitDeposit ? 0 : roundPaise(Math.max(0, Number(input.damageDeduction) || 0));

    if (input.forfeitDeposit) {
        return {
            depositAmount,
            rentalFeeCharged,
            damageDeduction,
            depositAppliedToService: 0,
            depositRefundedAmount: 0,
            forfeitedAmount: depositAmount,
            totalCharges: serviceCharge,
            standbyBalanceDue: 0,
            netCustomerBalance: serviceCharge,
        };
    }

    const deductionsFromDeposit = Math.min(depositAmount, rentalFeeCharged + damageDeduction);
    const remainingAfterDeductions = roundPaise(Math.max(0, depositAmount - deductionsFromDeposit));
    const depositAppliedToService = input.applyDepositToService
        ? Math.min(remainingAfterDeductions, serviceCharge)
        : 0;
    const depositRefundedAmount = roundPaise(Math.max(0, remainingAfterDeductions - depositAppliedToService));

    // Charges not covered by deposit deductions or applied deposit
    const totalCharges = serviceCharge + rentalFeeCharged + damageDeduction;
    const netCustomerBalance = roundPaise(totalCharges - depositAmount + depositRefundedAmount);

    return {
        depositAmount,
        rentalFeeCharged,
        damageDeduction,
        depositAppliedToService,
        depositRefundedAmount,
        forfeitedAmount: 0,
        totalCharges,
        standbyBalanceDue: roundPaise(rentalFeeCharged + damageDeduction - deductionsFromDeposit),
        netCustomerBalance,
    };
}

/** Returns true if a job has an unreturned standby loaner whose expected return date is before today. */
export function isStandbyLoanerOverdue(job: ServiceJob, now: Date = new Date()): boolean {
    if (!hasActiveLoaner(job)) return false;
    const dueStr = job.standbyLoaner?.expectedReturnDate || job.estimatedCompletionDate;
    if (!dueStr) return false;
    const dueDay = toLocalDayStart(dueStr);
    const today = toLocalDayStart(now);
    if (dueDay === null || today === null) return false;
    return dueDay < today;
}

/** Returns true if an active (non-Delivered) service job has passed its estimated completion date. */
export function isServiceJobOverdue(job: ServiceJob, now: Date = new Date()): boolean {
    if (job.status === ServiceJobStatus.DELIVERED) return false;
    if (!job.estimatedCompletionDate) return false;
    const dueDay = toLocalDayStart(job.estimatedCompletionDate);
    const today = toLocalDayStart(now);
    if (dueDay === null || today === null) return false;
    return dueDay < today;
}

/**
 * Generates overdue notification entries for:
 * 1. Unreturned standby batteries past their expected return date.
 * 2. Active service jobs past their estimated completion date (when not already covered by a loaner overdue alert).
 */
export function buildOverdueServiceNotifications(
    serviceJobs: ServiceJob[],
    now: Date = new Date()
): Omit<AppNotification, 'id'>[] {
    const today = toLocalDayStart(now);
    if (today === null) return [];

    const alerts: Omit<AppNotification, 'id'>[] = [];
    const isoNow = now.toISOString();

    for (const job of serviceJobs) {
        if (isStandbyLoanerOverdue(job, now)) {
            const dueStr = job.standbyLoaner?.expectedReturnDate || job.estimatedCompletionDate || '';
            const dueDay = toLocalDayStart(dueStr) ?? today;
            const daysOverdue = Math.max(1, Math.round((today - dueDay) / MS_PER_DAY));
            const unitDesc = job.standbyLoaner
                ? `${job.standbyLoaner.label} (SN: ${job.standbyLoaner.serialNumber})`
                : (job.loanerItemDetails || 'Standby battery');

            alerts.push({
                date: isoNow,
                type: 'overdue',
                title: `Overdue Standby: ${job.customerName}`,
                message: `${unitDesc} on ${job.id} is ${daysOverdue} day(s) past due`,
                read: false,
                linkPage: 'Charging Services',
                referenceId: `loaner-overdue-${job.id}`,
            });
            continue;
        }

        if (isServiceJobOverdue(job, now)) {
            const dueDay = toLocalDayStart(job.estimatedCompletionDate!) ?? today;
            const daysOverdue = Math.max(1, Math.round((today - dueDay) / MS_PER_DAY));
            alerts.push({
                date: isoNow,
                type: 'overdue',
                title: `Overdue Service Job: ${job.customerName}`,
                message: `Job ${job.id} is ${daysOverdue} day(s) past estimated completion`,
                read: false,
                linkPage: 'Charging Services',
                referenceId: `job-overdue-${job.id}`,
            });
        }
    }

    return alerts;
}
