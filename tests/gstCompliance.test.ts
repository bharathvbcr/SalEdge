import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';
import {
    COMPOSITION_RULE_49_DECLARATION,
    extractStateCode,
    resolveSupplyStateCodes,
    isInterstateCompositionSupply,
    isBillOfSupply,
    getReceiptDocumentTitle,
    isEInvoiceEligible,
    isEInvoiceRequired,
    validateTransactionGstCompliance,
    findAlternativeRegularFirm,
    findLegacyRegimeMismatches,
} from '../utils/gstCompliance.ts';
import { INITIAL_TRANSACTIONS } from '../constants.ts';
import type { Firm, Transaction } from '../types.ts';

const regularFirm: Firm = {
    id: 'FIRM001',
    shopDetails: {
        name: 'Usha Traders',
        address: 'Delhi',
        phone: '9999999999',
        email: 'usha@example.com',
        gstin: '07AAAAA0000A1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const compositionFirm: Firm = {
    id: 'FIRM002',
    shopDetails: {
        name: 'Bharath Battery Care',
        address: 'Delhi',
        phone: '8888888888',
        email: 'bharath@example.com',
        gstin: '07BBBBB1111B1Z6',
    },
    financials: {
        taxRegime: 'Composition',
        gstRate: 1,
        currencySymbol: '₹',
    },
};

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'TRN-TEST',
        firmId: 'FIRM001',
        type: 'Sale',
        date: '2026-01-10T10:00:00Z',
        customerName: 'Test Customer',
        items: [],
        subtotal: 10000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1800,
        total: 10000,
        payments: [{ method: 'Cash', amount: 10000 }],
        status: 'Paid',
        ...overrides,
    };
}

describe('utils/gstCompliance unit tests', () => {
    it('extractStateCode validates 2-digit state codes and ignores placeholders', () => {
        assert.equal(extractStateCode('07AAAAA0000A1Z5'), '07');
        assert.equal(extractStateCode('27'), '27');
        assert.equal(extractStateCode(' 29 '), '29');
        assert.equal(extractStateCode('YOUR_GSTIN_FOR_USHA'), null);
        assert.equal(extractStateCode(''), null);
        assert.equal(extractStateCode(undefined), null);
    });

    it('resolveSupplyStateCodes detects interstate via customerGst and via placeOfSupply', () => {
        const viaGst = resolveSupplyStateCodes({
            sellerGstin: '07AAAAA0000A1Z5',
            customerGst: '27CCCCC2222C1Z7',
            placeOfSupply: '',
        });
        assert.equal(viaGst.sellerStateCode, '07');
        assert.equal(viaGst.buyerStateCode, '27');
        assert.equal(viaGst.isInterstate, true);

        const viaPos = resolveSupplyStateCodes({
            sellerGstin: '07AAAAA0000A1Z5',
            customerGst: '',
            placeOfSupply: '27',
        });
        assert.equal(viaPos.sellerStateCode, '07');
        assert.equal(viaPos.buyerStateCode, '27');
        assert.equal(viaPos.isInterstate, true);

        const intrastate = resolveSupplyStateCodes({
            sellerGstin: '07AAAAA0000A1Z5',
            customerGst: '',
            placeOfSupply: '07',
        });
        assert.equal(intrastate.isInterstate, false);
    });

    it('isInterstateCompositionSupply blocks interstate Composition via customerGst, placeOfSupply, or flag', () => {
        assert.equal(
            isInterstateCompositionSupply({
                taxRegime: 'Composition',
                sellerGstin: '07BBBBB1111B1Z6',
                customerGst: '27CCCCC2222C1Z7',
            }),
            true
        );
        assert.equal(
            isInterstateCompositionSupply({
                taxRegime: 'Composition',
                sellerGstin: '07BBBBB1111B1Z6',
                customerGst: '',
                placeOfSupply: '27',
            }),
            true
        );
        assert.equal(
            isInterstateCompositionSupply({
                taxRegime: 'Composition',
                isInterstate: true,
            }),
            true
        );
        assert.equal(
            isInterstateCompositionSupply({
                taxRegime: 'Composition',
                sellerGstin: '07BBBBB1111B1Z6',
                placeOfSupply: '07',
            }),
            false
        );
        assert.equal(
            isInterstateCompositionSupply({
                taxRegime: 'Regular',
                sellerGstin: '07AAAAA0000A1Z5',
                placeOfSupply: '27',
            }),
            false
        );
    });

    it('Bill of Supply and receipt document title rules', () => {
        assert.equal(COMPOSITION_RULE_49_DECLARATION, 'composition taxable person, not eligible to collect tax on supplies');

        const compSale = makeTx({ firmId: 'FIRM002', taxRegime: 'Composition', taxAmount: 0 });
        assert.equal(isBillOfSupply(compSale), true);
        assert.equal(getReceiptDocumentTitle(compSale), 'Bill of Supply');

        const regSale = makeTx({ firmId: 'FIRM001', taxRegime: 'Regular' });
        assert.equal(isBillOfSupply(regSale), false);
        assert.equal(getReceiptDocumentTitle(regSale), 'Tax Invoice');

        const quote = makeTx({ firmId: 'FIRM002', taxRegime: 'Composition', status: 'Quotation' });
        assert.equal(isBillOfSupply(quote), false);
        assert.equal(getReceiptDocumentTitle(quote), 'Quotation');
    });

    it('E-Invoice eligibility and requirement exclude Composition sales', () => {
        const compB2B = makeTx({
            firmId: 'FIRM002',
            taxRegime: 'Composition',
            customerGst: '07DDDDD3333D1Z8',
        });
        assert.equal(isEInvoiceEligible(compB2B), false);
        assert.equal(isEInvoiceRequired(compB2B, true), false);

        const regB2B = makeTx({
            firmId: 'FIRM001',
            taxRegime: 'Regular',
            customerGst: '07DDDDD3333D1Z8',
        });
        assert.equal(isEInvoiceEligible(regB2B), true);
        assert.equal(isEInvoiceRequired(regB2B, true), true);
        assert.equal(isEInvoiceRequired(regB2B, false), false);
    });

    it('validateTransactionGstCompliance enforces regime parity and blocks interstate Composition', () => {
        const regimeMismatch = validateTransactionGstCompliance(
            makeTx({ firmId: 'FIRM001', taxRegime: 'Composition' }),
            regularFirm
        );
        assert.equal(regimeMismatch.valid, false);
        assert.equal(regimeMismatch.code, 'REGIME_MISMATCH');

        const interstateViaGst = validateTransactionGstCompliance(
            makeTx({
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                customerGst: '27CCCCC2222C1Z7',
            }),
            compositionFirm
        );
        assert.equal(interstateViaGst.valid, false);
        assert.equal(interstateViaGst.code, 'INTERSTATE_COMPOSITION');

        const interstateViaPos = validateTransactionGstCompliance(
            makeTx({
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                customerGst: '',
                placeOfSupply: '27',
            }),
            compositionFirm
        );
        assert.equal(interstateViaPos.valid, false);
        assert.equal(interstateViaPos.code, 'INTERSTATE_COMPOSITION');

        const validLocalComp = validateTransactionGstCompliance(
            makeTx({
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                placeOfSupply: '07',
                taxAmount: 0,
            }),
            compositionFirm
        );
        assert.equal(validLocalComp.valid, true);

        const validInterstateReg = validateTransactionGstCompliance(
            makeTx({
                firmId: 'FIRM001',
                taxRegime: 'Regular',
                placeOfSupply: '27',
            }),
            regularFirm
        );
        assert.equal(validInterstateReg.valid, true);
    });

    it('findAlternativeRegularFirm finds a Regular firm for switching', () => {
        const alt = findAlternativeRegularFirm([regularFirm, compositionFirm], 'FIRM002');
        assert.equal(alt?.id, 'FIRM001');
        assert.equal(findAlternativeRegularFirm([compositionFirm], 'FIRM002'), undefined);
    });

    it('findLegacyRegimeMismatches detects conflicts and seed data has zero mismatches', () => {
        const legacy = [
            makeTx({ id: 'OLD1', firmId: 'FIRM001', taxRegime: 'Composition', taxAmount: 0 }),
            makeTx({ id: 'OLD2', firmId: 'FIRM002', taxRegime: 'Regular', taxAmount: 990 }),
            makeTx({ id: 'OK1', firmId: 'FIRM001', taxRegime: 'Regular' }),
        ];
        const mismatches = findLegacyRegimeMismatches(legacy, [regularFirm, compositionFirm]);
        assert.equal(mismatches.length, 2);
        assert.deepEqual(
            mismatches.map(m => m.transaction.id),
            ['OLD1', 'OLD2']
        );

        // Fresh seed data in constants.ts must have zero mismatches against FIRM001 (Regular) & FIRM002 (Composition).
        const seedMismatches = findLegacyRegimeMismatches(INITIAL_TRANSACTIONS, [
            regularFirm,
            compositionFirm,
        ]);
        assert.equal(seedMismatches.length, 0);
    });
});

function createMockRes() {
    let statusCode = 200;
    let body: unknown = undefined;
    const res = {
        status(code: number) {
            statusCode = code;
            return res;
        },
        json(payload: unknown) {
            body = payload;
            return res;
        },
    } as unknown as Response;
    return {
        res,
        getStatus: () => statusCode,
        getBody: () => body as Record<string, unknown>,
    };
}

describe('server GST compliance handlers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-gst-compliance-'));
    let dbModule: typeof import('../server/db.ts');
    let dataRoutes: typeof import('../server/routes/data.ts');
    let einvoiceRoutes: typeof import('../server/routes/einvoice.ts');

    before(async () => {
        process.env.DATABASE_PATH = path.join(tmpDir, 'test.sqlite');
        dbModule = await import('../server/db.ts');
        dataRoutes = await import('../server/routes/data.ts');
        einvoiceRoutes = await import('../server/routes/einvoice.ts');
        dbModule.initDb();
        dbModule.setWorkspaceData('live', 'config', {
            firms: [regularFirm, compositionFirm],
            preferences: { defaultFirmId: 'FIRM001' },
        });
    });

    after(() => {
        dbModule?.closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('rejects newly appended interstate Composition and regime-mismatched transactions', () => {
        // Seed one legacy mismatched transaction directly in DB (simulating pre-fix data).
        const legacyTx = makeTx({
            id: 'LEGACY-001',
            firmId: 'FIRM001',
            taxRegime: 'Composition',
            taxAmount: 0,
        });
        const v1 = dbModule.putWorkspaceDataStrict('live', 'transactions', [legacyTx]);
        assert.equal(v1.ok, true);

        // Editing an unrelated field on the grandfathered legacy record MUST succeed.
        const grandfatheredRes = createMockRes();
        dataRoutes.putDataHandler(
            {
                params: { key: 'transactions' },
                body: {
                    version: v1.version,
                    value: [{ ...legacyTx, notes: 'Reviewed by owner' }],
                },
            } as unknown as Request,
            grandfatheredRes.res
        );
        assert.equal(grandfatheredRes.getStatus(), 200);
        const v2 = grandfatheredRes.getBody().version as number;

        // Appending a NEW regime-mismatched transaction MUST be rejected with 400.
        const mismatchRes = createMockRes();
        dataRoutes.putDataHandler(
            {
                params: { key: 'transactions' },
                body: {
                    version: v2,
                    value: [
                        { ...legacyTx, notes: 'Reviewed by owner' },
                        makeTx({ id: 'NEW-MISMATCH', firmId: 'FIRM001', taxRegime: 'Composition', taxAmount: 0 }),
                    ],
                },
            } as unknown as Request,
            mismatchRes.res
        );
        assert.equal(mismatchRes.getStatus(), 400);
        assert.equal(mismatchRes.getBody().code, 'REGIME_MISMATCH');

        // Appending a NEW interstate Composition transaction MUST be rejected with 400.
        const interstateRes = createMockRes();
        dataRoutes.putDataHandler(
            {
                params: { key: 'transactions' },
                body: {
                    version: v2,
                    value: [
                        { ...legacyTx, notes: 'Reviewed by owner' },
                        makeTx({
                            id: 'NEW-INTERSTATE',
                            firmId: 'FIRM002',
                            taxRegime: 'Composition',
                            taxAmount: 0,
                            placeOfSupply: '27',
                        }),
                    ],
                },
            } as unknown as Request,
            interstateRes.res
        );
        assert.equal(interstateRes.getStatus(), 400);
        assert.equal(interstateRes.getBody().code, 'INTERSTATE_COMPOSITION');

        // Appending a valid intrastate Composition transaction MUST succeed.
        const validRes = createMockRes();
        dataRoutes.putDataHandler(
            {
                params: { key: 'transactions' },
                body: {
                    version: v2,
                    value: [
                        { ...legacyTx, notes: 'Reviewed by owner' },
                        makeTx({
                            id: 'NEW-VALID-COMP',
                            firmId: 'FIRM002',
                            taxRegime: 'Composition',
                            taxAmount: 0,
                            placeOfSupply: '07',
                        }),
                    ],
                },
            } as unknown as Request,
            validRes.res
        );
        assert.equal(validRes.getStatus(), 200);
    });

    it('generateEInvoiceHandler rejects Composition transactions with 400 before calling GSP', () => {
        const res = createMockRes();
        einvoiceRoutes.generateEInvoiceHandler(
            {
                body: {
                    transaction: makeTx({
                        id: 'COMP-EINV',
                        firmId: 'FIRM002',
                        taxRegime: 'Composition',
                        customerGst: '07DDDDD3333D1Z8',
                    }),
                },
            } as unknown as Request,
            res.res
        );
        assert.equal(res.getStatus(), 400);
        assert.match(String(res.getBody().error), /Composition/i);
    });
});
