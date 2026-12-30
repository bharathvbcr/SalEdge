import { Transaction, Purchase } from '../types.js';
import { roundPaise, splitTaxAmount } from '../indianGST.js';
import { isFinalizedSaleTransaction } from './transactionStatus.js';

export type Gstr3bSummary = {
    outwardTaxable: number;
    outwardTax: number;
    outwardCgst: number;
    outwardSgst: number;
    outwardIgst: number;
    inputTaxCredit: number;
    itcCgst: number;
    itcSgst: number;
    itcIgst: number;
    netTaxPayable: number;
    exemptSupplies: number;
    nilRatedSupplies: number;
};

export function computeGstr3b(
    transactions: Transaction[],
    purchases: Purchase[]
): Gstr3bSummary {
    // Quotations never become supplies; Returns (credit notes) NET against
    // outward taxable supplies instead of being dropped entirely — dropping
    // them overstates the filed liability by the credit-note amount.
    const billable = transactions.filter(t => isFinalizedSaleTransaction(t));

    let outwardTaxable = 0;
    let outwardTax = 0;
    let outwardCgst = 0;
    let outwardSgst = 0;
    let outwardIgst = 0;

    billable.forEach(t => {
        const direction = t.type === 'Return' ? -1 : 1;
        const taxable = t.total - t.taxAmount;
        outwardTaxable += direction * taxable;
        outwardTax += direction * t.taxAmount;
        // Prefer the reconciled splits stored on the transaction at save time;
        // fall back to paise-exact derivation for legacy records.
        if (t.isInterstate) {
            outwardIgst += direction * (t.totalIgst ?? t.taxAmount);
        } else if (t.totalCgst != null && t.totalSgst != null) {
            outwardCgst += direction * t.totalCgst;
            outwardSgst += direction * t.totalSgst;
        } else {
            const split = splitTaxAmount(direction * t.taxAmount, false);
            outwardCgst += split.cgst;
            outwardSgst += split.sgst;
        }
    });

    const receivedPurchases = purchases.filter(p => p.status === 'Received');
    let inputTaxCredit = 0;
    let itcCgst = 0;
    let itcSgst = 0;
    let itcIgst = 0;

    receivedPurchases.forEach(p => {
        // Use the per-item tax captured at purchase entry (each item carries
        // its own HSN rate) instead of back-calculating every bill at one
        // global rate.
        p.items.forEach(item => {
            const tax = item.taxAmount ?? 0;
            inputTaxCredit += tax;
            const split = splitTaxAmount(tax, false);
            itcCgst += split.cgst;
            itcSgst += split.sgst;
        });
    });

    // True net position: negative means excess ITC carried forward, which
    // Math.max(0, …) previously masked as a zero payable.
    const netTaxPayable = roundPaise(outwardTax - inputTaxCredit);

    return {
        outwardTaxable: roundPaise(outwardTaxable),
        outwardTax: roundPaise(outwardTax),
        outwardCgst: roundPaise(outwardCgst),
        outwardSgst: roundPaise(outwardSgst),
        outwardIgst: roundPaise(outwardIgst),
        inputTaxCredit: roundPaise(inputTaxCredit),
        itcCgst: roundPaise(itcCgst),
        itcSgst: roundPaise(itcSgst),
        itcIgst: roundPaise(itcIgst),
        netTaxPayable,
        exemptSupplies: 0,
        nilRatedSupplies: 0,
    };
}
