import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildGstLookup,
    computeGstr3b,
    computeCmp08,
    buildGstr1CsvTables,
    buildGstr1Report,
} from '../utils/gstReports.ts';
import { computeHsnSummary } from '../utils/reports.ts';
import type { Firm, ProductType, Purchase, Transaction } from '../types.ts';

const REGULAR_FIRM: Firm = {
    id: 'FIRM001',
    shopDetails: {
        name: 'Usha Traders',
        address: '123 Battery Lane, Delhi',
        phone: '+91 12345 67890',
        email: 'contact@ushatraders.com',
        gstin: '07AABCU9603R1ZM',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const COMPOSITION_FIRM: Firm = {
    id: 'FIRM002',
    shopDetails: {
        name: 'Bharath Battery Care',
        address: '456 Power Street, Delhi',
        phone: '+91 98765 43210',
        email: 'support@bharathbattery.com',
        gstin: '07AAFCB1234C1Z5',
    },
    financials: {
        taxRegime: 'Composition',
        gstRate: 1,
        currencySymbol: '₹',
    },
};

const BOTH_FIRMS: Firm[] = [REGULAR_FIRM, COMPOSITION_FIRM];

const PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT1',
        brandName: 'Exide',
        name: '150Ah Tubular',
        category: 'Inverter',
        hsnCode: '8507',
        specifications: { capacity: '150Ah', voltage: '12V' },
    },
    {
        id: 'PT2',
        brandName: 'Amaron',
        name: 'Li-Ion 100Ah',
        category: 'Solar',
        hsnCode: '85076000',
        specifications: { capacity: '100Ah', voltage: '12V' },
    },
];

function makeTxn(partial: Partial<Transaction>): Transaction {
    return {
        id: 'TXN-1',
        invoiceNumber: 'INV-001',
        firmId: 'FIRM001',
        type: 'Sale',
        date: '2026-10-15T10:00:00Z',
        customerName: 'Walk-in Customer',
        customerPhone: '9999999999',
        items: [
            {
                id: 'INV-ITEM-1',
                name: 'Exide 150Ah Tubular',
                quantity: 1,
                price: 10000,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '8507',
                gstRate: 28,
            },
        ],
        subtotal: 10000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        priceIncludesTax: false,
        taxAmount: 1800,
        totalCgst: 900,
        totalSgst: 900,
        total: 11800,
        payments: [{ method: 'UPI', amount: 11800 }],
        status: 'Paid',
        ...partial,
    };
}

function makePurchase(partial: Partial<Purchase>): Purchase {
    return {
        id: 'PUR-1',
        firmId: 'FIRM001',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'SUP-INV-1',
        date: '2026-10-10T10:00:00Z',
        entryDate: '2026-10-10T10:00:00Z',
        items: [
            {
                productTypeId: 'PT1',
                type: 'New',
                quantity: 1,
                unitPrice: 8000,
                mrp: 12000,
                taxRate: 28,
                taxAmount: 2240,
                total: 10240,
            },
        ],
        subtotal: 8000,
        totalTax: 2240,
        totalAmount: 10240,
        status: 'Received',
        paymentStatus: 'Paid',
        paidAmount: 10240,
        ...partial,
    };
}

describe('computeGstr3b regime separation', () => {
    it('single-firm Regular computes outward supplies, credit-note netting, ITC, and legacy splits', () => {
        const txns = [
            makeTxn({
                id: 'R1',
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                total: 11800,
                taxAmount: 1800,
                totalCgst: 900,
                totalSgst: 900,
            }),
            // Legacy Regular transaction missing explicit totalCgst/totalSgst
            makeTxn({
                id: 'R2',
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                total: 1100.01,
                taxAmount: 100.01,
                totalCgst: undefined,
                totalSgst: undefined,
            }),
            // Regular credit note
            makeTxn({
                id: 'CR1',
                firmId: 'FIRM001',
                type: 'Return',
                taxRegime: 'Regular',
                total: 1180,
                taxAmount: 180,
                totalCgst: 90,
                totalSgst: 90,
            }),
        ];
        const purchases = [
            makePurchase({
                id: 'P1',
                firmId: 'FIRM001',
                items: [
                    {
                        productTypeId: 'PT1',
                        type: 'New',
                        quantity: 1,
                        unitPrice: 5000,
                        mrp: 6500,
                        taxRate: 18,
                        taxAmount: 900,
                        total: 5900,
                    },
                ],
                subtotal: 5000,
                totalTax: 900,
                totalAmount: 5900,
            }),
        ];

        const summary = computeGstr3b(txns, purchases, buildGstLookup(BOTH_FIRMS));
        assert.equal(summary.outwardTaxable, 10000);
        assert.equal(summary.outwardTax, 1720.01);
        assert.equal(summary.outwardCgst, 860.01);
        assert.equal(summary.outwardSgst, 860);
        assert.equal(summary.inputTaxCredit, 900);
        assert.equal(summary.netTaxPayable, 820.01);
    });

    it('single-firm Composition returns zero for outwardTaxable, outwardTax, inputTaxCredit, and netTaxPayable', () => {
        const compTxns = [
            makeTxn({
                id: 'C1',
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                total: 10000,
                taxAmount: 0,
                totalCgst: 0,
                totalSgst: 0,
            }),
        ];
        // ₹2,240 purchase tax on FIRM002 must NOT be claimed as ITC u/s 10(4) CGST Act
        const compPurchases = [makePurchase({ id: 'P-COMP', firmId: 'FIRM002' })];

        const summary = computeGstr3b(compTxns, compPurchases, buildGstLookup(BOTH_FIRMS));
        assert.equal(summary.outwardTaxable, 0);
        assert.equal(summary.outwardTax, 0);
        assert.equal(summary.outwardCgst, 0);
        assert.equal(summary.outwardSgst, 0);
        assert.equal(summary.outwardIgst, 0);
        assert.equal(summary.inputTaxCredit, 0);
        assert.equal(summary.itcCgst, 0);
        assert.equal(summary.itcSgst, 0);
        assert.equal(summary.netTaxPayable, 0);
    });

    it('mixed-regime dataset with firm metadata excludes Composition sales and Composition firm purchases', () => {
        const mixedTxns = [
            makeTxn({
                id: 'REG-1',
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                total: 11800,
                taxAmount: 1800,
                totalCgst: 900,
                totalSgst: 900,
            }),
            makeTxn({
                id: 'COMP-1',
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                total: 10000,
                taxAmount: 0,
                totalCgst: 0,
                totalSgst: 0,
            }),
            // Even a Composition-tagged bill under FIRM001 is excluded from GSTR-3B
            makeTxn({
                id: 'COMP-ON-F1',
                firmId: 'FIRM001',
                taxRegime: 'Composition',
                total: 9000,
                taxAmount: 0,
                totalCgst: 0,
                totalSgst: 0,
            }),
        ];
        // Regular firm has no purchases; Composition firm has ₹2,240 purchase tax.
        // Previously, FIRM002's ₹2,240 ITC illegally offset FIRM001's ₹1,800 liability to -₹440.
        const mixedPurchases = [makePurchase({ id: 'P-COMP', firmId: 'FIRM002' })];

        const summary = computeGstr3b(mixedTxns, mixedPurchases, buildGstLookup(BOTH_FIRMS));
        assert.equal(summary.outwardTaxable, 10000);
        assert.equal(summary.outwardTax, 1800);
        assert.equal(summary.inputTaxCredit, 0);
        assert.equal(summary.netTaxPayable, 1800);
    });
});

describe('computeHsnSummary regime separation', () => {
    it('ignores Composition transactions and produces zero phantom CGST, SGST, or IGST', () => {
        // Reproduces the ₹10,000 Composition sale that previously fabricated ₹2,187.50 HSN tax
        const compSale = makeTxn({
            id: 'COMP-HSN-1',
            firmId: 'FIRM002',
            taxRegime: 'Composition',
            priceIncludesTax: true,
            taxAmount: 0,
            total: 10000,
            items: [
                {
                    id: 'I1',
                    name: 'Exide 150Ah Tubular',
                    quantity: 1,
                    price: 10000,
                    discount: { type: 'fixed', value: 0 },
                    hsnCode: '8507',
                    gstRate: 28,
                },
            ],
        });

        const rowsWithoutFirms = computeHsnSummary([compSale], PRODUCT_TYPES, 18);
        assert.equal(rowsWithoutFirms.length, 0);

        const rowsWithFirms = computeHsnSummary([compSale], PRODUCT_TYPES, 18, BOTH_FIRMS);
        assert.equal(rowsWithFirms.length, 0);
    });

    it('keeps Regular sales and excludes Composition sales in mixed datasets', () => {
        const regSale = makeTxn({
            id: 'REG-HSN-1',
            firmId: 'FIRM001',
            taxRegime: 'Regular',
            priceIncludesTax: false,
            isInterstate: true,
            taxAmount: 1800,
            totalIgst: 1800,
            total: 11800,
            items: [
                {
                    id: 'I2',
                    name: 'Amaron Li-Ion 100Ah',
                    quantity: 1,
                    price: 10000,
                    discount: { type: 'fixed', value: 0 },
                    hsnCode: '85076000',
                    gstRate: 18,
                    igstAmount: 1800,
                    cgstAmount: 0,
                    sgstAmount: 0,
                },
            ],
        });
        const compSale = makeTxn({
            id: 'COMP-HSN-2',
            firmId: 'FIRM002',
            taxRegime: 'Composition',
            priceIncludesTax: true,
            taxAmount: 0,
            total: 10000,
        });

        const rows = computeHsnSummary([regSale, compSale], PRODUCT_TYPES, 18, BOTH_FIRMS);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].hsn, '85076000');
        assert.equal(rows[0].taxableValue, 10000);
        assert.equal(rows[0].igst, 1800);
        assert.equal(rows[0].cgst, 0);
        assert.equal(rows[0].sgst, 0);
    });
});

describe('GSTR-1 report regime filtering', () => {
    it('exports valid B2B, B2CS, HSN, and CDNR rows for a Regular firm while excluding Composition transactions', () => {
        const txns: Transaction[] = [
            // Regular B2B sale
            makeTxn({
                id: 'B2B-1',
                invoiceNumber: 'INV-B2B-1',
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                customerName: 'Acme Motors',
                customerGst: '27AABCA1234A1Z1',
                placeOfSupply: '27',
                isInterstate: true,
                taxAmount: 1800,
                totalIgst: 1800,
                total: 11800,
                items: [
                    {
                        id: 'I-B2B',
                        name: 'Amaron Li-Ion 100Ah',
                        quantity: 1,
                        price: 10000,
                        discount: { type: 'fixed', value: 0 },
                        hsnCode: '85076000',
                        gstRate: 18,
                        igstAmount: 1800,
                        cgstAmount: 0,
                        sgstAmount: 0,
                    },
                ],
            }),
            // Regular B2CS sale
            makeTxn({
                id: 'B2CS-1',
                invoiceNumber: 'INV-B2CS-1',
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                customerName: 'Local Buyer',
                customerGst: undefined,
                placeOfSupply: '07',
                isInterstate: false,
                taxAmount: 2800,
                totalCgst: 1400,
                totalSgst: 1400,
                total: 12800,
                items: [
                    {
                        id: 'I-B2CS',
                        name: 'Exide 150Ah Tubular',
                        quantity: 1,
                        price: 10000,
                        discount: { type: 'fixed', value: 0 },
                        hsnCode: '8507',
                        gstRate: 28,
                        cgstAmount: 1400,
                        sgstAmount: 1400,
                        igstAmount: 0,
                    },
                ],
            }),
            // Regular Credit Note (CDNR)
            makeTxn({
                id: 'CDNR-1',
                invoiceNumber: 'CN-001',
                firmId: 'FIRM001',
                type: 'Return',
                originalTransactionId: 'INV-B2B-1',
                taxRegime: 'Regular',
                customerName: 'Acme Motors',
                customerGst: '27AABCA1234A1Z1',
                placeOfSupply: '27',
                isInterstate: true,
                taxAmount: 180,
                totalCgst: 0,
                totalSgst: 0,
                totalIgst: 180,
                total: 1180,
                items: [
                    {
                        id: 'I-B2B',
                        name: 'Amaron Li-Ion 100Ah',
                        quantity: 1,
                        price: 1000,
                        discount: { type: 'fixed', value: 0 },
                        hsnCode: '85076000',
                        gstRate: 18,
                    },
                ],
            }),
            // Composition B2B-like sale (must be excluded)
            makeTxn({
                id: 'COMP-B2B',
                invoiceNumber: 'BOS-001',
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                customerName: 'Comp Buyer',
                customerGst: '07AABCC1234C1Z1',
                taxAmount: 0,
                total: 10000,
            }),
            // Composition B2CS sale (must be excluded)
            makeTxn({
                id: 'COMP-B2CS',
                invoiceNumber: 'BOS-002',
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                customerName: 'Walk-in Comp',
                taxAmount: 0,
                total: 5000,
            }),
            // Composition Return (must be excluded)
            makeTxn({
                id: 'COMP-RET',
                invoiceNumber: 'BOS-RET-1',
                firmId: 'FIRM002',
                type: 'Return',
                taxRegime: 'Composition',
                taxAmount: 0,
                total: 1000,
            }),
        ];

        const result = buildGstr1CsvTables(buildGstr1Report(txns, REGULAR_FIRM, PRODUCT_TYPES));

        assert.equal(result.b2b.length, 1);
        assert.equal(result.b2b[0]['Invoice Number'], 'INV-B2B-1');
        assert.equal(result.b2b[0]['Taxable Value'], '10000.00');
        assert.equal(result.b2b[0]['Rate'], 18);

        assert.equal(result.b2cs.length, 1);
        // GSTN offline-tool Type is 'OE' (other than e-commerce) for every B2CS row.
        assert.equal(result.b2cs[0]['Type'], 'OE');
        assert.equal(result.b2cs[0]['Taxable Value'], '10000.00');

        assert.equal(result.hsn.length, 2);
        const hsn8507 = result.hsn.find(r => r['HSN'] === '8507')!;
        assert.equal(hsn8507['Central Tax Amount'], '1400.00');
        assert.equal(hsn8507['State/UT Tax Amount'], '1400.00');
        assert.equal(hsn8507['Integrated Tax Amount'], '0.00');

        const hsnLi = result.hsn.find(r => r['HSN'] === '85076000')!;
        // Table 12 is net of the credit note (1800 - 180).
        assert.equal(hsnLi['Integrated Tax Amount'], '1620.00');
        assert.equal(hsnLi['Central Tax Amount'], '0.00');

        assert.equal(result.cdnr.length, 1);
        assert.equal(result.cdnr[0]['Note Number'], 'CN-001');
        // CDNR carries positive note values; Note Type 'C' marks the reduction.
        assert.equal(result.cdnr[0]['Note Type'], 'C');
        assert.equal(result.cdnr[0]['Taxable Value'], '1000.00');
    });

    it('returns empty tables for a single Composition firm', () => {
        const compOnly = [
            makeTxn({ id: 'C1', firmId: 'FIRM002', taxRegime: 'Composition', taxAmount: 0, total: 10000 }),
            makeTxn({ id: 'C2', firmId: 'FIRM002', type: 'Return', taxRegime: 'Composition', taxAmount: 0, total: 2000 }),
        ];

        const result = buildGstr1CsvTables(buildGstr1Report(compOnly, COMPOSITION_FIRM, PRODUCT_TYPES));
        assert.equal(result.b2b.length, 0);
        assert.equal(result.b2cs.length, 0);
        assert.equal(result.hsn.length, 0);
        assert.equal(result.cdnr.length, 0);
    });
});

describe('computeCmp08 Composition reporting', () => {
    it('computes net turnover after returns, Composition tax at firm rate, paise-exact CGST/SGST, and zero ITC', () => {
        const txns: Transaction[] = [
            makeTxn({ id: 'C1', firmId: 'FIRM002', taxRegime: 'Composition', taxAmount: 0, total: 10001 }),
            makeTxn({ id: 'C2', firmId: 'FIRM002', taxRegime: 'Composition', taxAmount: 0, total: 5000 }),
            makeTxn({ id: 'CR1', firmId: 'FIRM002', type: 'Return', taxRegime: 'Composition', taxAmount: 0, total: 2000 }),
            // Quotation must be ignored
            makeTxn({ id: 'CQ1', firmId: 'FIRM002', status: 'Quotation', taxRegime: 'Composition', taxAmount: 0, total: 9999 }),
            // Regular firm's transaction must be ignored
            makeTxn({ id: 'REG-OTHER', firmId: 'FIRM001', taxRegime: 'Regular', taxAmount: 1800, total: 11800 }),
        ];

        const summary = computeCmp08(txns, COMPOSITION_FIRM);
        assert.equal(summary.firmId, 'FIRM002');
        assert.equal(summary.compositionRate, 1);
        assert.equal(summary.grossOutwardTurnover, 15001);
        assert.equal(summary.salesReturns, 2000);
        assert.equal(summary.netOutwardTurnover, 13001);
        assert.equal(summary.taxPayable, 130.01);
        assert.equal(summary.cgstPayable, 65.01);
        assert.equal(summary.sgstPayable, 65);
        assert.equal(summary.inputTaxCredit, 0);
        assert.equal(summary.invoiceCount, 2);
        assert.equal(summary.returnCount, 1);
    });

    it('returns zeros when called with a Regular firm', () => {
        const txns = [
            makeTxn({ id: 'R1', firmId: 'FIRM001', taxRegime: 'Regular', taxAmount: 1800, total: 11800 }),
        ];
        const summary = computeCmp08(txns, REGULAR_FIRM);
        assert.equal(summary.netOutwardTurnover, 0);
        assert.equal(summary.taxPayable, 0);
        assert.equal(summary.inputTaxCredit, 0);
    });

    it('clamps taxPayable to zero if returns exceed gross sales in the period', () => {
        const txns = [
            makeTxn({ id: 'CR1', firmId: 'FIRM002', type: 'Return', taxRegime: 'Composition', taxAmount: 0, total: 5000 }),
        ];
        const summary = computeCmp08(txns, COMPOSITION_FIRM);
        assert.equal(summary.netOutwardTurnover, -5000);
        assert.equal(summary.taxPayable, 0);
        assert.equal(summary.cgstPayable, 0);
        assert.equal(summary.sgstPayable, 0);
        assert.equal(summary.inputTaxCredit, 0);
    });
});
