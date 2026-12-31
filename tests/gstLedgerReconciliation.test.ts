import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    computeSaleTotals,
    normalizeBreakdownForReturn,
    normalizeTaxBucketsForReturn,
} from '../utils/salePricing.ts';
import {
    backfillTransactionsTaxLines,
    hasPersistedTaxLines,
    needsTaxLineBackfill,
    resolveTransactionTaxLines,
} from '../utils/gstBackfill.ts';
import {
    buildGstr1CsvTables,
    buildGstr1Json,
    buildGstr1Report,
    computeGstr3b,
    reconcileGstr1And3b,
} from '../utils/gstReports.ts';
import { computeHsnSummary } from '../utils/reports.ts';
import { roundPaise } from '../indianGST.ts';
import { CartItem } from '../components/sales/types.ts';
import { Firm, ProductType, Transaction } from '../types.ts';

const REGULAR_FIRM: Firm = {
    id: 'FIRM-REG-1',
    shopDetails: {
        name: 'Delhi Power Batteries',
        address: 'Connaught Place, Delhi',
        phone: '9876543210',
        email: 'billing@delhipower.in',
        gstin: '07AAACD1234F1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const SECOND_REGULAR_FIRM: Firm = {
    id: 'FIRM-REG-2',
    shopDetails: {
        name: 'Mumbai Solar Works',
        address: 'Andheri, Mumbai',
        phone: '9811111111',
        email: 'billing@mumbaisolar.in',
        gstin: '27BBBCM5678G1Z9',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const COMPOSITION_FIRM: Firm = {
    id: 'FIRM-COMP',
    shopDetails: {
        name: 'Local Battery Corner',
        address: 'Karol Bagh, Delhi',
        phone: '9822222222',
        email: 'local@corner.in',
        gstin: '07CCCCL9012H1Z1',
    },
    financials: {
        taxRegime: 'Composition',
        gstRate: 0,
        currencySymbol: '₹',
    },
};

const PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT-LA',
        brandName: 'Amaron',
        name: '150Ah Lead-Acid',
        category: 'Inverter',
        hsnCode: '8507',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
    },
    {
        id: 'PT-LI',
        brandName: 'Luminous',
        name: '100Ah Lithium',
        category: 'Inverter',
        hsnCode: '85076000',
        specifications: { capacity: '100Ah', voltage: '12V', technology: 'Lithium' },
    },
    {
        id: 'PT-SOL',
        brandName: 'Microtek',
        name: 'Solar Panel 300W',
        category: 'Solar',
        hsnCode: '8541',
        specifications: { capacity: '300W', voltage: '24V' },
    },
];

function cartItem(partial: Partial<CartItem>): CartItem {
    return {
        itemId: 'INV-1',
        name: 'Amaron 150Ah Lead-Acid',
        quantity: 1,
        price: 12800,
        serialNumbers: ['SN-001'],
        discount: { type: 'fixed', value: 0 },
        ...partial,
    };
}

function buildSavedTransactionFromCart(params: {
    id: string;
    firm: Firm;
    type?: 'Sale' | 'Return';
    date?: string;
    customerName?: string;
    customerGst?: string;
    placeOfSupply?: string;
    isInterstate?: boolean;
    cart: CartItem[];
    overallDiscount?: { type: 'percentage' | 'fixed'; value: number };
    additionalCharges?: { description: string; amount: number; hsnCode?: string; gstRate?: number };
    status?: 'Paid' | 'Due' | 'Quotation';
    originalTransactionId?: string;
}): Transaction {
    const isReturn = params.type === 'Return';
    const cartForEngine = isReturn
        ? params.cart.map(c => ({ ...c, price: -Math.abs(c.price) }))
        : params.cart;
    const chargeForEngine = params.additionalCharges
        ? {
            ...params.additionalCharges,
            amount: isReturn ? -Math.abs(params.additionalCharges.amount) : params.additionalCharges.amount,
        }
        : { description: '', amount: 0 };

    const totals = computeSaleTotals({
        cart: cartForEngine,
        overallDiscount: params.overallDiscount ?? { type: 'fixed', value: 0 },
        additionalCharges: chargeForEngine,
        pointsToRedeem: 0,
        pointsRedemptionValue: 0,
        taxRegime: params.firm.financials.taxRegime,
        gstRate: params.firm.financials.gstRate,
        finalPriceOverride: null,
        finalPriceLocked: false,
        pricingMode: 'discount-drives',
        isReturnMode: isReturn,
        clubBuybackWithDiscount: false,
        isInterstate: !!params.isInterstate,
    });

    const flipSign = isReturn && totals.total < 0;
    const chargeBreakdown = totals.additionalChargeBreakdown
        ? normalizeBreakdownForReturn(totals.additionalChargeBreakdown, flipSign)
        : undefined;

    return {
        id: params.id,
        invoiceNumber: params.id,
        firmId: params.firm.id,
        type: params.type ?? 'Sale',
        originalTransactionId: params.originalTransactionId,
        date: params.date ?? '2026-11-15T10:00:00.000Z',
        customerName: params.customerName ?? 'Test Customer',
        customerGst: params.customerGst,
        placeOfSupply: params.placeOfSupply ?? (params.isInterstate ? '27' : '07'),
        isInterstate: !!params.isInterstate,
        items: params.cart.map((c, idx) => {
            const rawB = totals.lineBreakdowns![idx];
            const b = normalizeBreakdownForReturn(rawB, flipSign);
            return {
                id: c.itemId,
                name: c.name,
                quantity: c.quantity,
                price: Math.abs(c.price),
                isBuyback: c.isBuyback,
                discount: c.discount,
                hsnCode: b.hsnCode ?? c.hsnCode,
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
        }),
        additionalCharges: params.additionalCharges
            ? {
                ...params.additionalCharges,
                amount: Math.abs(params.additionalCharges.amount),
                ...(chargeBreakdown
                    ? {
                        hsnCode: chargeBreakdown.hsnCode,
                        gstRate: chargeBreakdown.gstRate,
                        taxableValue: chargeBreakdown.taxableValue,
                        cgstAmount: chargeBreakdown.cgstAmount,
                        sgstAmount: chargeBreakdown.sgstAmount,
                        igstAmount: chargeBreakdown.igstAmount,
                        lineTotal: chargeBreakdown.lineTotal,
                    }
                    : {}),
            }
            : undefined,
        subtotal: Math.abs(totals.itemsTotal),
        discount: params.overallDiscount ?? { type: 'fixed', value: 0 },
        taxRegime: params.firm.financials.taxRegime,
        priceIncludesTax: true,
        taxAmount: Math.abs(totals.taxAmount),
        totalCgst: totals.totalCgst != null ? Math.abs(totals.totalCgst) : undefined,
        totalSgst: totals.totalSgst != null ? Math.abs(totals.totalSgst) : undefined,
        totalIgst: totals.totalIgst != null ? Math.abs(totals.totalIgst) : undefined,
        taxBuckets: totals.taxBuckets ? normalizeTaxBucketsForReturn(totals.taxBuckets, flipSign) : undefined,
        total: Math.abs(totals.total),
        payments: [{ method: 'Cash', amount: Math.abs(totals.total) }],
        status: params.status ?? 'Paid',
    };
}

describe('per-line GST persistence via computeSaleTotals', () => {
    it('mixed-rate sale with buyback, additionalCharges, and overall discount sums exactly to transaction totals', () => {
        const totals = computeSaleTotals({
            cart: [
                cartItem({ itemId: 'a', name: 'Amaron 150Ah Lead-Acid', price: 12800, hsnCode: '8507', gstRate: 28 }),
                cartItem({ itemId: 'b', name: 'Luminous 100Ah Lithium', price: 11800, hsnCode: '85076000', gstRate: 18 }),
                cartItem({ itemId: 'c', name: 'Old Battery Buyback', price: -2000, isBuyback: true, hsnCode: '8507', gstRate: 28 }),
            ],
            overallDiscount: { type: 'fixed', value: 600 },
            additionalCharges: { description: 'Installation', amount: 500, hsnCode: '9985', gstRate: 18 },
            pointsToRedeem: 0,
            pointsRedemptionValue: 0,
            taxRegime: 'Regular',
            gstRate: 18,
            finalPriceOverride: null,
            finalPriceLocked: false,
            pricingMode: 'discount-drives',
            isReturnMode: false,
            clubBuybackWithDiscount: false,
            isInterstate: false,
        });

        assert.ok(totals.lineBreakdowns && totals.lineBreakdowns.length === 3);
        assert.ok(totals.additionalChargeBreakdown);
        assert.ok(totals.taxBuckets && totals.taxBuckets.length === 2);

        const allLines = [...totals.lineBreakdowns!, totals.additionalChargeBreakdown!];
        const sumTaxable = roundPaise(allLines.reduce((s, l) => s + l.taxableValue, 0));
        const sumCgst = roundPaise(allLines.reduce((s, l) => s + l.cgstAmount, 0));
        const sumSgst = roundPaise(allLines.reduce((s, l) => s + l.sgstAmount, 0));
        const sumIgst = roundPaise(allLines.reduce((s, l) => s + l.igstAmount, 0));
        const sumLineTotal = roundPaise(allLines.reduce((s, l) => s + l.lineTotal, 0));

        assert.equal(sumLineTotal, roundPaise(totals.total));
        assert.equal(sumTaxable, roundPaise(totals.total - totals.taxAmount));
        assert.equal(sumCgst, totals.totalCgst);
        assert.equal(sumSgst, totals.totalSgst);
        assert.equal(sumIgst, 0);
        assert.equal(roundPaise(sumCgst + sumSgst + sumIgst), totals.taxAmount);

        for (const l of allLines) {
            assert.equal(
                roundPaise(l.taxableValue + l.cgstAmount + l.sgstAmount + l.igstAmount),
                l.lineTotal,
            );
        }
    });
});

describe('verification fixture: Rs 23,600 mixed-rate interstate sale + Rs 12,800 credit note', () => {
    it('GSTR-1 HSN export, on-screen HSN summary, and GSTR-3B all report Rs 9,186.99 taxable and Rs 1,613.01 IGST', () => {
        const sale = buildSavedTransactionFromCart({
            id: 'INV-MIX-1',
            firm: REGULAR_FIRM,
            type: 'Sale',
            customerName: 'Maharashtra Fleet Pvt Ltd',
            customerGst: '27AAACM9999K1Z2',
            placeOfSupply: '27',
            isInterstate: true,
            cart: [
                cartItem({ itemId: 'la-1', name: 'Amaron 150Ah Lead-Acid', price: 12800, hsnCode: '8507', gstRate: 28 }),
                cartItem({ itemId: 'li-1', name: 'Luminous 100Ah Lithium', price: 11800, hsnCode: '85076000', gstRate: 18 }),
            ],
            overallDiscount: { type: 'fixed', value: 1000 },
        });

        assert.equal(sale.total, 23600);
        assert.equal(sale.taxAmount, 4413.01);
        assert.equal(sale.totalIgst, 4413.01);
        assert.equal(sale.totalCgst, 0);
        assert.equal(sale.totalSgst, 0);

        const creditNote = buildSavedTransactionFromCart({
            id: 'CN-MIX-1',
            firm: REGULAR_FIRM,
            type: 'Return',
            originalTransactionId: 'INV-MIX-1',
            customerName: 'Maharashtra Fleet Pvt Ltd',
            customerGst: '27AAACM9999K1Z2',
            placeOfSupply: '27',
            isInterstate: true,
            cart: [
                cartItem({ itemId: 'la-1', name: 'Amaron 150Ah Lead-Acid', price: 12800, hsnCode: '8507', gstRate: 28 }),
            ],
        });

        assert.equal(creditNote.total, 12800);
        assert.equal(creditNote.taxAmount, 2800);
        assert.equal(creditNote.totalIgst, 2800);

        const txns = [sale, creditNote];

        // 1. GSTR-3B
        const gstr3b = computeGstr3b(txns, []);
        assert.equal(gstr3b.outwardTaxable, 9186.99);
        assert.equal(gstr3b.outwardIgst, 1613.01);
        assert.equal(gstr3b.outwardTax, 1613.01);
        assert.equal(gstr3b.outwardCgst, 0);
        assert.equal(gstr3b.outwardSgst, 0);

        // 2. On-screen HSN summary
        const hsnRows = computeHsnSummary(txns, PRODUCT_TYPES, REGULAR_FIRM.financials.gstRate);
        const hsnTaxable = roundPaise(hsnRows.reduce((s, r) => s + r.taxableValue, 0));
        const hsnIgst = roundPaise(hsnRows.reduce((s, r) => s + r.igst, 0));
        assert.equal(hsnTaxable, 9186.99);
        assert.equal(hsnIgst, 1613.01);

        // 3. GSTR-1 Report, CSV, JSON, and Reconciliation
        const gstr1 = buildGstr1Report(txns, REGULAR_FIRM, PRODUCT_TYPES, '112026');
        assert.equal(gstr1.totals.taxableValue, 9186.99);
        assert.equal(gstr1.totals.igst, 1613.01);
        assert.equal(gstr1.hsnTotals.taxableValue, 9186.99);
        assert.equal(gstr1.hsnTotals.igst, 1613.01);
        assert.equal(gstr1.b2b.length, 2); // split into 28% and 18% rate rows
        assert.equal(gstr1.cdnr.length, 1); // registered credit note at 28%

        const recon = reconcileGstr1And3b(gstr1, gstr3b);
        assert.equal(recon.isReconciled, true);
        assert.equal(recon.discrepancies.length, 0);
        assert.equal(recon.varianceGstr1Vs3b.taxableValue, 0);
        assert.equal(recon.varianceGstr1Vs3b.igst, 0);

        // CSV HSN export totals
        const csv = buildGstr1CsvTables(gstr1);
        const csvHsnTaxable = roundPaise(csv.hsn.reduce((s, r) => s + Number(r['Taxable Value']), 0));
        const csvHsnIgst = roundPaise(csv.hsn.reduce((s, r) => s + Number(r['Integrated Tax Amount']), 0));
        assert.equal(csvHsnTaxable, 9186.99);
        assert.equal(csvHsnIgst, 1613.01);

        // JSON export structure
        const json = buildGstr1Json(gstr1);
        assert.equal(json.gstin, REGULAR_FIRM.shopDetails.gstin);
        assert.equal(json.fp, '112026');
        assert.equal(json.b2b.length, 1);
        assert.equal(json.b2b[0].inv[0].itms.length, 2);
        assert.equal(json.cdnr.length, 1);
        assert.equal(json.cdnr[0].nt[0].ntty, 'C');
        const jsonHsnTaxable = roundPaise(json.hsn.data.reduce((s, r) => s + r.txval, 0));
        const jsonHsnIgst = roundPaise(json.hsn.data.reduce((s, r) => s + r.iamt, 0));
        assert.equal(jsonHsnTaxable, 9186.99);
        assert.equal(jsonHsnIgst, 1613.01);
    });
});

describe('legacy transaction backfill and immutability', () => {
    it('backfills legacy transactions without modifying total/taxAmount, reconciles with GSTR-3B, and is idempotent', () => {
        // Legacy snapshot missing per-line taxableValue / cgstAmount / sgstAmount / igstAmount / lineTotal / taxBuckets,
        // including an unstamped gstRate item whose HSN 8507 maps to 28%.
        const legacySale: Transaction = {
            id: 'LEG-1',
            firmId: REGULAR_FIRM.id,
            type: 'Sale',
            date: '2026-10-10T10:00:00.000Z',
            customerName: 'Legacy Interstate Buyer',
            customerGst: '27AAACL1111M1Z3',
            placeOfSupply: '27',
            isInterstate: true,
            items: [
                {
                    id: 'INV-LA',
                    name: 'Amaron 150Ah Lead-Acid',
                    quantity: 1,
                    price: 12800,
                    discount: { type: 'fixed', value: 0 },
                    hsnCode: '8507',
                    // gstRate deliberately omitted (legacy unstamped)
                },
                {
                    id: 'INV-LI',
                    name: 'Luminous 100Ah Lithium',
                    quantity: 1,
                    price: 11800,
                    discount: { type: 'fixed', value: 0 },
                    hsnCode: '85076000',
                },
            ],
            subtotal: 24600,
            discount: { type: 'fixed', value: 1000 },
            taxRegime: 'Regular',
            priceIncludesTax: true,
            taxAmount: 4413.01,
            total: 23600,
            payments: [{ method: 'UPI', amount: 23600 }],
            status: 'Paid',
        };

        assert.equal(hasPersistedTaxLines(legacySale), false);
        assert.equal(needsTaxLineBackfill([legacySale]), true);

        const backfilled = backfillTransactionsTaxLines([legacySale], PRODUCT_TYPES, [REGULAR_FIRM]);
        assert.equal(hasPersistedTaxLines(backfilled[0]), true);
        assert.equal(needsTaxLineBackfill(backfilled), false);

        // Must never modify stored total or taxAmount
        assert.equal(backfilled[0].total, 23600);
        assert.equal(backfilled[0].taxAmount, 4413.01);

        // Unstamped HSN 8507 resolved to 28%, HSN 85076000 to 18%
        assert.equal(backfilled[0].items[0].gstRate, 28);
        assert.equal(backfilled[0].items[1].gstRate, 18);

        // Reconciles with GSTR-3B to the paisa
        const gstr1 = buildGstr1Report(backfilled, REGULAR_FIRM, PRODUCT_TYPES);
        const gstr3b = computeGstr3b(backfilled, []);
        const recon = reconcileGstr1And3b(gstr1, gstr3b);
        assert.equal(recon.isReconciled, true);

        // Idempotency: second run returns the exact same array reference
        const secondPass = backfillTransactionsTaxLines(backfilled, PRODUCT_TYPES, [REGULAR_FIRM]);
        assert.strictEqual(secondPass, backfilled);
    });

    it('protects historical persisted tax lines from future HSN rate changes', () => {
        // Suppose historical transaction was saved when HSN 8507 was taxed at 18% (instead of current 28%).
        const historicalTx: Transaction = {
            id: 'HIST-1',
            firmId: REGULAR_FIRM.id,
            type: 'Sale',
            date: '2025-03-15T10:00:00.000Z',
            customerName: 'Walk-in',
            placeOfSupply: '07',
            isInterstate: false,
            items: [
                {
                    id: 'INV-1',
                    name: 'Amaron 150Ah Lead-Acid',
                    quantity: 1,
                    price: 11800,
                    discount: { type: 'fixed', value: 0 },
                    hsnCode: '8507',
                    gstRate: 18,
                    cgstRate: 9,
                    sgstRate: 9,
                    igstRate: 0,
                    taxableValue: 10000,
                    cgstAmount: 900,
                    sgstAmount: 900,
                    igstAmount: 0,
                    lineTotal: 11800,
                },
            ],
            subtotal: 11800,
            discount: { type: 'fixed', value: 0 },
            taxRegime: 'Regular',
            priceIncludesTax: true,
            taxAmount: 1800,
            totalCgst: 900,
            totalSgst: 900,
            totalIgst: 0,
            taxBuckets: [
                {
                    rate: 18,
                    taxableValue: 10000,
                    cgstAmount: 900,
                    sgstAmount: 900,
                    igstAmount: 0,
                    taxAmount: 1800,
                    lineTotal: 11800,
                },
            ],
            total: 11800,
            payments: [{ method: 'Cash', amount: 11800 }],
            status: 'Paid',
        };

        const resolved = resolveTransactionTaxLines(historicalTx, PRODUCT_TYPES, 28);
        assert.equal(resolved.lines[0].gstRate, 18);
        assert.equal(resolved.lines[0].taxableValue, 10000);
        assert.equal(resolved.lines[0].cgstAmount, 900);
        assert.equal(resolved.lines[0].sgstAmount, 900);

        const gstr1 = buildGstr1Report([historicalTx], REGULAR_FIRM, PRODUCT_TYPES);
        assert.equal(gstr1.hsn[0].rate, 18);
        assert.equal(gstr1.hsn[0].taxableValue, 10000);
        assert.equal(gstr1.hsn[0].cgst, 900);
        assert.equal(gstr1.hsn[0].sgst, 900);
    });
});

describe('GSTR-1 B2CS aggregation, CDNR isolation, and firm/regime filtering', () => {
    it('aggregates B2CS by Place of Supply and rate with Type OE, nets B2C credit notes, and restricts CDNR to registered credit notes', () => {
        const b2cSale1 = buildSavedTransactionFromCart({
            id: 'B2C-1',
            firm: REGULAR_FIRM,
            customerName: 'Walk-in 1',
            placeOfSupply: '07',
            isInterstate: false,
            cart: [cartItem({ itemId: 'i1', name: 'Amaron 150Ah Lead-Acid', price: 12800, hsnCode: '8507', gstRate: 28 })],
        });
        const b2cSale2 = buildSavedTransactionFromCart({
            id: 'B2C-2',
            firm: REGULAR_FIRM,
            customerName: 'Walk-in 2',
            placeOfSupply: '07',
            isInterstate: false,
            cart: [cartItem({ itemId: 'i2', name: 'Amaron 150Ah Lead-Acid', price: 6400, hsnCode: '8507', gstRate: 28 })],
        });
        const b2cReturn = buildSavedTransactionFromCart({
            id: 'B2C-CN-1',
            firm: REGULAR_FIRM,
            type: 'Return',
            customerName: 'Walk-in 2',
            placeOfSupply: '07',
            isInterstate: false,
            cart: [cartItem({ itemId: 'i2', name: 'Amaron 150Ah Lead-Acid', price: 3200, hsnCode: '8507', gstRate: 28 })],
        });
        const quotation = buildSavedTransactionFromCart({
            id: 'QUO-1',
            firm: REGULAR_FIRM,
            customerName: 'Quote Only',
            status: 'Quotation',
            cart: [cartItem({ itemId: 'q1', price: 12800, hsnCode: '8507', gstRate: 28 })],
        });
        const otherFirmSale = buildSavedTransactionFromCart({
            id: 'OTHER-1',
            firm: SECOND_REGULAR_FIRM,
            customerName: 'Other Firm Customer',
            placeOfSupply: '27',
            cart: [cartItem({ itemId: 'o1', price: 11800, hsnCode: '85076000', gstRate: 18 })],
        });

        const allTxns = [b2cSale1, b2cSale2, b2cReturn, quotation, otherFirmSale];
        const report = buildGstr1Report(allTxns, REGULAR_FIRM, PRODUCT_TYPES);

        // Unregistered B2C credit note MUST NOT appear in CDNR
        assert.equal(report.cdnr.length, 0);

        // Two B2C sales (10,000 + 5,000) minus B2C return (2,500) = 12,500 taxable aggregated into ONE B2CS row!
        assert.equal(report.b2cs.length, 1);
        assert.equal(report.b2cs[0].type, 'OE');
        assert.equal(report.b2cs[0].placeOfSupply, '07');
        assert.equal(report.b2cs[0].rate, 28);
        assert.equal(report.b2cs[0].taxableValue, 12500);
        assert.equal(report.b2cs[0].cgst, 1750);
        assert.equal(report.b2cs[0].sgst, 1750);

        // Quotation and other firm excluded
        assert.equal(report.eligibleTransactionCount, 3);

        // Reconciles with GSTR-3B for REGULAR_FIRM
        const firmTxns = allTxns.filter(t => t.firmId === REGULAR_FIRM.id);
        const gstr3b = computeGstr3b(firmTxns, []);
        const recon = reconcileGstr1And3b(report, gstr3b);
        assert.equal(recon.isReconciled, true);

        // CSV B2CS row uses Type 'OE' (never 'INTR')
        const csv = buildGstr1CsvTables(report);
        assert.equal(csv.b2cs.length, 1);
        assert.equal(csv.b2cs[0]['Type'], 'OE');
        assert.equal(csv.b2cs[0]['Taxable Value'], '12500.00');
    });

    it('excludes Composition-regime firms completely from GSTR-1 reports', () => {
        const compSale = buildSavedTransactionFromCart({
            id: 'COMP-1',
            firm: COMPOSITION_FIRM,
            customerName: 'Local Buyer',
            cart: [cartItem({ itemId: 'c1', price: 9000 })],
        });

        const report = buildGstr1Report([compSale], COMPOSITION_FIRM, PRODUCT_TYPES);
        assert.equal(report.eligibleTransactionCount, 0);
        assert.equal(report.b2b.length, 0);
        assert.equal(report.b2cs.length, 0);
        assert.equal(report.cdnr.length, 0);
        assert.equal(report.hsn.length, 0);
    });

    it('reconcileGstr1And3b highlights discrepancies when GSTR-1 and GSTR-3B diverge', () => {
        const sale = buildSavedTransactionFromCart({
            id: 'S1',
            firm: REGULAR_FIRM,
            customerName: 'Walk-in',
            cart: [cartItem({ itemId: 'i1', price: 11800, hsnCode: '85076000', gstRate: 18 })],
        });
        const report = buildGstr1Report([sale], REGULAR_FIRM, PRODUCT_TYPES);
        const skewed3b = {
            ...computeGstr3b([sale], []),
            outwardTaxable: 9500, // artificial Rs 500 drift
        };
        const recon = reconcileGstr1And3b(report, skewed3b);
        assert.equal(recon.isReconciled, false);
        assert.equal(recon.varianceGstr1Vs3b.taxableValue, 500);
        assert.ok(recon.discrepancies.length > 0);
    });
});
