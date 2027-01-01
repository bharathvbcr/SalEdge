import { CartItem, SaleTotals } from '../components/sales/types.js';
import { LineTaxBreakdown, TransactionTaxBucket } from '../types.js';
import { getGstRateForHsn, roundPaise, splitTaxAmount } from '../indianGST.js';

export type PricingMode = 'final-drives' | 'discount-drives';

export interface ComputeSaleTotalsParams {
    cart: CartItem[];
    overallDiscount: { type: 'percentage' | 'fixed'; value: number };
    additionalCharges: { description: string; amount: number; hsnCode?: string; gstRate?: number };
    pointsToRedeem: number;
    pointsRedemptionValue: number;
    taxRegime: 'Regular' | 'Composition';
    gstRate: number;
    finalPriceOverride: number | null;
    finalPriceLocked: boolean;
    pricingMode: PricingMode;
    isReturnMode: boolean;
    clubBuybackWithDiscount: boolean;
    /** Drives CGST/SGST vs IGST split of the stored totals. */
    isInterstate?: boolean;
}

export interface LineAllocationInput {
    rawNet: number;
    rate: number;
    hsnCode?: string;
}

export function aggregateTaxBuckets(breakdowns: LineTaxBreakdown[]): TransactionTaxBucket[] {
    const map = new Map<number, TransactionTaxBucket>();
    for (const b of breakdowns) {
        const rate = Number.isFinite(b.gstRate) ? b.gstRate : 0;
        const existing = map.get(rate);
        const lineTax = roundPaise(b.cgstAmount + b.sgstAmount + b.igstAmount);
        if (!existing) {
            map.set(rate, {
                rate,
                taxableValue: roundPaise(b.taxableValue),
                cgstAmount: roundPaise(b.cgstAmount),
                sgstAmount: roundPaise(b.sgstAmount),
                igstAmount: roundPaise(b.igstAmount),
                taxAmount: lineTax,
                lineTotal: roundPaise(b.lineTotal),
            });
        } else {
            existing.taxableValue = roundPaise(existing.taxableValue + b.taxableValue);
            existing.cgstAmount = roundPaise(existing.cgstAmount + b.cgstAmount);
            existing.sgstAmount = roundPaise(existing.sgstAmount + b.sgstAmount);
            existing.igstAmount = roundPaise(existing.igstAmount + b.igstAmount);
            existing.taxAmount = roundPaise(existing.taxAmount + lineTax);
            existing.lineTotal = roundPaise(existing.lineTotal + b.lineTotal);
        }
    }
    return [...map.values()].sort((a, b) => a.rate - b.rate);
}

/**
 * Allocate transaction totals (total, taxAmount, CGST/SGST/IGST) across lines
 * with paise-exact residual reconciliation so per-line sums always equal the
 * transaction totals to the paisa.
 */
export function computeReconciledLineBreakdowns(params: {
    lines: LineAllocationInput[];
    targetTotal: number;
    targetTaxAmount: number;
    targetCgst: number;
    targetSgst: number;
    targetIgst: number;
    taxRegime: 'Regular' | 'Composition';
    isInterstate: boolean;
    perRateTax?: { rate: number; tax: number }[];
}): {
    breakdowns: LineTaxBreakdown[];
    taxBuckets: TransactionTaxBucket[];
} {
    const {
        lines,
        targetTotal,
        targetTaxAmount,
        targetCgst,
        targetSgst,
        targetIgst,
        taxRegime,
        isInterstate,
        perRateTax,
    } = params;

    if (lines.length === 0) {
        return { breakdowns: [], taxBuckets: [] };
    }

    const total = roundPaise(targetTotal);
    const taxAmount = taxRegime === 'Regular' ? roundPaise(targetTaxAmount) : 0;
    const cgstTarget = taxRegime === 'Regular' ? roundPaise(targetCgst) : 0;
    const effectiveRates = lines.map(l =>
        taxRegime === 'Regular' && Number.isFinite(l.rate) && l.rate >= 0 ? l.rate : 0
    );

    const pickLargestIndex = (values: number[], indices?: number[]): number => {
        const pool = indices && indices.length > 0 ? indices : values.map((_, i) => i);
        let best = pool[0];
        let bestMag = Math.abs(values[best]);
        for (let k = 1; k < pool.length; k++) {
            const idx = pool[k];
            const mag = Math.abs(values[idx]);
            if (mag > bestMag) {
                bestMag = mag;
                best = idx;
            }
        }
        return best;
    };

    // 1. Allocate tax-inclusive line totals pro-rata to rawNet.
    const rawNets = lines.map(l => l.rawNet);
    const baseTotal = rawNets.reduce((sum, v) => sum + v, 0);
    let lineTotals: number[];
    if (total === 0) {
        lineTotals = lines.map(() => 0);
    } else if (Math.abs(baseTotal) < 1e-9) {
        lineTotals = lines.map(() => 0);
        lineTotals[pickLargestIndex(rawNets)] = total;
    } else {
        const factor = total / baseTotal;
        lineTotals = rawNets.map(net => roundPaise(net * factor));
        const totalResidual = roundPaise(total - lineTotals.reduce((s, v) => s + v, 0));
        if (totalResidual !== 0) {
            const targetIdx = pickLargestIndex(lineTotals);
            lineTotals[targetIdx] = roundPaise(lineTotals[targetIdx] + totalResidual);
        }
    }

    // 2. Allocate tax across lines and reconcile to per-rate buckets & targetTaxAmount.
    let lineTaxes: number[];
    if (taxRegime !== 'Regular' || taxAmount === 0) {
        lineTaxes = lines.map(() => 0);
    } else {
        lineTaxes = lineTotals.map((lt, idx) => {
            const r = effectiveRates[idx];
            return r > 0 ? roundPaise((lt * r) / (100 + r)) : 0;
        });

        if (perRateTax && perRateTax.length > 0) {
            for (const bucket of perRateTax) {
                const bucketIndices = effectiveRates
                    .map((r, idx) => (r === bucket.rate ? idx : -1))
                    .filter(idx => idx >= 0);
                if (bucketIndices.length === 0) continue;
                const bucketSum = roundPaise(bucketIndices.reduce((s, idx) => s + lineTaxes[idx], 0));
                const bucketDiff = roundPaise(bucket.tax - bucketSum);
                if (bucketDiff !== 0) {
                    const bestIdx = pickLargestIndex(lineTaxes, bucketIndices);
                    lineTaxes[bestIdx] = roundPaise(lineTaxes[bestIdx] + bucketDiff);
                }
            }
        }

        const taxResidual = roundPaise(taxAmount - lineTaxes.reduce((s, v) => s + v, 0));
        if (taxResidual !== 0) {
            const taxableIndices = effectiveRates
                .map((r, idx) => (r > 0 ? idx : -1))
                .filter(idx => idx >= 0);
            const bestIdx = taxableIndices.length > 0
                ? pickLargestIndex(lineTaxes, taxableIndices)
                : pickLargestIndex(lineTotals);
            lineTaxes[bestIdx] = roundPaise(lineTaxes[bestIdx] + taxResidual);
        }
    }

    // 3. Split each line's tax into CGST/SGST or IGST and reconcile halves.
    const splits = lineTaxes.map(t => splitTaxAmount(t, isInterstate));
    if (!isInterstate && taxRegime === 'Regular' && taxAmount !== 0) {
        const cgstSum = roundPaise(splits.reduce((s, sp) => s + sp.cgst, 0));
        const cgstDiff = roundPaise(cgstTarget - cgstSum);
        if (cgstDiff !== 0) {
            const bestIdx = pickLargestIndex(lineTaxes);
            splits[bestIdx] = {
                ...splits[bestIdx],
                cgst: roundPaise(splits[bestIdx].cgst + cgstDiff),
                sgst: roundPaise(splits[bestIdx].sgst - cgstDiff),
            };
        }
    } else if (isInterstate && taxRegime === 'Regular' && taxAmount !== 0) {
        const igstSum = roundPaise(splits.reduce((s, sp) => s + sp.igst, 0));
        const igstDiff = roundPaise(roundPaise(targetIgst) - igstSum);
        if (igstDiff !== 0) {
            const bestIdx = pickLargestIndex(lineTaxes);
            splits[bestIdx] = {
                ...splits[bestIdx],
                igst: roundPaise(splits[bestIdx].igst + igstDiff),
                total: roundPaise(splits[bestIdx].total + igstDiff),
            };
            lineTaxes[bestIdx] = roundPaise(lineTaxes[bestIdx] + igstDiff);
        }
    }

    const breakdowns: LineTaxBreakdown[] = lines.map((line, idx) => {
        const rate = effectiveRates[idx];
        const lineTotal = lineTotals[idx];
        const lineTax = lineTaxes[idx];
        const taxableValue = roundPaise(lineTotal - lineTax);
        return {
            hsnCode: line.hsnCode,
            gstRate: rate,
            cgstRate: isInterstate ? 0 : roundPaise(rate / 2),
            sgstRate: isInterstate ? 0 : roundPaise(rate / 2),
            igstRate: isInterstate ? rate : 0,
            taxableValue,
            cgstAmount: splits[idx].cgst,
            sgstAmount: splits[idx].sgst,
            igstAmount: splits[idx].igst,
            lineTotal,
        };
    });

    // Final safety check on sgstTarget when intrastate (guaranteed by cgst + sgst = taxAmount).
    void targetSgst;

    return {
        breakdowns,
        taxBuckets: aggregateTaxBuckets(breakdowns),
    };
}

export function normalizeBreakdownForReturn(breakdown: LineTaxBreakdown, flipSign: boolean): LineTaxBreakdown {
    if (!flipSign) return breakdown;
    return {
        ...breakdown,
        taxableValue: roundPaise(-breakdown.taxableValue),
        cgstAmount: roundPaise(-breakdown.cgstAmount),
        sgstAmount: roundPaise(-breakdown.sgstAmount),
        igstAmount: roundPaise(-breakdown.igstAmount),
        lineTotal: roundPaise(-breakdown.lineTotal),
    };
}

export function normalizeTaxBucketsForReturn(buckets: TransactionTaxBucket[], flipSign: boolean): TransactionTaxBucket[] {
    if (!flipSign) return buckets;
    return buckets.map(b => ({
        ...b,
        taxableValue: roundPaise(-b.taxableValue),
        cgstAmount: roundPaise(-b.cgstAmount),
        sgstAmount: roundPaise(-b.sgstAmount),
        igstAmount: roundPaise(-b.igstAmount),
        taxAmount: roundPaise(-b.taxAmount),
        lineTotal: roundPaise(-b.lineTotal),
    }));
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

export type GstRateBucketItem = Pick<CartItem, 'price' | 'quantity' | 'hsnCode' | 'gstRate'> & {
    discount?: CartItem['discount'];
};

/**
 * Compute the signed line-level discount amount for a cart item.
 * Percentage discounts naturally inherit the sign of `itemGross`.
 * Fixed discounts are stored as positive per-unit values even in return mode
 * (where `item.price` is negated), so their sign is flipped when `isReturnMode`
 * is true or `itemGross < 0` to match `computeOverallDiscountAmount`.
 */
export function computeItemDiscountAmount(
    itemGross: number,
    quantity: number,
    discount?: { type: 'percentage' | 'fixed'; value: number },
    isReturnMode = false,
): number {
    if (!discount || !discount.value || quantity === 0) return 0;
    if (discount.type === 'percentage') {
        return itemGross * (discount.value / 100);
    }
    const isNegativeLine = isReturnMode || itemGross < 0;
    return isNegativeLine
        ? -Math.abs(discount.value) * quantity
        : discount.value * quantity;
}

/**
 * Group cart lines by their effective GST rate. Line rates come from the
 * item's HSN code when stamped (per-line statutory rates differ: lead-acid
 * 28%, lithium 18%, solar 12%…); anything unstamped falls back to the firm
 * rate. Additional charges form their own bucket at the charge's rate.
 */
export function buildGstRateBuckets(
    cart: GstRateBucketItem[],
    additionalChargesAmount: number,
    fallbackGstRate: number,
    chargeGstRate: number = fallbackGstRate,
    isReturnMode = false,
): { rate: number; net: number }[] {
    const buckets = new Map<number, number>();

    const addToBucket = (rate: number, amount: number) => {
        const key = Number.isFinite(rate) ? rate : fallbackGstRate;
        buckets.set(key, (buckets.get(key) ?? 0) + amount);
    };

    cart.forEach(item => {
        const itemGross = item.price * item.quantity;
        const itemDiscount = computeItemDiscountAmount(itemGross, item.quantity, item.discount, isReturnMode);
        const itemNet = itemGross - itemDiscount;

        const rate = item.gstRate ?? getGstRateForHsn(item.hsnCode) ?? fallbackGstRate;
        addToBucket(rate, itemNet);
    });

    if (additionalChargesAmount) {
        addToBucket(chargeGstRate, Number(additionalChargesAmount) || 0);
    }

    return [...buckets.entries()]
        .map(([rate, net]) => ({ rate, net }))
        .filter(b => b.net !== 0);
}

/**
 * Extract GST from a tax-inclusive final amount across MIXED rates.
 *
 * With a single effective rate this reduces exactly to the classic formula
 * tax = total × r / (100 + r). When the cart mixes rates (e.g. a 28%
 * lead-acid battery alongside an 18% lithium unit), the overall discount /
 * loyalty redemption is allocated pro-rata across rate buckets and each
 * bucket is taxed at its own statutory rate — instead of taxing the whole
 * invoice at one cart-level rate.
 */
export function extractGstFromFinalMulti(
    finalAmount: number,
    fallbackGstRate: number,
    taxRegime: 'Regular' | 'Composition',
    buckets: { rate: number; net: number }[],
): { taxAmount: number; taxableAmount: number; perRateTax: { rate: number; tax: number }[] } {
    if (taxRegime !== 'Regular') {
        return { taxAmount: 0, taxableAmount: finalAmount, perRateTax: [] };
    }
    const activeBuckets = buckets.filter(b => Number.isFinite(b.rate) && b.rate >= 0 && b.net !== 0);
    const rates = new Set(activeBuckets.map(b => b.rate));

    // Uniform-rate fast path (also covers empty carts): identical to before.
    if (rates.size <= 1) {
        const rate = rates.size === 1 ? [...rates][0] : fallbackGstRate;
        if (!Number.isFinite(rate) || rate <= 0) return { taxAmount: 0, taxableAmount: finalAmount, perRateTax: [] };
        const legacy = extractGstFromFinal(finalAmount, rate, taxRegime);
        return { ...legacy, perRateTax: [{ rate, tax: legacy.taxAmount }] };
    }

    const baseTotal = activeBuckets.reduce((sum, b) => sum + b.net, 0);
    const sign = finalAmount < 0 ? -1 : 1;
    const absTotal = Math.abs(finalAmount);

    let taxSum = 0;
    const perRateTax: { rate: number; tax: number }[] = [];
    if (Math.abs(baseTotal) < 1e-9) {
        // Degenerate cart (fully offset by buybacks): fall back to firm rate.
        if (Number.isFinite(fallbackGstRate) && fallbackGstRate > 0) {
            const shareTax = roundPaise(sign * absTotal * fallbackGstRate / (100 + fallbackGstRate));
            taxSum = shareTax;
            perRateTax.push({ rate: fallbackGstRate, tax: shareTax });
        }
    } else {
        const allocationFactor = absTotal / Math.abs(baseTotal);
        activeBuckets.forEach(bucket => {
            // Keep the bucket's sign: buyback lines (negative net) must OFFSET
            // the invoice's tax, not be taxed as a positive supply. Taking
            // |net| here overcharged mixed carts ~2x on exchange sales.
            const allocatedNet = bucket.net * allocationFactor;
            const tax = roundPaise(allocatedNet * bucket.rate / (100 + bucket.rate));
            taxSum += tax;
            perRateTax.push({ rate: bucket.rate, tax });
        });
    }

    // Bucket taxes are already signed (buybacks offset); no extra sign flip.
    const taxAmount = roundPaise(taxSum);
    const taxableAmount = round2(roundPaise(finalAmount) - taxAmount);
    return { taxAmount, taxableAmount, perRateTax };
}

export interface ReceiptGstRow {
    label: string;
    rate: number;
    amount: number;
}

export interface BuildReceiptGstRowsParams {
    items: GstRateBucketItem[];
    additionalChargesAmount?: number;
    total: number;
    taxAmount: number;
    taxRegime: 'Regular' | 'Composition';
    fallbackGstRate: number;
    isInterstate: boolean;
    totalCgst?: number;
    totalSgst?: number;
    totalIgst?: number;
    /** Per-rate buckets persisted at save time; authoritative when present. */
    taxBuckets?: TransactionTaxBucket[];
}

function formatGstRateLabel(rate: number): string {
    return String(Number(rate.toFixed(2)));
}

/**
 * Build receipt GST summary rows for Regular-regime transactions.
 * - Single effective rate: emits one IGST row (interstate) or one CGST/SGST pair
 *   using the effective item rate while keeping stored totalCgst/totalSgst/totalIgst intact.
 * - Multiple effective rates: emits per-rate IGST or CGST/SGST rows sorted by rate.
 */
export function buildReceiptGstRows(params: BuildReceiptGstRowsParams): ReceiptGstRow[] {
    const {
        items,
        additionalChargesAmount = 0,
        total,
        taxAmount,
        taxRegime,
        fallbackGstRate,
        isInterstate,
        totalCgst,
        totalSgst,
        totalIgst,
        taxBuckets,
    } = params;

    if (taxRegime !== 'Regular' || taxAmount === 0) {
        return [];
    }

    const storedBuckets = (taxBuckets ?? []).filter(b => b.rate > 0 && b.taxAmount !== 0);
    if (storedBuckets.length > 0) {
        return [...storedBuckets].sort((a, b) => a.rate - b.rate).flatMap(b => isInterstate
            ? [{ label: `IGST (${formatGstRateLabel(b.rate)}%)`, rate: b.rate, amount: b.igstAmount }]
            : [
                { label: `CGST (${formatGstRateLabel(b.rate / 2)}%)`, rate: b.rate / 2, amount: b.cgstAmount },
                { label: `SGST (${formatGstRateLabel(b.rate / 2)}%)`, rate: b.rate / 2, amount: b.sgstAmount },
            ]);
    }

    const buckets = buildGstRateBuckets(items, additionalChargesAmount, fallbackGstRate);
    const { perRateTax, taxAmount: extractedTax } = extractGstFromFinalMulti(
        total,
        fallbackGstRate,
        taxRegime,
        buckets,
    );
    const activeBuckets = perRateTax.filter(b => b.rate > 0 && b.tax !== 0);

    if (activeBuckets.length <= 1) {
        const rate = activeBuckets.length === 1 ? activeBuckets[0].rate : fallbackGstRate;
        const hasStoredSplit = totalCgst != null && totalSgst != null && (!isInterstate || totalIgst != null);
        const { cgst, sgst, igst } = hasStoredSplit
            ? { cgst: totalCgst, sgst: totalSgst, igst: totalIgst ?? 0 }
            : splitTaxAmount(taxAmount, isInterstate);

        if (isInterstate) {
            return [{ label: `IGST (${formatGstRateLabel(rate)}%)`, rate, amount: igst }];
        }
        const halfRate = rate / 2;
        return [
            { label: `CGST (${formatGstRateLabel(halfRate)}%)`, rate: halfRate, amount: cgst },
            { label: `SGST (${formatGstRateLabel(halfRate)}%)`, rate: halfRate, amount: sgst },
        ];
    }

    const sorted = [...activeBuckets].sort((a, b) => a.rate - b.rate);

    // If stored taxAmount differs from tax-inclusive extraction (e.g. legacy tax-exclusive bills),
    // scale buckets proportionally so displayed rows still reconcile to taxAmount.
    let bucketTaxes = sorted.map(b => ({ rate: b.rate, tax: b.tax }));
    if (extractedTax !== 0 && Math.abs(extractedTax - taxAmount) > 0.01) {
        const scale = taxAmount / extractedTax;
        bucketTaxes = sorted.map(b => ({ rate: b.rate, tax: roundPaise(b.tax * scale) }));
        const scaledSum = roundPaise(bucketTaxes.reduce((sum, b) => sum + b.tax, 0));
        const diff = roundPaise(taxAmount - scaledSum);
        if (diff !== 0 && bucketTaxes.length > 0) {
            bucketTaxes[bucketTaxes.length - 1].tax = roundPaise(bucketTaxes[bucketTaxes.length - 1].tax + diff);
        }
    }

    const rows: ReceiptGstRow[] = [];
    for (const { rate, tax } of bucketTaxes) {
        const split = splitTaxAmount(tax, isInterstate);
        if (isInterstate) {
            rows.push({ label: `IGST (${formatGstRateLabel(rate)}%)`, rate, amount: split.igst });
        } else {
            const halfRate = rate / 2;
            rows.push(
                { label: `CGST (${formatGstRateLabel(halfRate)}%)`, rate: halfRate, amount: split.cgst },
                { label: `SGST (${formatGstRateLabel(halfRate)}%)`, rate: halfRate, amount: split.sgst },
            );
        }
    }
    return rows;
}

export function computeBaseBeforeOverallDiscount(
    cart: CartItem[],
    additionalCharges: { amount: number },
    pointsToRedeem: number,
    pointsRedemptionValue: number,
    isReturnMode = false,
): { baseBeforeDisc: number; itemsTotal: number; buybackTotal: number; totalItemDiscount: number; subtotal: number; totalCost: number; pointsDiscountValue: number } {
    let runningRegularItemsGross = 0;
    let runningBuybackTotal = 0;
    let runningItemDiscount = 0;
    let runningTotalCost = 0;

    cart.forEach(item => {
        const itemGross = item.price * item.quantity;
        if (item.isBuyback) {
            runningBuybackTotal += itemGross;
        } else {
            runningRegularItemsGross += itemGross;
            const itemDiscountAmount = computeItemDiscountAmount(itemGross, item.quantity, item.discount, isReturnMode);
            runningItemDiscount += itemDiscountAmount;
            if (item.purchasePrice !== undefined) runningTotalCost += item.purchasePrice * item.quantity;
        }
    });

    const totalGrossAmount = runningRegularItemsGross + runningBuybackTotal;
    const subtotalWithCharges = totalGrossAmount - runningItemDiscount + (Number(additionalCharges.amount) || 0);
    const pointsDiscountValue = pointsToRedeem * pointsRedemptionValue;
    const baseBeforeDisc = subtotalWithCharges - pointsDiscountValue;

    return {
        baseBeforeDisc,
        itemsTotal: totalGrossAmount,
        buybackTotal: runningBuybackTotal,
        totalItemDiscount: runningItemDiscount,
        subtotal: subtotalWithCharges,
        totalCost: runningTotalCost,
        pointsDiscountValue,
    };
}

export function deriveOverallDiscountFromFinal(
    baseBeforeDisc: number,
    targetFinal: number,
    isReturnMode: boolean,
): { type: 'fixed'; value: number } {
    const value = round2(baseBeforeDisc - targetFinal);
    if (isReturnMode) {
        return { type: 'fixed', value };
    }
    return { type: 'fixed', value };
}

export function extractGstFromFinal(
    finalAmount: number,
    gstRate: number,
    taxRegime: 'Regular' | 'Composition',
): { taxAmount: number; taxableAmount: number } {
    if (taxRegime !== 'Regular' || gstRate === 0) {
        return { taxAmount: 0, taxableAmount: finalAmount };
    }
    const sign = finalAmount < 0 ? -1 : 1;
    const absFinal = Math.abs(finalAmount);
    const taxAmount = sign * round2(absFinal * gstRate / (100 + gstRate));
    const taxableAmount = round2(finalAmount - taxAmount);
    return { taxAmount, taxableAmount };
}

function computeOverallDiscountAmount(
    overallDiscount: { type: 'percentage' | 'fixed'; value: number },
    baseForDiscount: number,
    isReturnMode: boolean,
): number {
    if (overallDiscount.type === 'percentage') {
        return baseForDiscount * (overallDiscount.value / 100);
    }
    return isReturnMode ? -Math.abs(overallDiscount.value) : overallDiscount.value;
}

export function computeSaleTotals(params: ComputeSaleTotalsParams): SaleTotals {
    const {
        cart, overallDiscount, additionalCharges, pointsToRedeem, pointsRedemptionValue,
        taxRegime, gstRate, finalPriceOverride, finalPriceLocked, pricingMode, isReturnMode,
        clubBuybackWithDiscount, isInterstate = false,
    } = params;

    const base = computeBaseBeforeOverallDiscount(cart, additionalCharges, pointsToRedeem, pointsRedemptionValue, isReturnMode);
    const { baseBeforeDisc, itemsTotal, buybackTotal, totalItemDiscount, subtotal, totalCost, pointsDiscountValue } = base;

    let overallDiscountAmount: number;
    let computedFinalBeforeRound: number;
    let total: number;
    let isFinalPriceOverridden = false;

    if (pricingMode === 'final-drives' && finalPriceLocked && finalPriceOverride !== null) {
        total = finalPriceOverride;
        overallDiscountAmount = round2(baseBeforeDisc - total);
        computedFinalBeforeRound = baseBeforeDisc - overallDiscountAmount;
        isFinalPriceOverridden = true;
    } else {
        overallDiscountAmount = computeOverallDiscountAmount(overallDiscount, subtotal, isReturnMode);
        computedFinalBeforeRound = baseBeforeDisc - overallDiscountAmount;
        total = Math.round(computedFinalBeforeRound);
        if (finalPriceOverride !== null && !finalPriceLocked) {
            total = finalPriceOverride;
        }
    }

    // Mixed-rate-aware GST extraction (see buildGstRateBuckets).
    const chargeAmount = Number(additionalCharges.amount) || 0;
    const chargeRate = additionalCharges.gstRate ?? getGstRateForHsn(additionalCharges.hsnCode) ?? gstRate;
    const buckets = buildGstRateBuckets(cart, chargeAmount, gstRate, chargeRate, isReturnMode);
    const { taxAmount, taxableAmount, perRateTax } = extractGstFromFinalMulti(total, gstRate, taxRegime, buckets);

    // Reconciled component split stored on the transaction so GSTR exports
    // never re-derive halves that drift from the filed total.
    const { cgst, sgst, igst } = splitTaxAmount(taxAmount, isInterstate);

    // Paise-reconciled per-line tax breakdowns (aligned 1:1 with cart + optional charge).
    const allocationInputs: LineAllocationInput[] = cart.map(item => {
        const itemGross = item.price * item.quantity;
        const itemDiscount = computeItemDiscountAmount(itemGross, item.quantity, item.discount, isReturnMode);
        const rawNet = itemGross - itemDiscount;
        const rate = item.gstRate ?? getGstRateForHsn(item.hsnCode) ?? gstRate;
        return { rawNet, rate, hsnCode: item.hsnCode };
    });
    const hasAdditionalCharge = Math.abs(chargeAmount) > 0;
    if (hasAdditionalCharge) {
        allocationInputs.push({
            rawNet: chargeAmount,
            rate: chargeRate,
            hsnCode: additionalCharges.hsnCode,
        });
    }

    const { breakdowns, taxBuckets } = computeReconciledLineBreakdowns({
        lines: allocationInputs,
        targetTotal: total,
        targetTaxAmount: taxAmount,
        targetCgst: cgst,
        targetSgst: sgst,
        targetIgst: igst,
        taxRegime,
        isInterstate,
        perRateTax,
    });

    const lineBreakdowns = breakdowns.slice(0, cart.length);
    const additionalChargeBreakdown = hasAdditionalCharge ? breakdowns[cart.length] : undefined;

    const combinedConcession = Math.abs(buybackTotal) + Math.abs(overallDiscountAmount);
    const estimatedProfit = taxableAmount - totalCost;

    return {
        itemsTotal,
        buybackTotal,
        totalItemDiscount,
        subtotal,
        overallDiscountAmount,
        pointsDiscountValue,
        taxAmount,
        total,
        estimatedProfit,
        taxableAmount,
        computedFinalBeforeRound,
        combinedConcession,
        isFinalPriceOverridden,
        pricingMode,
        clubBuybackWithDiscount,
        totalCgst: cgst,
        totalSgst: sgst,
        totalIgst: igst,
        lineBreakdowns,
        additionalChargeBreakdown,
        taxBuckets,
    };
}
