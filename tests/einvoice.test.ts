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
    it('e-invoice applies to B2B when the turnover mandate is enabled — regardless of invoice value', () => {
        // Regression: old logic keyed on ₹50k invoice value, which is the
        // E-WAY BILL threshold; the e-invoice mandate is turnover-based.
        const smallB2B = { ...baseTransaction, total: 5000 };
        assert.equal(requiresEInvoice(smallB2B, true), true);
        assert.equal(requiresEInvoice(smallB2B, false), false);
    });

    it('B2C invoices never require an IRN even with the mandate on', () => {
        const b2c = { ...baseTransaction, customerGst: undefined };
        assert.equal(requiresEInvoice(b2c, true), false);
    });

    it('Composition sales never require an IRN even for B2B with mandate on', () => {
        const compB2B = { ...baseTransaction, taxRegime: 'Composition' as const };
        assert.equal(requiresEInvoice(compB2B, true), false);
    });

    it('e-way bill still keys on the ₹50k movement threshold for sales (including Composition)', () => {
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 49999 }), false);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 50000 }), true);
        assert.equal(requiresEWayBill({ ...baseTransaction, taxRegime: 'Composition' as const, total: 50000 }), true);
        assert.equal(requiresEWayBill({ ...baseTransaction, total: 99999, type: 'Return' as const }), false);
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
