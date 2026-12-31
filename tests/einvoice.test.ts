/**
 * E-invoice integrity: a failed live GSP call must NEVER silently fall back
 * to fabricated IRNs — it must reject. Mock output must be distinctly marked.
 */
(globalThis as Record<string, unknown>).localStorage = {
    getItem: () => null,
    setItem: () => { },
    removeItem: () => { },
};

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    generateEInvoice,
    generateEWayBill,
    isEInvoiceEligible,
    cancelEInvoice,
    cancelEWayBill,
    getCancellationWindowStatus,
    requiresEInvoice,
    requiresEWayBill,
    isValidIrn,
} from '../utils/eInvoiceService.ts';
import type { Transaction } from '../types.ts';

const baseTransaction = {
    id: 'TRN-test',
    firmId: 'FIRM001',
    type: 'Sale' as const,
    date: new Date().toISOString(),
    customerName: 'Test Buyer',
    customerGst: '07AAAAA0000A1Z5',
    items: [],
    subtotal: 60000,
    discount: { type: 'fixed' as const, value: 0 },
    taxRegime: 'Regular' as const,
    taxAmount: 0,
    total: 60000,
    payments: [],
    status: 'Paid' as const,
} as Transaction;

describe('generateEInvoice', () => {
    beforeEach(() => {
        // Simulate an unreachable server/GSP for every live-mode test.
        (globalThis as { fetch?: unknown }).fetch = async () => {
            throw new Error('network down');
        };
    });

    it('LIVE mode REJECTS on failure instead of fabricating an IRN', async () => {
        await assert.rejects(
            () => generateEInvoice(baseTransaction, 'live'),
            /network down/,
        );
    });

    it('mock output is explicitly marked MockGenerated (never "Generated")', async () => {
        const result = await generateEInvoice(baseTransaction, 'mock');
        assert.equal(result.status, 'MockGenerated');
        assert.ok(isValidIrn(result.irn));
        assert.match(result.ackNo, /^\d{1,15}$/);
    });

    it('rejects Composition transactions in both mock and live modes', async () => {
        const compTx = { ...baseTransaction, taxRegime: 'Composition' as const };
        await assert.rejects(() => generateEInvoice(compTx, 'mock'), /Composition/i);
        await assert.rejects(() => generateEInvoice(compTx, 'live'), /Composition/i);
    });
});

describe('generateEWayBill', () => {
    beforeEach(() => {
        (globalThis as { fetch?: unknown }).fetch = async () => {
            throw new Error('network down');
        };
    });

    it('LIVE mode rejects loudly on failure', async () => {
        await assert.rejects(
            () => generateEWayBill(baseTransaction, 'live'),
            /network down/,
        );
    });

    it('mock output is explicitly marked MockGenerated', async () => {
        const result = await generateEWayBill(baseTransaction, 'mock');
        assert.equal(result.status, 'MockGenerated');
        assert.match(result.eWayBillNo, /^\d{12}$/);
    });
});

describe('applicability rules', () => {
    it('e-invoice applies to B2B Regular sales when the turnover mandate is enabled — regardless of invoice value', () => {
        // Regression: old logic keyed on ₹50k invoice value, which is the
        // E-WAY BILL threshold; the e-invoice mandate is turnover-based.
        const smallB2B = { ...baseTransaction, total: 5000 };
        assert.equal(isEInvoiceEligible(smallB2B), true);
        assert.equal(requiresEInvoice(smallB2B, true), true);
        assert.equal(requiresEInvoice(smallB2B, false), false);
    });

    it('e-invoice applies to B2B Regular Return credit notes when the turnover mandate is enabled', () => {
        const b2bReturn = { ...baseTransaction, type: 'Return' as const, total: -5000 };
        assert.equal(isEInvoiceEligible(b2bReturn), true);
        assert.equal(requiresEInvoice(b2bReturn, true), true);
        assert.equal(requiresEInvoice(b2bReturn, false), false);
    });

    it('B2C and whitespace-only GSTIN invoices never qualify for an IRN', () => {
        const b2c = { ...baseTransaction, customerGst: undefined };
        const emptyGst = { ...baseTransaction, customerGst: '' };
        const whitespaceGst = { ...baseTransaction, customerGst: '   \t  ' };
        assert.equal(isEInvoiceEligible(b2c), false);
        assert.equal(requiresEInvoice(b2c, true), false);
        assert.equal(isEInvoiceEligible(emptyGst), false);
        assert.equal(requiresEInvoice(emptyGst, true), false);
        assert.equal(isEInvoiceEligible(whitespaceGst), false);
        assert.equal(requiresEInvoice(whitespaceGst, true), false);
    });

    it('Quotations and Composition bills never qualify for an IRN even with B2B GSTIN and mandate on', () => {
        const quotation = { ...baseTransaction, status: 'Quotation' as const };
        const compositionSale = { ...baseTransaction, taxRegime: 'Composition' as const };
        const compositionReturn = { ...baseTransaction, type: 'Return' as const, taxRegime: 'Composition' as const };
        assert.equal(isEInvoiceEligible(quotation), false);
        assert.equal(requiresEInvoice(quotation, true), false);
        assert.equal(isEInvoiceEligible(compositionSale), false);
        assert.equal(requiresEInvoice(compositionSale, true), false);
        assert.equal(isEInvoiceEligible(compositionReturn), false);
        assert.equal(requiresEInvoice(compositionReturn, true), false);
    });

    it('e-way bill keys on ₹50k threshold or interstate movement for non-quotation sales (including Composition) and returns', () => {
        // Intrastate sales (Regular & Composition)
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 49999, isInterstate: false }), false);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 50000, isInterstate: false }), true);
        assert.equal(requiresEWayBill({ ...baseTransaction, taxRegime: 'Composition' as const, total: 50000, isInterstate: false }), true);

        // Interstate sales under ₹50k
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 1000, isInterstate: true }), true);

        // High-value and interstate Quotations are excluded
        assert.equal(requiresEWayBill({ ...baseTransaction, status: 'Quotation' as const, total: 100000, isInterstate: true }), false);

        // Returns (positive or negative totals)
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 99999, type: 'Return' as const }), true);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: -50000, type: 'Return' as const }), true);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: -49999, type: 'Return' as const, isInterstate: false }), false);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: -5000, type: 'Return' as const, isInterstate: true }), true);
    });
});

describe('cancellation helpers and 24-hour window', () => {
    it('enforces 24-hour cancellation window accurately', () => {
        const recent = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const expired = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

        const recentWin = getCancellationWindowStatus(recent);
        assert.equal(recentWin.canCancel, true);
        assert.match(recentWin.label, /left to cancel/);

        const expiredWin = getCancellationWindowStatus(expired);
        assert.equal(expiredWin.canCancel, false);
        assert.match(expiredWin.label, /expired/i);
    });

    it('cancels mock IRN and E-Way Bill when reason and remarks are provided', async () => {
        const irn = 'b'.repeat(64);
        const now = new Date().toISOString();
        const irnRes = await cancelEInvoice(
            { transactionId: baseTransaction.id, irn, ackDate: now, reasonCode: '2', remarks: 'Wrong GSTIN' },
            'mock'
        );
        assert.equal(irnRes.status, 'Cancelled');
        assert.equal(irnRes.irn, irn);

        const ewbRes = await cancelEWayBill(
            { transactionId: baseTransaction.id, eWayBillNo: '123456789012', eWayBillDate: now, reasonCode: '1', remarks: 'Duplicate entry' },
            'mock'
        );
        assert.equal(ewbRes.status, 'Cancelled');
        assert.equal(ewbRes.eWayBillNo, '123456789012');
    });

    it('rejects cancellation when remarks are empty or 24-hour window expired', async () => {
        const expired = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
        await assert.rejects(
            () => cancelEInvoice({ transactionId: baseTransaction.id, irn: 'b'.repeat(64), ackDate: expired, reasonCode: '1', remarks: 'Late' }, 'mock'),
            /24 hours/i
        );
        await assert.rejects(
            () => cancelEInvoice({ transactionId: baseTransaction.id, irn: 'b'.repeat(64), ackDate: new Date().toISOString(), reasonCode: '1', remarks: '   ' }, 'mock'),
            /remarks/i
        );
    });
});
