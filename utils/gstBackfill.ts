import { Firm, LineTaxBreakdown, ProductType, Transaction, TransactionTaxBucket } from '../types.js';
import { DEFAULT_BATTERY_HSN, getGstRateForHsn, roundPaise, splitTaxAmount } from '../indianGST.js';
import { aggregateTaxBuckets, computeReconciledLineBreakdowns, LineAllocationInput } from './salePricing.js';

export interface ResolvedTransactionTaxLine {
    hsnCode: string;
    description: string;
    qty: number;
    isBuyback: boolean;
    isAdditionalCharge: boolean;
    gstRate: number;
    taxableValue: number;
    cgstAmount: number;
    sgstAmount: number;
    igstAmount: number;
    lineTotal: number;
}

function hasPersistedItemTax(item: Transaction['items'][number]): boolean {
    return (
        item.taxableValue != null &&
        item.gstRate != null &&
        item.cgstAmount != null &&
        item.sgstAmount != null &&
        item.igstAmount != null &&
        item.lineTotal != null
    );
}

function hasNonZeroAdditionalCharge(t: Transaction): boolean {
    return !!(t.additionalCharges && Math.abs(Number(t.additionalCharges.amount) || 0) > 0);
}

function hasPersistedChargeTax(charge: NonNullable<Transaction['additionalCharges']>): boolean {
    return (
        charge.taxableValue != null &&
        charge.gstRate != null &&
        charge.cgstAmount != null &&
        charge.sgstAmount != null &&
        charge.igstAmount != null &&
        charge.lineTotal != null
    );
}

/**
 * True when a transaction already has canonical per-line GST breakdowns
 * persisted on every item (and non-zero additionalCharges) plus taxBuckets.
 */
export function hasPersistedTaxLines(t: Transaction): boolean {
    const itemsOk = t.items.every(hasPersistedItemTax);
    if (!itemsOk) return false;

    const hasCharge = hasNonZeroAdditionalCharge(t);
    if (hasCharge && !hasPersistedChargeTax(t.additionalCharges!)) {
        return false;
    }

    if ((t.items.length > 0 || hasCharge) && t.taxBuckets == null) {
        return false;
    }

    return true;
}

export function needsTaxLineBackfill(transactions: Transaction[]): boolean {
    return transactions.some(t => !hasPersistedTaxLines(t));
}

function resolveTargetTaxSplit(t: Transaction): { targetTax: number; cgst: number; sgst: number; igst: number } {
    if (t.taxRegime !== 'Regular') {
        return { targetTax: 0, cgst: 0, sgst: 0, igst: 0 };
    }
    const targetTax = roundPaise(t.taxAmount);
    if (t.isInterstate) {
        return { targetTax, cgst: 0, sgst: 0, igst: roundPaise(t.totalIgst ?? targetTax) };
    }
    if (t.totalCgst != null && t.totalSgst != null) {
        return { targetTax, cgst: roundPaise(t.totalCgst), sgst: roundPaise(t.totalSgst), igst: 0 };
    }
    const split = splitTaxAmount(targetTax, false);
    return { targetTax, cgst: split.cgst, sgst: split.sgst, igst: split.igst };
}

/**
 * Populate missing per-line tax breakdowns on a legacy transaction without
 * ever modifying its stored `total` or `taxAmount`. Idempotent: returns the
 * original object reference when already backfilled.
 */
export function backfillTransactionTaxLines(
    t: Transaction,
    productTypes: ProductType[],
    firms: Firm[],
    fallbackGstRateOverride?: number,
): Transaction {
    if (hasPersistedTaxLines(t)) {
        return t;
    }

    const firm = firms.find(f => f.id === t.firmId);
    const firmFallbackRate = fallbackGstRateOverride ?? firm?.financials.gstRate ?? 18;
    const isInterstate = !!t.isInterstate;
    const targetTotal = roundPaise(t.total);
    const { targetTax, cgst, sgst, igst } = resolveTargetTaxSplit(t);

    const allocationInputs: LineAllocationInput[] = t.items.map(item => {
        const productType = productTypes.find(pt => `${pt.brandName} ${pt.name}` === item.name);
        const explicitHsn = item.hsnCode || productType?.hsnCode;
        const resolvedHsn = explicitHsn || (item.isBuyback ? undefined : DEFAULT_BATTERY_HSN);
        const rate = t.taxRegime === 'Regular'
            ? (item.gstRate ?? getGstRateForHsn(explicitHsn) ?? firmFallbackRate)
            : 0;
        const itemGross = item.price * item.quantity;
        const itemDiscount = item.discount
            ? (item.discount.type === 'percentage'
                ? itemGross * (item.discount.value / 100)
                : item.discount.value * item.quantity)
            : 0;
        return {
            rawNet: itemGross - itemDiscount,
            rate,
            hsnCode: resolvedHsn,
        };
    });

    const hasCharge = hasNonZeroAdditionalCharge(t);
    if (hasCharge) {
        const charge = t.additionalCharges!;
        const explicitChargeHsn = charge.hsnCode;
        const chargeRate = t.taxRegime === 'Regular'
            ? (charge.gstRate ?? getGstRateForHsn(explicitChargeHsn) ?? firmFallbackRate)
            : 0;
        allocationInputs.push({
            rawNet: Number(charge.amount) || 0,
            rate: chargeRate,
            hsnCode: explicitChargeHsn,
        });
    }

    if (allocationInputs.length === 0) {
        const fallbackBucketRate = t.taxRegime === 'Regular' ? firmFallbackRate : 0;
        const taxBuckets: TransactionTaxBucket[] = targetTotal !== 0
            ? [{
                rate: fallbackBucketRate,
                taxableValue: roundPaise(targetTotal - targetTax),
                cgstAmount: cgst,
                sgstAmount: sgst,
                igstAmount: igst,
                taxAmount: targetTax,
                lineTotal: targetTotal,
            }]
            : [];
        return {
            ...t,
            taxBuckets,
        };
    }

    const { breakdowns, taxBuckets } = computeReconciledLineBreakdowns({
        lines: allocationInputs,
        targetTotal,
        targetTaxAmount: targetTax,
        targetCgst: cgst,
        targetSgst: sgst,
        targetIgst: igst,
        taxRegime: t.taxRegime,
        isInterstate,
    });

    const updatedItems = t.items.map((item, idx) => {
        const b = breakdowns[idx];
        return {
            ...item,
            hsnCode: item.hsnCode ?? b.hsnCode,
            gstRate: b.gstRate,
            cgstRate: b.cgstRate,
            sgstRate: b.sgstRate,
            igstRate: b.igstRate,
            taxableValue: b.taxableValue,
            cgstAmount: b.cgstAmount,
            sgstAmount: b.sgstAmount,
            igstAmount: b.igstAmount,
            lineTotal: b.lineTotal,
        };
    });

    const chargeBreakdown = hasCharge ? breakdowns[t.items.length] : undefined;
    const updatedAdditionalCharges = chargeBreakdown && t.additionalCharges
        ? {
            ...t.additionalCharges,
            hsnCode: t.additionalCharges.hsnCode ?? chargeBreakdown.hsnCode,
            gstRate: chargeBreakdown.gstRate,
            taxableValue: chargeBreakdown.taxableValue,
            cgstAmount: chargeBreakdown.cgstAmount,
            sgstAmount: chargeBreakdown.sgstAmount,
            igstAmount: chargeBreakdown.igstAmount,
            lineTotal: chargeBreakdown.lineTotal,
        }
        : t.additionalCharges;

    return {
        ...t,
        items: updatedItems,
        additionalCharges: updatedAdditionalCharges,
        taxBuckets,
    };
}

/**
 * One-time idempotent backfill across all transactions. Returns the original
 * array reference when every transaction already has persisted per-line fields.
 */
export function backfillTransactionsTaxLines(
    transactions: Transaction[],
    productTypes: ProductType[],
    firms: Firm[],
): Transaction[] {
    if (!needsTaxLineBackfill(transactions)) {
        return transactions;
    }
    return transactions.map(t => backfillTransactionTaxLines(t, productTypes, firms));
}

/**
 * Read canonical per-line tax breakdowns and per-rate buckets for reporting.
 * When persisted fields exist, reads them directly so historical returns remain
 * immutable even if statutory HSN rates change in the future. Falls back to
 * on-the-fly reconciliation only for legacy unbackfilled snapshots.
 */
export function resolveTransactionTaxLines(
    t: Transaction,
    productTypes: ProductType[],
    fallbackGstRate: number,
): {
    lines: ResolvedTransactionTaxLine[];
    taxBuckets: TransactionTaxBucket[];
} {
    const resolvedTx = hasPersistedTaxLines(t)
        ? t
        : backfillTransactionTaxLines(t, productTypes, [], fallbackGstRate);

    const lines: ResolvedTransactionTaxLine[] = [];
    const breakdownsForBuckets: LineTaxBreakdown[] = [];

    for (const item of resolvedTx.items) {
        const productType = productTypes.find(pt => `${pt.brandName} ${pt.name}` === item.name);
        const hsnCode = item.hsnCode || productType?.hsnCode || DEFAULT_BATTERY_HSN;
        const gstRate = item.gstRate ?? 0;
        const taxableValue = roundPaise(item.taxableValue ?? 0);
        const cgstAmount = roundPaise(item.cgstAmount ?? 0);
        const sgstAmount = roundPaise(item.sgstAmount ?? 0);
        const igstAmount = roundPaise(item.igstAmount ?? 0);
        const lineTotal = roundPaise(item.lineTotal ?? (taxableValue + cgstAmount + sgstAmount + igstAmount));

        lines.push({
            hsnCode,
            description: item.name,
            qty: item.isBuyback ? 0 : item.quantity,
            isBuyback: !!item.isBuyback,
            isAdditionalCharge: false,
            gstRate,
            taxableValue,
            cgstAmount,
            sgstAmount,
            igstAmount,
            lineTotal,
        });

        breakdownsForBuckets.push({
            hsnCode,
            gstRate,
            cgstRate: item.cgstRate ?? (resolvedTx.isInterstate ? 0 : roundPaise(gstRate / 2)),
            sgstRate: item.sgstRate ?? (resolvedTx.isInterstate ? 0 : roundPaise(gstRate / 2)),
            igstRate: item.igstRate ?? (resolvedTx.isInterstate ? gstRate : 0),
            taxableValue,
            cgstAmount,
            sgstAmount,
            igstAmount,
            lineTotal,
        });
    }

    if (hasNonZeroAdditionalCharge(resolvedTx)) {
        const charge = resolvedTx.additionalCharges!;
        const hsnCode = charge.hsnCode || '9985';
        const gstRate = charge.gstRate ?? 0;
        const taxableValue = roundPaise(charge.taxableValue ?? 0);
        const cgstAmount = roundPaise(charge.cgstAmount ?? 0);
        const sgstAmount = roundPaise(charge.sgstAmount ?? 0);
        const igstAmount = roundPaise(charge.igstAmount ?? 0);
        const lineTotal = roundPaise(charge.lineTotal ?? (taxableValue + cgstAmount + sgstAmount + igstAmount));

        lines.push({
            hsnCode,
            description: charge.description || 'Service / Additional Charges',
            qty: 1,
            isBuyback: false,
            isAdditionalCharge: true,
            gstRate,
            taxableValue,
            cgstAmount,
            sgstAmount,
            igstAmount,
            lineTotal,
        });

        breakdownsForBuckets.push({
            hsnCode,
            gstRate,
            cgstRate: resolvedTx.isInterstate ? 0 : roundPaise(gstRate / 2),
            sgstRate: resolvedTx.isInterstate ? 0 : roundPaise(gstRate / 2),
            igstRate: resolvedTx.isInterstate ? gstRate : 0,
            taxableValue,
            cgstAmount,
            sgstAmount,
            igstAmount,
            lineTotal,
        });
    }

    const taxBuckets = resolvedTx.taxBuckets && resolvedTx.taxBuckets.length > 0
        ? resolvedTx.taxBuckets
        : aggregateTaxBuckets(breakdownsForBuckets);

    return { lines, taxBuckets };
}
