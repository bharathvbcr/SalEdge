import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    splitTaxAmount,
    calculateGSTSplit,
    roundPaise,
    getGstRateForHsn,
} from '../indianGST.ts';
import { computeGstr3b, buildGstr3bCsvRows } from '../utils/gstReports.ts';
import { mapExtractionToPrefill } from '../utils/purchaseOcr.ts';
import type { Purchase } from '../types.ts';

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
