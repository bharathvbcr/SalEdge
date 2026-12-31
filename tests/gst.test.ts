import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    splitTaxAmount,
    calculateGSTSplit,
    roundPaise,
    getGstRateForHsn,
    isValidIndianStateCode,
    resolveGstMetadata,
    resolvePlaceOfSupply,
    isInterstateTransaction,
    getReceiptDocumentTitle,
} from '../indianGST.ts';
import { computeGstr3b, buildGstr3bCsvRows } from '../utils/gstReports.ts';
import { mapExtractionToPrefill } from '../utils/purchaseOcr.ts';
import type { Purchase } from '../types.ts';
import { buildReceiptGstRows } from '../utils/salePricing.ts';

describe('roundPaise', () => {
    it('rounds half-away-from-zero to two decimals', () => {
        assert.equal(roundPaise(5.005), 5.01);
        assert.equal(roundPaise(2.675), 2.68);
        assert.equal(roundPaise(-5.005), -5.01);
        assert.equal(roundPaise(10), 10);
        assert.equal(roundPaise(0.0049999), 0);
    });
});

describe('splitTaxAmount reconciliation', () => {
    it('halves always sum EXACTLY to the total (₹10.01 case)', () => {
        const split = splitTaxAmount(10.01, false);
        assert.equal(split.cgst + split.sgst, split.total);
        // The classic float bug: both halves rounded independently gave 5.01 + 5.01 = 10.02.
        assert.deepEqual([split.cgst, split.sgst], [5.01, 5]);
    });

    it('odd paise remainder lands on CGST deterministically', () => {
        for (const total of [1.99, 3.33, 7.77, 100.01, 999.99]) {
            const s = splitTaxAmount(total, false);
            // Reconciliation holds at the paise level (binary float addition of
            // two exact paise values can still carry representation noise).
            assert.equal((s.cgst + s.sgst).toFixed(2), total.toFixed(2), `total ${total}`);
            assert.ok(s.cgst >= s.sgst);
        }
    });

    it('interstate puts everything on IGST', () => {
        const s = splitTaxAmount(1234.56, true);
        assert.deepEqual([s.cgst, s.sgst, s.igst], [0, 0, 1234.56]);
    });

    it('negative (return) amounts keep sign consistency', () => {
        const s = splitTaxAmount(-10.01, false);
        assert.equal(s.cgst + s.sgst, -10.01);
    });
});

describe('calculateGSTSplit', () => {
    it('computes paise-exact tax and reconciling halves', () => {
        // 28% on ₹10,000 inclusive? No — this helper taxes an exclusive amount.
        const s = calculateGSTSplit(10000, 28, false);
        assert.equal(s.total, 2800);
        assert.equal(s.cgst + s.sgst, s.total);

        const odd = calculateGSTSplit(333.33, 18, false);
        assert.equal(odd.total, roundPaise(333.33 * 0.18));
        assert.equal(odd.cgst + odd.sgst, odd.total);
    });
});

describe('getGstRateForHsn', () => {
    it('maps HSN codes to statutory rates', () => {
        assert.equal(getGstRateForHsn('8507'), 28);
        assert.equal(getGstRateForHsn('85076000'), 18);
        assert.equal(getGstRateForHsn('8541'), 12);
        assert.equal(getGstRateForHsn('unknown'), undefined);
        assert.equal(getGstRateForHsn(undefined), undefined);
    });
});

describe('GSTR-3B ITC head splits and CSV output', () => {
    it('splits intrastate purchase tax evenly into itcCgst and itcSgst with paise-exact reconciliation', () => {
        const intrastatePurchase: Purchase = {
            id: 'P-LOCAL', supplierId: 'S-KA', firmId: 'F-KA', supplierInvoiceNumber: 'KA-001',
            date: '2026-06-15', entryDate: '2026-06-15T10:00:00Z',
            status: 'Received', paymentStatus: 'Paid', paidAmount: 65.62,
            isInterstate: false, placeOfSupply: '29',
            items: [{
                productTypeId: 'PT1', type: 'New', quantity: 1, unitPrice: 55.61, mrp: 80,
                taxRate: 18, taxAmount: 10.01, total: 65.62,
            }],
            subtotal: 55.61, totalTax: 10.01, totalAmount: 65.62,
        };
        const summary = computeGstr3b([], [intrastatePurchase]);
        assert.equal(summary.inputTaxCredit, 10.01);
        assert.equal(summary.itcCgst, 5.01);
        assert.equal(summary.itcSgst, 5);
        assert.equal(summary.itcIgst, 0);
        assert.equal((summary.itcCgst + summary.itcSgst).toFixed(2), summary.inputTaxCredit.toFixed(2));

        const rows = buildGstr3bCsvRows(summary);
        const itcCgstRow = rows.find(r => r.Section === 'ITC CGST');
        const itcSgstRow = rows.find(r => r.Section === 'ITC SGST');
        const itcIgstRow = rows.find(r => r.Section === 'ITC IGST');
        assert.equal(itcCgstRow?.Tax, '5.01');
        assert.equal(itcSgstRow?.Tax, '5.00');
        assert.equal(itcIgstRow?.Tax, '0.00');
    });

    it('derives interstate flags, HSN default rates, and paise-exact splits during OCR prefill', () => {
        const prefill = mapExtractionToPrefill(
            {
                supplierName: 'Maharashtra Distributors',
                supplierGstin: '27AABCU9603R1ZM',
                supplierInvoiceNumber: 'OCR-27-1',
                date: '2026-06-15',
                items: [{ description: 'Exide 150Ah', quantity: 2, unitPrice: 10000 }],
                confidence: 'high',
                warnings: [],
            },
            {
                suppliers: [{ id: 'S1', name: 'Maharashtra Distributors', contactPerson: 'A', phone: '9', gstin: '27AABCU9603R1ZM' }],
                productTypes: [{
                    id: 'PT1', brandName: 'Exide', name: '150Ah', category: 'Inverter', hsnCode: '8507',
                    specifications: { capacity: '150Ah', voltage: '12V' },
                }],
                firmGstin: '29AABCU9603R1ZK',
            },
        );
        assert.equal(prefill.isInterstate, true);
        assert.equal(prefill.placeOfSupply, '27');
        assert.equal(prefill.items.length, 1);
        assert.equal(prefill.items[0].hsnCode, '8507');
        assert.equal(prefill.items[0].taxRate, 28);
        assert.equal(prefill.items[0].taxAmount, 5600);
        assert.equal(prefill.items[0].igstAmount, 5600);
        assert.equal(prefill.items[0].cgstAmount, 0);
        assert.equal(prefill.items[0].sgstAmount, 0);
    });
});

describe('isValidIndianStateCode', () => {
    it('validates 2-digit GST state codes against INDIAN_STATES', () => {
        assert.equal(isValidIndianStateCode('29'), true);
        assert.equal(isValidIndianStateCode('27'), true);
        assert.equal(isValidIndianStateCode('07'), true);
        assert.equal(isValidIndianStateCode('99'), false);
        assert.equal(isValidIndianStateCode(''), false);
        assert.equal(isValidIndianStateCode(undefined), false);
    });
});

describe('resolveGstMetadata basics', () => {
    it('resolves explicit state override over buyer GSTIN and seller state', () => {
        const res = resolveGstMetadata({
            placeOfSupply: '27',
            customerGst: '',
            sellerGstin: '29ABCDE1234F1Z5',
        });
        assert.equal(res.placeOfSupply, '27');
        assert.equal(res.isInterstate, true);
    });
});

describe('resolvePlaceOfSupply', () => {
    it('honors manual place of supply for unregistered interstate buyers without GSTIN', () => {
        const sellerGstin = '29ABCDE1234F1Z5'; // Karnataka (29)
        const resolved = resolvePlaceOfSupply('27', '', sellerGstin); // Maharashtra (27)
        assert.equal(resolved, '27');
        assert.equal(isInterstateTransaction('29', resolved!), true);
    });

    it('falls back to customerGst state code when manual placeOfSupply is blank', () => {
        assert.equal(resolvePlaceOfSupply('', '33ABCDE1234F1Z5', '29ABCDE1234F1Z5'), '33');
    });

    it('falls back to seller state when both placeOfSupply and customerGst are blank', () => {
        assert.equal(resolvePlaceOfSupply('', '', '29ABCDE1234F1Z5'), '29');
        assert.equal(resolvePlaceOfSupply(undefined, undefined, '29'), '29');
    });

    it('returns undefined when no state information is available', () => {
        assert.equal(resolvePlaceOfSupply('', '', ''), undefined);
    });
});

describe('getReceiptDocumentTitle', () => {
    it('maps all four GST receipt document types accurately', () => {
        assert.equal(getReceiptDocumentTitle({ status: 'Quotation', type: 'Sale', taxRegime: 'Regular' }), 'Quotation');
        assert.equal(getReceiptDocumentTitle({ status: 'Quotation', type: 'Sale', taxRegime: 'Composition' }), 'Quotation');
        assert.equal(getReceiptDocumentTitle({ status: 'Paid', type: 'Return', taxRegime: 'Regular' }), 'Credit Note');
        assert.equal(getReceiptDocumentTitle({ status: 'Paid', type: 'Return', taxRegime: 'Composition' }), 'Credit Note');
        assert.equal(getReceiptDocumentTitle({ status: 'Paid', type: 'Sale', taxRegime: 'Composition' }), 'Bill of Supply');
        assert.equal(getReceiptDocumentTitle({ status: 'Paid', type: 'Sale', taxRegime: 'Regular' }), 'Tax Invoice');
        assert.equal(getReceiptDocumentTitle({ status: 'Due', type: 'Sale', taxRegime: 'Regular' }), 'Tax Invoice');
    });
});

describe('buildReceiptGstRows', () => {
    it('shows one rate pair for uniform-rate intrastate items and preserves stored splits', () => {
        const rows = buildReceiptGstRows({
            items: [{ price: 11800, quantity: 1, hsnCode: '85076000' }], // 18% lithium
            total: 11800,
            taxAmount: 1800,
            taxRegime: 'Regular',
            fallbackGstRate: 28, // firm default is 28%, but item is 18%
            isInterstate: false,
            totalCgst: 900,
            totalSgst: 900,
            totalIgst: 0,
        });
        assert.deepEqual(rows, [
            { label: 'CGST (9%)', rate: 9, amount: 900 },
            { label: 'SGST (9%)', rate: 9, amount: 900 },
        ]);
    });

    it('shows one IGST row for uniform-rate interstate items and preserves stored IGST', () => {
        const rows = buildReceiptGstRows({
            items: [{ price: 11800, quantity: 1, hsnCode: '85076000' }],
            total: 11800,
            taxAmount: 1800,
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            isInterstate: true,
            totalCgst: 0,
            totalSgst: 0,
            totalIgst: 1800,
        });
        assert.deepEqual(rows, [
            { label: 'IGST (18%)', rate: 18, amount: 1800 },
        ]);
    });

    it('emits per-rate CGST/SGST rows for mixed-rate intrastate invoices', () => {
        // 18% lithium (₹11,800 -> ₹1,800 tax) + 28% lead-acid (₹12,800 -> ₹2,800 tax)
        const rows = buildReceiptGstRows({
            items: [
                { price: 12800, quantity: 1, hsnCode: '8507' },
                { price: 11800, quantity: 1, hsnCode: '85076000' },
            ],
            total: 24600,
            taxAmount: 4600,
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            isInterstate: false,
            totalCgst: 2300,
            totalSgst: 2300,
            totalIgst: 0,
        });
        assert.deepEqual(rows, [
            { label: 'CGST (9%)', rate: 9, amount: 900 },
            { label: 'SGST (9%)', rate: 9, amount: 900 },
            { label: 'CGST (14%)', rate: 14, amount: 1400 },
            { label: 'SGST (14%)', rate: 14, amount: 1400 },
        ]);
    });

    it('emits per-rate IGST rows for mixed-rate interstate invoices', () => {
        const rows = buildReceiptGstRows({
            items: [
                { price: 12800, quantity: 1, hsnCode: '8507' },
                { price: 11800, quantity: 1, hsnCode: '85076000' },
            ],
            total: 24600,
            taxAmount: 4600,
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            isInterstate: true,
            totalCgst: 0,
            totalSgst: 0,
            totalIgst: 4600,
        });
        assert.deepEqual(rows, [
            { label: 'IGST (18%)', rate: 18, amount: 1800 },
            { label: 'IGST (28%)', rate: 28, amount: 2800 },
        ]);
    });

    it('falls back to firm default rate for legacy items without hsnCode or gstRate while keeping stored splits', () => {
        const rows = buildReceiptGstRows({
            items: [{ price: 10000, quantity: 1 }],
            total: 10000,
            taxAmount: 2187.5,
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            isInterstate: false,
            totalCgst: 1093.75,
            totalSgst: 1093.75,
            totalIgst: 0,
        });
        assert.deepEqual(rows, [
            { label: 'CGST (14%)', rate: 14, amount: 1093.75 },
            { label: 'SGST (14%)', rate: 14, amount: 1093.75 },
        ]);
    });

    it('prefers persisted taxBuckets over re-deriving rates', () => {
        const rows = buildReceiptGstRows({
            items: [{ price: 11800, quantity: 1 }],
            total: 11800,
            taxAmount: 1800,
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            isInterstate: false,
            taxBuckets: [{ rate: 18, taxableValue: 10000, cgstAmount: 900, sgstAmount: 900, igstAmount: 0, taxAmount: 1800, lineTotal: 11800 }],
        });
        assert.deepEqual(rows, [
            { label: 'CGST (9%)', rate: 9, amount: 900 },
            { label: 'SGST (9%)', rate: 9, amount: 900 },
        ]);
    });

    it('returns empty rows for Composition regime or zero tax', () => {
        assert.deepEqual(buildReceiptGstRows({
            items: [{ price: 10000, quantity: 1, hsnCode: '8507' }],
            total: 10000,
            taxAmount: 0,
            taxRegime: 'Composition',
            fallbackGstRate: 28,
            isInterstate: false,
        }), []);
    });
});
