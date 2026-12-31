import { PaymentVoucher, Transaction } from '../types.ts';
import { isFinalizedSaleTransaction } from './transactionStatus.ts';

export interface LedgerEntry {
    date: string;
    description: string;
    debit: number;
    credit: number;
    balance: number;
    ref?: string;
}

/**
 * Canonical customer ledger behind the on-screen, printed, PDF and WhatsApp
 * statement. Only finalized bills count, so quotations never look like debt.
 */
export function buildCustomerStatement(
    transactions: Transaction[],
    paymentVouchers: PaymentVoucher[]
): LedgerEntry[] {
    const entries: Omit<LedgerEntry, 'balance'>[] = [];

    for (const t of transactions) {
        if (!isFinalizedSaleTransaction(t)) continue;
        const docNo = t.invoiceNumber || t.id;
        const isReturn = t.type === 'Return';
        entries.push({
            date: t.date,
            description: isReturn ? `Return/Credit Note #${docNo}` : `Invoice #${docNo}`,
            debit: isReturn ? 0 : t.total,
            credit: isReturn ? t.total : 0,
            ref: t.id,
        });
        // Money taken on a sale reduces the balance; money refunded on a return restores it.
        for (const p of t.payments ?? []) {
            const refSuffix = p.referenceNumber ? ` [Ref: ${p.referenceNumber}]` : '';
            entries.push({
                date: t.date,
                description: `${isReturn ? 'Refund' : 'Payment'} (${p.method}${refSuffix}) for #${docNo}`,
                debit: isReturn ? p.amount : 0,
                credit: isReturn ? 0 : p.amount,
                ref: t.id,
            });
        }
    }

    for (const v of paymentVouchers) {
        if (v.type !== 'Receipt' && v.type !== 'Payment') continue;
        const isReceipt = v.type === 'Receipt';
        entries.push({
            date: v.date,
            description: `${isReceipt ? 'Payment Received' : 'Refund Paid'} (${v.method}) - ${v.notes || ''}`,
            debit: isReceipt ? 0 : v.amount,
            credit: isReceipt ? v.amount : 0,
            ref: v.id,
        });
    }

    entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    let balance = 0;
    return entries.map(entry => {
        balance = Math.round((balance + entry.debit - entry.credit) * 100) / 100;
        return { ...entry, balance };
    });
}
