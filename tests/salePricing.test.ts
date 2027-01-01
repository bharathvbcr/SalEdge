import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    computeSaleTotals,
    computeBaseBeforeOverallDiscount,
    computeItemDiscountAmount,
    extractGstFromFinalMulti,
    buildGstRateBuckets,
    buildReceiptGstRows,
    extractGstFromFinal,
} from '../utils/salePricing.ts';
import { CartItem } from '../components/sales/types.ts';

function cartItem(partial: Partial<CartItem>): CartItem {
    return {
        itemId: 'x',
        name: 'Battery',
        quantity: 1,
        price: 1000,
        serialNumbers: ['SN1'],
        discount: { type: 'fixed', value: 0 },
        ...partial,
    };
}

describe('buildGstRateBuckets', () => {
    it('groups lines by their stamped HSN rate with firm-rate fallback', () => {
        const buckets = buildGstRateBuckets([
            cartItem({ itemId: 'a', hsnCode: '8507', gstRate: 28 }),
            cartItem({ itemId: 'b', hsnCode: '85076000', gstRate: 18 }),
            cartItem({ itemId: 'c' }), // no stamp → fallback
        ], 0, 18);
        assert.deepEqual(buckets.sort((a, b) => a.rate - b.rate), [
            { rate: 18, net: 2000 },
            { rate: 28, net: 1000 },
        ]);
    });

    it('applies line discounts before bucketing and adds charges at the firm rate', () => {
        const buckets = buildGstRateBuckets([
            cartItem({ itemId: 'a', gstRate: 28, price: 100, quantity: 2 }),
            // fixed discount value is per-unit: 50 − 10×1 = 40 net
            cartItem({ itemId: 'b', gstRate: 28, price: 50, quantity: 1, discount: { type: 'fixed', value: 10 } }),
        ], 25, 28);
        const net = buckets.find(b => b.rate === 28)!.net;
        assert.equal(net, 200 + 40 + 25);
    });

    it('flips fixed item discount signs in return mode and for negative line prices', () => {
        const explicitReturn = buildGstRateBuckets([
            cartItem({ itemId: 'a', gstRate: 28, price: -1000, quantity: 2, discount: { type: 'fixed', value: 200 } }),
            cartItem({ itemId: 'b', gstRate: 18, price: -500, quantity: 1, discount: { type: 'percentage', value: 10 } }),
        ], 0, 18, 18, true);
        assert.deepEqual(explicitReturn.sort((a, b) => a.rate - b.rate), [
            { rate: 18, net: -450 },
            { rate: 28, net: -1600 },
        ]);

        // Without passing isReturnMode (e.g. buildReceiptGstRows), negative itemGross still flips fixed discounts.
        const inferredReturn = buildGstRateBuckets([
            cartItem({ itemId: 'a', gstRate: 28, price: -1000, quantity: 2, discount: { type: 'fixed', value: 200 } }),
            cartItem({ itemId: 'b', gstRate: 18, price: -500, quantity: 1, discount: { type: 'percentage', value: 10 } }),
        ], 0, 18);
        assert.deepEqual(inferredReturn.sort((a, b) => a.rate - b.rate), [
            { rate: 18, net: -450 },
            { rate: 28, net: -1600 },
        ]);
    });
});

describe('computeItemDiscountAmount', () => {
    it('handles forward sales, return mode, already-negative discounts, and zero-priced return lines', () => {
        assert.equal(computeItemDiscountAmount(1000, 1, { type: 'fixed', value: 200 }, false), 200);
        assert.equal(computeItemDiscountAmount(-1000, 1, { type: 'fixed', value: 200 }, true), -200);
        assert.equal(computeItemDiscountAmount(-1000, 3, { type: 'fixed', value: 200 }, true), -600);
        // Never double-negate an already-negative fixed discount in return mode.
        assert.equal(computeItemDiscountAmount(-1000, 2, { type: 'fixed', value: -200 }, true), -400);
        // Zero-priced return line still uses the explicit isReturnMode flag.
        assert.equal(computeItemDiscountAmount(0, 1, { type: 'fixed', value: 50 }, true), -50);
        // Percentage discount inherits sign from itemGross.
        assert.equal(computeItemDiscountAmount(-1000, 1, { type: 'percentage', value: 15 }, true), -150);
        // Zero quantity or missing/zero discount returns 0 (never -0).
        assert.equal(Object.is(computeItemDiscountAmount(-1000, 0, { type: 'fixed', value: 200 }, true), 0), true);
        assert.equal(computeItemDiscountAmount(-1000, 1, undefined, true), 0);
    });
});

describe('extractGstFromFinalMulti', () => {
    it('uniform carts match the legacy single-rate formula EXACTLY', () => {
        const total = 32509;
        const legacy = extractGstFromFinal(total, 18, 'Regular');
        const multi = extractGstFromFinalMulti(total, 18, 'Regular', [
            { rate: 18, net: 27550 },
        ]);
        assert.equal(multi.taxAmount, legacy.taxAmount);
        assert.equal(multi.taxableAmount, legacy.taxableAmount);
    });

    it('mixed-rate carts tax each bucket at its own statutory rate (not one blended rate)', () => {
        // ₹12,800 final: ₹10,000 net @28% + ₹2,000 net @18% (price-inclusive).
        const buckets = [
            { rate: 28, net: 10000 },
            { rate: 18, net: 2000 },
        ];
        const total = 12000;
        const result = extractGstFromFinalMulti(total, 18, 'Regular', buckets);

        // No overall discount → allocation factor 1 → per-bucket inclusive tax.
        const expected28 = Math.round(10000 * 28 / 128 * 100) / 100;   // 2187.5
        const expected18 = Math.round(2000 * 18 / 118 * 100) / 100;    // 305.08...
        assert.equal(result.taxAmount, Math.round((expected28 + expected18) * 100) / 100);
        assert.ok(Math.abs(result.taxAmount + result.taxableAmount - total) < 0.02);

        // The old behaviour taxed everything at ONE rate — demonstrably different.
        const legacyWrong = extractGstFromFinal(total, 18, 'Regular').taxAmount;
        assert.notEqual(result.taxAmount, legacyWrong);
    });

    it('allocation shrinks each bucket proportionally when a discount applies', () => {
        const buckets = [
            { rate: 28, net: 10000 },
            { rate: 18, net: 2000 },
        ];
        const total = 11000; // ₹1,000 knocked off ₹12,000 base
        const result = extractGstFromFinalMulti(total, 18, 'Regular', buckets);
        const k = 11000 / 12000;
        const expected28 = Math.round((10000 * k * 28 / 128) * 100) / 100;
        const expected18 = Math.round((2000 * k * 18 / 118) * 100) / 100;
        assert.equal(result.perRateTax.find(p => p.rate === 28)!.tax, expected28);
        assert.equal(result.perRateTax.find(p => p.rate === 18)!.tax, expected18);
    });

    it('composition regime yields zero tax regardless of rates', () => {
        const r = extractGstFromFinalMulti(5000, 18, 'Composition', [{ rate: 28, net: 5000 }]);
        assert.equal(r.taxAmount, 0);
    });

    it('pure 0% exempt cart yields zero tax even with a 28% firm fallback', () => {
        const result = extractGstFromFinalMulti(5000, 28, 'Regular', [
            { rate: 0, net: 5000 },
        ]);
        assert.equal(result.taxAmount, 0);
        assert.equal(result.taxableAmount, 5000);
        assert.deepEqual(result.perRateTax, []);
    });

    it('mixed 0% and 18% cart taxes only the 18% bucket', () => {
        const result = extractGstFromFinalMulti(10000, 28, 'Regular', [
            { rate: 0, net: 5000 },
            { rate: 18, net: 5000 },
        ]);
        const expected18 = Math.round((5000 * 18 / 118) * 100) / 100; // 762.71
        assert.equal(result.taxAmount, expected18);
        assert.equal(result.taxableAmount, Math.round((10000 - expected18) * 100) / 100);
        assert.equal(result.perRateTax.find(p => p.rate === 0)!.tax, 0);
        assert.equal(result.perRateTax.find(p => p.rate === 18)!.tax, expected18);
    });

    it('three-slab 0% + 18% + 28% cart keeps 0% net in baseTotal without inflating allocationFactor', () => {
        const result = extractGstFromFinalMulti(15000, 28, 'Regular', [
            { rate: 0, net: 5000 },
            { rate: 18, net: 5000 },
            { rate: 28, net: 5000 },
        ]);
        const expected18 = Math.round((5000 * 18 / 118) * 100) / 100; // 762.71
        const expected28 = Math.round((5000 * 28 / 128) * 100) / 100; // 1093.75
        const expectedTotal = Math.round((expected18 + expected28) * 100) / 100; // 1856.46
        assert.equal(result.taxAmount, expectedTotal);
        assert.equal(result.taxableAmount, Math.round((15000 - expectedTotal) * 100) / 100);
        assert.equal(result.perRateTax.find(p => p.rate === 0)!.tax, 0);
        assert.equal(result.perRateTax.find(p => p.rate === 18)!.tax, expected18);
        assert.equal(result.perRateTax.find(p => p.rate === 28)!.tax, expected28);
    });

    it('overall discount on a mixed exempt cart scales taxable and exempt buckets pro-rata', () => {
        const result = extractGstFromFinalMulti(8000, 18, 'Regular', [
            { rate: 0, net: 5000 },
            { rate: 18, net: 5000 },
        ]);
        const k = 8000 / 10000;
        const expected18 = Math.round((5000 * k * 18 / 118) * 100) / 100; // 610.17
        assert.equal(result.taxAmount, expected18);
        assert.equal(result.taxableAmount, Math.round((8000 - expected18) * 100) / 100);
        assert.equal(result.perRateTax.find(p => p.rate === 0)!.tax, 0);
        assert.equal(result.perRateTax.find(p => p.rate === 18)!.tax, expected18);
    });

    it('degenerate baseTotal === 0 with negative finalAmount preserves negative sign on both taxAmount and perRateTax', () => {
        const result = extractGstFromFinalMulti(-1000, 28, 'Regular', [
            { rate: 28, net: 5000 },
            { rate: 18, net: -5000 },
        ]);
        assert.equal(result.taxAmount, -218.75);
        assert.equal(result.taxableAmount, -781.25);
        assert.deepEqual(result.perRateTax, [{ rate: 28, tax: -218.75 }]);
        assert.equal(result.taxableAmount + result.taxAmount, -1000);
    });

    it('degenerate baseTotal === 0 with non-positive fallbackGstRate returns zero tax and empty perRateTax', () => {
        const result = extractGstFromFinalMulti(-1000, 0, 'Regular', [
            { rate: 28, net: 5000 },
            { rate: 18, net: -5000 },
        ]);
        assert.equal(result.taxAmount, 0);
        assert.equal(result.taxableAmount, -1000);
        assert.deepEqual(result.perRateTax, []);
    });

    it('excludes negative and non-finite bucket rates', () => {
        const result = extractGstFromFinalMulti(5000, 18, 'Regular', [
            { rate: -5, net: 2000 },
            { rate: Number.NaN, net: 2000 },
            { rate: Number.POSITIVE_INFINITY, net: 1000 },
        ]);
        const legacy = extractGstFromFinal(5000, 18, 'Regular');
        assert.equal(result.taxAmount, legacy.taxAmount);
        assert.equal(result.taxableAmount, legacy.taxableAmount);
    });
});

describe('computeSaleTotals end-to-end', () => {
    const params = (cart: CartItem[], extra: Record<string, unknown> = {}) => ({
        cart,
        overallDiscount: { type: 'fixed' as const, value: 0 },
        additionalCharges: { description: '', amount: 0 },
        pointsToRedeem: 0,
        pointsRedemptionValue: 0,
        taxRegime: 'Regular' as const,
        gstRate: 18,
        finalPriceOverride: null,
        finalPriceLocked: false,
        pricingMode: 'discount-drives' as const,
        isReturnMode: false,
        clubBuybackWithDiscount: false,
        ...extra,
    });

    it('produces reconciled CGST+SGST that sum to taxAmount', () => {
        const totals = computeSaleTotals(params([
            cartItem({ itemId: 'a', price: 14500, quantity: 2, gstRate: 28 }),
            cartItem({ itemId: 'b', price: 9000, quantity: 1, gstRate: 18 }),
        ]));
        assert.equal(totals.totalCgst! + totals.totalSgst!, totals.taxAmount);
        assert.ok(totals.totalCgst! > 0);
        assert.equal(totals.totalIgst ?? 0, 0);
    });

    it('interstate sales put the whole tax on IGST', () => {
        const totals = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: 10000, quantity: 1, gstRate: 28 })],
            { isInterstate: true },
        ));
        assert.equal(totals.totalIgst, totals.taxAmount);
        assert.equal(totals.totalCgst ?? 0, 0);
        assert.equal(totals.totalSgst ?? 0, 0);
    });

    it('unstamped items fall back to the firm rate (back-compat)', () => {
        const totals = computeSaleTotals(params([cartItem({ itemId: 'a', price: 11800 })]));
        assert.equal(totals.taxAmount, 1800); // 18% inclusive extraction, unchanged
    });

    it('return mode with fixed item discount reduces refund instead of inflating it', () => {
        const forward = computeSaleTotals(params([
            cartItem({ itemId: 'a', price: 1000, quantity: 1, gstRate: 18, discount: { type: 'fixed', value: 200 } }),
        ]));
        const ret = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: -1000, quantity: 1, gstRate: 18, discount: { type: 'fixed', value: 200 } })],
            { isReturnMode: true },
        ));

        assert.equal(forward.total, 800);
        assert.equal(ret.total, -800);
        assert.equal(ret.totalItemDiscount, -200);
        assert.equal(ret.subtotal, -800);
        assert.equal(ret.taxAmount, -forward.taxAmount);
        assert.equal(ret.taxableAmount, -forward.taxableAmount);
        assert.equal(ret.totalCgst, -forward.totalCgst!);
        assert.equal(ret.totalSgst, -forward.totalSgst!);
        assert.equal(ret.lineBreakdowns![0].lineTotal, -800);
        assert.equal(ret.lineBreakdowns![0].taxableValue, -forward.lineBreakdowns![0].taxableValue);
    });

    it('return mode with percentage item discount mirrors forward sale magnitude', () => {
        const forward = computeSaleTotals(params([
            cartItem({ itemId: 'a', price: 1000, quantity: 2, gstRate: 18, discount: { type: 'percentage', value: 10 } }),
        ]));
        const ret = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: -1000, quantity: 2, gstRate: 18, discount: { type: 'percentage', value: 10 } })],
            { isReturnMode: true },
        ));

        assert.equal(forward.total, 1800);
        assert.equal(ret.total, -1800);
        assert.equal(ret.totalItemDiscount, -200);
        assert.equal(ret.taxAmount, -forward.taxAmount);
        assert.equal(ret.lineBreakdowns![0].lineTotal, -1800);
    });

    it('return mode with multi-quantity fixed item discount mirrors forward sale magnitude', () => {
        const forward = computeSaleTotals(params([
            cartItem({ itemId: 'a', price: 2500, quantity: 3, gstRate: 28, discount: { type: 'fixed', value: 300 } }),
        ]));
        const ret = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: -2500, quantity: 3, gstRate: 28, discount: { type: 'fixed', value: 300 } })],
            { isReturnMode: true },
        ));

        assert.equal(forward.total, 6600);
        assert.equal(ret.total, -6600);
        assert.equal(ret.totalItemDiscount, -900);
        assert.equal(ret.taxAmount, -forward.taxAmount);
        assert.equal(ret.lineBreakdowns![0].lineTotal, -6600);
    });

    it('return mode with mixed GST rates and fixed item discounts allocates per-rate buckets accurately', () => {
        const forwardCart = [
            cartItem({ itemId: 'a', price: 12000, quantity: 1, gstRate: 28, discount: { type: 'fixed', value: 2000 } }),
            cartItem({ itemId: 'b', price: 2500, quantity: 2, gstRate: 18, discount: { type: 'fixed', value: 500 } }),
        ];
        const returnCart = forwardCart.map(item => ({ ...item, price: -Math.abs(item.price) }));

        const forward = computeSaleTotals(params(forwardCart));
        const ret = computeSaleTotals(params(returnCart, { isReturnMode: true }));

        assert.equal(forward.total, 14000);
        assert.equal(ret.total, -14000);
        assert.equal(ret.taxAmount, -forward.taxAmount);
        assert.equal(ret.taxBuckets!.length, 2);
        for (const fb of forward.taxBuckets!) {
            const rb = ret.taxBuckets!.find(b => b.rate === fb.rate)!;
            assert.equal(rb.lineTotal, -fb.lineTotal);
            assert.equal(rb.taxableValue, -fb.taxableValue);
            assert.equal(rb.taxAmount, -fb.taxAmount);
        }
        assert.equal(ret.lineBreakdowns![0].lineTotal, -10000);
        assert.equal(ret.lineBreakdowns![1].lineTotal, -4000);

        // buildReceiptGstRows without passing isReturnMode still derives matching return GST splits.
        const receiptRows = buildReceiptGstRows({
            items: returnCart,
            total: ret.total,
            taxAmount: ret.taxAmount,
            taxRegime: 'Regular',
            fallbackGstRate: 18,
            isInterstate: false,
        });
        const receiptTaxSum = Math.round(receiptRows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
        assert.equal(receiptTaxSum, ret.taxAmount);
    });

    it('return mode with combined fixed item discount and fixed overall discount matches forward sale', () => {
        const forward = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: 1000, quantity: 2, gstRate: 18, discount: { type: 'fixed', value: 150 } })],
            { overallDiscount: { type: 'fixed', value: 200 } },
        ));
        const ret = computeSaleTotals(params(
            [cartItem({ itemId: 'a', price: -1000, quantity: 2, gstRate: 18, discount: { type: 'fixed', value: 150 } })],
            { overallDiscount: { type: 'fixed', value: 200 }, isReturnMode: true },
        ));

        assert.equal(forward.total, 1500);
        assert.equal(ret.total, -1500);
        assert.equal(ret.totalItemDiscount, -300);
        assert.equal(ret.overallDiscountAmount, -200);
        assert.equal(ret.taxAmount, -forward.taxAmount);
        assert.equal(ret.lineBreakdowns![0].lineTotal, -1500);

        // computeBaseBeforeOverallDiscount with isReturnMode produces the same base for final-drives overrides.
        const base = computeBaseBeforeOverallDiscount(
            [cartItem({ itemId: 'a', price: -1000, quantity: 2, gstRate: 18, discount: { type: 'fixed', value: 150 } })],
            { amount: 0 },
            0,
            0,
            true,
        );
        assert.equal(base.baseBeforeDisc, -1700);
        assert.equal(base.totalItemDiscount, -300);
    });
});
