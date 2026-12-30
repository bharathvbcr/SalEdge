import { ServiceJob } from '../types.ts';

export type DeliveryGuardResult =
    | { allowed: true; reason: 'ready' }
    | { allowed: false; reason: 'missing_charge' | 'loaner_unreturned' };

/**
 * Returns true when chargeAmount is a finite number >= 0 (including ₹0 warranty jobs).
 * Rejects undefined, null, NaN, Infinity, negative numbers, and non-numeric values.
 */
export function hasChargeAmount(chargeAmount: unknown): chargeAmount is number {
    return typeof chargeAmount === 'number' && Number.isFinite(chargeAmount) && chargeAmount >= 0;
}

/**
 * Returns true when a standby/loaner battery was issued and has not yet been marked Returned.
 */
export function needsLoanerReturn(
    job: Pick<ServiceJob, 'loanerItemDetails' | 'loanerStatus' | 'standbyLoaner'>
): boolean {
    if (job.standbyLoaner) {
        return !job.standbyLoaner.returnedDate && job.loanerStatus !== 'Returned';
    }
    return Boolean(job.loanerItemDetails?.trim()) && job.loanerStatus !== 'Returned';
}

/**
 * Evaluates all guards required before transitioning a service job to Delivered.
 */
export function evaluateDeliveryGuards(
    job: Pick<ServiceJob, 'chargeAmount' | 'loanerItemDetails' | 'loanerStatus' | 'standbyLoaner'>
): DeliveryGuardResult {
    if (!hasChargeAmount(job.chargeAmount)) {
        return { allowed: false, reason: 'missing_charge' };
    }
    if (needsLoanerReturn(job)) {
        return { allowed: false, reason: 'loaner_unreturned' };
    }
    return { allowed: true, reason: 'ready' };
}
