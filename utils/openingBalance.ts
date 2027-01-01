import { PaymentVoucher } from '../types.js';
import { getVoucherUnallocatedAmount } from './voucherAllocations.js';

export function todayIso(): string {
    return new Date().toISOString().split('T')[0];
}

/** Form text to stored fields; blank, zero or unreadable amounts store nothing. */
export function openingBalanceFields(
    amount: string,
    date: string
): { openingBalance?: number; openingBalanceDate?: string } {
    const parsed = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(parsed) || parsed === 0) return { openingBalance: undefined, openingBalanceDate: undefined };
    return { openingBalance: parsed, openingBalanceDate: date || todayIso() };
}

/**
 * Opening amount still unpaid. It has no invoice to record payments on, so the
 * party's vouchers are what settles it.
 */
export function outstandingOpening(
    party: { id: string; openingBalance?: number },
    partyType: 'Customer' | 'Supplier',
    vouchers: PaymentVoucher[]
): number {
    const opening = party.openingBalance ?? 0;
    if (opening <= 0) return 0;
    const settles = partyType === 'Customer' ? 'Receipt' : 'Payment';
    const settled = vouchers
        .filter(v => v.partyType === partyType && v.partyId === party.id && v.type !== 'Contra')
        .reduce((sum, v) => {
            const effectiveAmount = v.type === settles ? getVoucherUnallocatedAmount(v) : v.amount;
            return sum + (v.type === settles ? effectiveAmount : -effectiveAmount);
        }, 0);
    return Math.max(0, Math.min(opening, Math.round((opening - settled) * 100) / 100));
}
