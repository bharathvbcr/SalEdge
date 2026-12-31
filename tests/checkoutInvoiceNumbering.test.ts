import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Isolate DB before importing server/db.ts (static ESM imports hoist above assignments,
// so server modules are loaded dynamically inside before() after env vars are set).
const UNIT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-checkout-unit-'));
process.env.DATABASE_PATH = path.join(UNIT_TMP, 'unit.sqlite');
process.env.BSMS_DATA_DIR = UNIT_TMP;

import type * as DbModule from '../server/db.js';
import type * as CheckoutModule from '../server/services/checkout.js';
import {
    getIndianFinancialYear,
    validateInvoiceNumber,
    validateInvoiceNumberingSettings,
    getDefaultInvoiceNumbering,
} from '../utils/invoiceNumbering.ts';
import { buildGstr1Report } from '../utils/gstReports.ts';
import type { AppConfig, InventoryItem, ProductType, Transaction } from '../types.ts';

let initDb: typeof DbModule.initDb;
let closeDb: typeof DbModule.closeDb;
let setData: typeof DbModule.setData;
let getData: typeof DbModule.getData;
let getDb: typeof DbModule.getDb;
let listAuditLogs: typeof DbModule.listAuditLogs;
let executeCheckout: typeof CheckoutModule.executeCheckout;
let CheckoutError: typeof CheckoutModule.CheckoutError;

const TEST_CONFIG: AppConfig = {
    firms: [
        {
            id: 'FIRM001',
            shopDetails: {
                name: 'Usha Traders',
                address: '123 Battery Lane',
                phone: '9876543210',
                email: 'usha@example.com',
                gstin: '07AAACU1234A1Z5',
            },
            financials: {
                taxRegime: 'Regular',
                gstRate: 18,
                currencySymbol: '₹',
                invoiceNumbering: getDefaultInvoiceNumbering('FIRM001'),
            },
        },
        {
            id: 'FIRM002',
            shopDetails: {
                name: 'Bharath Battery Care',
                address: '456 Power St',
                phone: '9876500000',
                email: 'bharath@example.com',
                gstin: '07AAACB5678B1Z2',
            },
            financials: {
                taxRegime: 'Composition',
                gstRate: 1,
                currencySymbol: '₹',
                invoiceNumbering: getDefaultInvoiceNumbering('FIRM002'),
            },
        },
    ],
    preferences: {
        defaultDashboardView: 'last7',
        defaultLowStockAlert: 5,
        defaultFirmId: 'FIRM001',
        loyaltyProgram: {
            enabled: false,
            earnRate: 100,
            redemptionValue: 1,
            tiers: { silver: 0, gold: 20000, platinum: 50000 },
        },
    },
};

const TEST_PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT-1',
        brandName: 'Exide',
        name: 'InvaMaster 150Ah',
        category: 'Inverter',
        hsnCode: '85072000',
        specifications: { capacity: '150Ah', voltage: '12V' },
        defaultGuaranteeMonths: 36,
        defaultWarrantyMonths: 24,
    },
];

const ACTOR = { userId: 1, username: 'admin', role: 'admin' };

function makeSalePayload(overrides: Partial<Omit<Transaction, 'id'>> = {}): Omit<Transaction, 'id'> {
    return {
        firmId: 'FIRM001',
        type: 'Sale',
        date: '2026-05-15T10:00:00.000Z',
        customerName: 'Aarav Sharma',
        customerPhone: '9876543210',
        customerGst: '07AAACA1111A1Z1',
        items: [
            {
                id: 'INV-BULK-1',
                name: 'Exide InvaMaster 150Ah',
                quantity: 1,
                price: 12000,
                purchasePrice: 9500,
                serialNumbers: '',
                guaranteePeriodMonths: 36,
                warrantyPeriodMonths: 24,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85072000',
                gstRate: 28,
            },
        ],
        subtotal: 12000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2625,
        totalCgst: 1312.5,
        totalSgst: 1312.5,
        totalIgst: 0,
        total: 12000,
        payments: [{ method: 'Cash', amount: 12000 }],
        status: 'Paid',
        ...overrides,
    };
}

function getSequence(firmId: string, fyKey: string, docType: string): number {
    const row = getDb()
        .prepare('SELECT last_seq FROM invoice_sequences WHERE firm_id = ? AND financial_year = ? AND doc_type = ?')
        .get(firmId, fyKey, docType) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
}

describe('GST Rule 46 invoice numbering & FY boundaries', () => {
    it('computes Indian Financial Year across March 31 / April 1 boundary', () => {
        assert.equal(getIndianFinancialYear('2026-03-31T23:59:59.000Z').key, '2025-26');
        assert.equal(getIndianFinancialYear('2026-04-01T00:00:00.000Z').key, '2026-27');
        assert.equal(getIndianFinancialYear('2027-01-15T00:00:00.000Z').key, '2026-27');
    });

    it('enforces GST Rule 46 length (<= 16) and charset (alphanumeric, -, /)', () => {
        assert.equal(validateInvoiceNumber('INV/26-27/0001'), null);
        assert.equal(validateInvoiceNumber('1234567890123456'), null); // exactly 16
        assert.ok(validateInvoiceNumber('12345678901234567')); // 17 chars rejected
        assert.ok(validateInvoiceNumber('INV 26-27 0001')); // spaces rejected
        assert.ok(validateInvoiceNumber('INV#26/0001')); // # rejected
    });

    it('rejects firm numbering configs whose formatted output exceeds 16 characters', () => {
        const bad = getDefaultInvoiceNumbering('FIRM001');
        bad.fyFormat = 'YYYY-YY';
        bad.series.taxInvoice.prefix = 'VERYLONGPREFIX';
        const res = validateInvoiceNumberingSettings(bad, '2026-05-01');
        assert.equal(res.valid, false);
        assert.ok(res.errors.some(e => e.includes('16 characters')));
    });
});

describe('SQLite transactional checkout engine', () => {
    before(async () => {
        const dbMod = await import('../server/db.js');
        const checkoutMod = await import('../server/services/checkout.js');
        initDb = dbMod.initDb;
        closeDb = dbMod.closeDb;
        setData = dbMod.setData;
        getData = dbMod.getData;
        getDb = dbMod.getDb;
        listAuditLogs = dbMod.listAuditLogs;
        executeCheckout = checkoutMod.executeCheckout;
        CheckoutError = checkoutMod.CheckoutError;

        initDb();
        setData('config', TEST_CONFIG);
        setData('productTypes', TEST_PRODUCT_TYPES);
        const initialInventory: InventoryItem[] = [
            {
                id: 'INV-BULK-1',
                firmId: 'SHARED',
                productTypeId: 'PT-1',
                type: 'New',
                serialNumber: '',
                purchaseDate: '2026-04-01',
                purchasePrice: 9500,
                mrp: 12000,
                stock: 10,
            },
            {
                id: 'INV-SER-1',
                firmId: 'SHARED',
                productTypeId: 'PT-1',
                type: 'New',
                serialNumber: 'EXD-SN-001',
                purchaseDate: '2026-04-01',
                purchasePrice: 9500,
                mrp: 12000,
                stock: 1,
            },
        ];
        setData('inventory', initialInventory);
        setData('transactions', []);
        setData('inventoryLogs', []);
        setData('scrapInventory', []);
        setData('warrantyLogs', []);
    });

    after(() => {
        closeDb();
        fs.rmSync(UNIT_TMP, { recursive: true, force: true });
    });

    it('allocates consecutive per-firm, per-FY, per-docType invoice numbers and updates stock/buyback/warranty/audit atomically', () => {
        const res1 = executeCheckout({
            transaction: makeSalePayload({
                items: [
                    {
                        id: 'INV-SER-1',
                        name: 'Exide InvaMaster 150Ah',
                        quantity: 1,
                        price: 12000,
                        purchasePrice: 9500,
                        serialNumbers: 'EXD-SN-001',
                        guaranteePeriodMonths: 36,
                        warrantyPeriodMonths: 24,
                        discount: { type: 'fixed', value: 0 },
                    },
                    {
                        id: 'buyback-1',
                        name: 'Old Battery Buyback',
                        quantity: 1,
                        price: -500,
                        isBuyback: true,
                        buybackBrand: 'Amaron',
                        buybackCapacity: '150Ah',
                        discount: { type: 'fixed', value: 0 },
                    },
                ],
                total: 11500,
                payments: [{ method: 'Cash', amount: 11500 }],
            }),
        }, ACTOR);

        assert.equal(res1.transaction.invoiceNumber, 'INV/26-27/0001');
        assert.ok(res1.transaction.invoiceNumber!.length <= 16);
        assert.equal(res1.collections.inventory?.find(i => i.id === 'INV-SER-1')?.stock, 0);
        assert.equal(res1.collections.scrapInventory?.length, 1);
        assert.equal(res1.collections.warrantyLogs?.length, 1);
        assert.equal(res1.collections.warrantyLogs?.[0].serialNumber, 'EXD-SN-001');
        assert.ok(res1.versions.transactions >= 2);

        // Second sale for FIRM001 gets 0002
        const res2 = executeCheckout({ transaction: makeSalePayload() }, ACTOR);
        assert.equal(res2.transaction.invoiceNumber, 'INV/26-27/0002');

        // Composition firm FIRM002 gets its own independent Bill of Supply counter
        const resFirm2 = executeCheckout({
            transaction: makeSalePayload({
                firmId: 'FIRM002',
                taxRegime: 'Composition',
                taxAmount: 0,
                totalCgst: 0,
                totalSgst: 0,
            }),
        }, ACTOR);
        assert.equal(resFirm2.transaction.invoiceNumber, 'BBS/26-27/0001');

        // Next FY (April 1, 2027) resets FIRM001 counter to 0001
        const resNextFy = executeCheckout({
            transaction: makeSalePayload({ date: '2027-04-01T09:00:00.000Z' }),
        }, ACTOR);
        assert.equal(resNextFy.transaction.invoiceNumber, 'INV/27-28/0001');

        // Audit log contains entries
        const logs = listAuditLogs(10, 0);
        assert.ok(logs.some(l => String(l.details).includes('INV/26-27/0001')));
    });

    it('rolls back completely without consuming a sequence number on stock shortage, validation error, or injected failure', () => {
        const seqBefore = getSequence('FIRM001', '2026-27', 'taxInvoice');
        const stockBefore = getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock;
        const txCountBefore = getData<Transaction[]>('transactions')!.value.length;

        // 1. Insufficient stock error
        assert.throws(
            () => executeCheckout({
                transaction: makeSalePayload({
                    items: [{
                        id: 'INV-BULK-1',
                        name: 'Exide InvaMaster 150Ah',
                        quantity: 999,
                        price: 12000,
                        discount: { type: 'fixed', value: 0 },
                    }],
                }),
            }, ACTOR),
            (err: unknown) => err instanceof CheckoutError && err.code === 'insufficient_stock',
        );
        assert.equal(getSequence('FIRM001', '2026-27', 'taxInvoice'), seqBefore);
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore);
        assert.equal(getData<Transaction[]>('transactions')!.value.length, txCountBefore);

        // 2. Invalid manual invoice number (> 16 chars)
        assert.throws(
            () => executeCheckout({
                transaction: makeSalePayload({ invoiceNumber: 'TOO-LONG-INVOICE-NUMBER-999' }),
            }, ACTOR),
            (err: unknown) => err instanceof CheckoutError && err.code === 'invalid_invoice_number',
        );
        assert.equal(getSequence('FIRM001', '2026-27', 'taxInvoice'), seqBefore);

        // 3. Injected mid-transaction crash right before commit
        assert.throws(
            () => executeCheckout(
                { transaction: makeSalePayload() },
                ACTOR,
                { beforeCommit: () => { throw new Error('Simulated disk/power failure'); } },
            ),
            /Simulated disk\/power failure/,
        );
        assert.equal(getSequence('FIRM001', '2026-27', 'taxInvoice'), seqBefore);
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore);
        assert.equal(getData<Transaction[]>('transactions')!.value.length, txCountBefore);

        // Next valid checkout gets exact next consecutive number (no gap!)
        const nextOk = executeCheckout({ transaction: makeSalePayload() }, ACTOR);
        assert.equal(nextOk.transaction.invoiceNumber, `INV/26-27/${String(seqBefore + 1).padStart(4, '0')}`);
    });

    it('atomically converts a Quotation to a GST Tax Invoice and deducts inventory in one step', () => {
        const stockBefore = getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock;

        const qtn = executeCheckout({
            transaction: makeSalePayload({ status: 'Quotation', payments: [] }),
        }, ACTOR);
        assert.equal(qtn.transaction.invoiceNumber, 'QT/26-27/0001');
        // Quotation does NOT deduct stock
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore);

        // Convert quotation to Paid sale (even if client still sends the quotation number)
        const converted = executeCheckout({
            existingTransactionId: qtn.transaction.id,
            transaction: makeSalePayload({
                status: 'Paid',
                invoiceNumber: qtn.transaction.invoiceNumber,
            }),
        }, ACTOR);

        assert.equal(converted.transaction.id, qtn.transaction.id);
        assert.equal(converted.transaction.status, 'Paid');
        assert.equal(converted.transaction.quotationNumber, 'QT/26-27/0001');
        assert.ok(converted.transaction.invoiceNumber?.startsWith('INV/26-27/'));
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore - 1);

        // Retroactive renumbering of the now-committed invoice is rejected
        assert.throws(
            () => executeCheckout({
                existingTransactionId: converted.transaction.id,
                transaction: makeSalePayload({ invoiceNumber: 'RENUMBER/001' }),
            }, ACTOR),
            (err: unknown) => err instanceof CheckoutError && err.code === 'renumber_prohibited',
        );
    });

    it('supports non-destructive convertFromQuotationId marking the source quotation Converted while issuing a new Tax Invoice', () => {
        const stockBefore = getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock;

        const qtn = executeCheckout({
            transaction: makeSalePayload({ status: 'Quotation', payments: [] }),
        }, ACTOR);
        assert.equal(qtn.transaction.invoiceNumber, 'QT/26-27/0002');
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore);

        const converted = executeCheckout({
            convertFromQuotationId: qtn.transaction.id,
            transaction: makeSalePayload({
                status: 'Paid',
                invoiceNumber: qtn.transaction.invoiceNumber,
            }),
        }, ACTOR);

        assert.notEqual(converted.transaction.id, qtn.transaction.id);
        assert.equal(converted.transaction.status, 'Paid');
        assert.equal(converted.transaction.quotationNumber, 'QT/26-27/0002');
        assert.ok(converted.transaction.invoiceNumber?.startsWith('INV/26-27/'));
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-BULK-1')!.stock, stockBefore - 1);

        const persistedQuotation = converted.collections.transactions.find(t => t.id === qtn.transaction.id);
        assert.equal(persistedQuotation?.status, 'Converted');
        assert.equal(persistedQuotation?.convertedToTransactionId, converted.transaction.id);
    });

    it('issues Credit Note linked to original invoice number and exports compliant GSTR-1 B2B & CDNR rows with no TRN fallbacks', () => {
        const allTx = getData<Transaction[]>('transactions')!.value;
        const origSale = allTx.find(t => t.invoiceNumber === 'INV/26-27/0001')!;
        assert.ok(origSale);

        const cn = executeCheckout({
            transaction: makeSalePayload({
                type: 'Return',
                originalTransactionId: origSale.id,
                items: [{
                    id: 'INV-SER-1',
                    name: 'Exide InvaMaster 150Ah',
                    quantity: 1,
                    price: 12000,
                    serialNumbers: 'EXD-SN-001',
                    discount: { type: 'fixed', value: 0 },
                }],
            }),
        }, ACTOR);

        assert.equal(cn.transaction.invoiceNumber, 'CN/26-27/0001');
        assert.equal(cn.transaction.originalInvoiceNumber, 'INV/26-27/0001');
        // Returned serial restored to stock and removed from warranty logs
        assert.equal(cn.collections.inventory?.find(i => i.id === 'INV-SER-1')?.stock, 1);
        assert.equal(cn.collections.warrantyLogs?.some(w => w.serialNumber === 'EXD-SN-001'), false);

        const updatedAll = getData<Transaction[]>('transactions')!.value;
        const report = buildGstr1Report(updatedAll, TEST_CONFIG.firms[0], TEST_PRODUCT_TYPES);
        assert.ok(report.b2b.length > 0);
        for (const row of report.b2b) {
            assert.ok(!row.invoiceNumber.startsWith('TRN'), `Unexpected TRN fallback: ${row.invoiceNumber}`);
        }
        assert.equal(report.cdnr.length, 1);
        assert.equal(report.cdnr[0].noteNumber, 'CN/26-27/0001');
        assert.equal(report.cdnr[0].originalInvoiceNumber, 'INV/26-27/0001');

        // Credit notes saved before originalInvoiceNumber existed still resolve through the linked sale.
        const legacy = updatedAll.map(t => (t.type === 'Return' ? { ...t, originalInvoiceNumber: undefined } : t));
        assert.equal(
            buildGstr1Report(legacy, TEST_CONFIG.firms[0], TEST_PRODUCT_TYPES).cdnr[0].originalInvoiceNumber,
            'INV/26-27/0001',
        );
    });
});

describe('Live-server HTTP checkout concurrency & config audit', () => {
    const PORT = String(4400 + Math.floor(Math.random() * 100));
    const BASE = `http://127.0.0.1:${PORT}`;
    const LIVE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-checkout-live-'));
    let child: ReturnType<typeof spawn> | null = null;
    let adminToken = '';
    let staffToken = '';

    async function apiReq(urlPath: string, token: string, options: RequestInit = {}): Promise<Response> {
        return fetch(`${BASE}${urlPath}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                ...(options.headers as Record<string, string> | undefined),
            },
        });
    }

    before(async () => {
        if (!fs.existsSync('dist-server/index.mjs')) {
            throw new Error('dist-server/index.mjs not found — run `bun run build:server` first');
        }
        child = spawn(process.execPath, ['dist-server/index.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT,
                DATABASE_PATH: path.join(LIVE_TMP, 'live.sqlite'),
                BSMS_DATA_DIR: LIVE_TMP,
                BSMS_HTTPS: 'false',
                BSMS_DEV: 'true',
                SEMANTIC_LAYER_AUTO_START: 'false',
            },
            stdio: 'ignore',
        });

        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(`${BASE}/api/health`);
                if (res.ok) break;
            } catch { /* wait */ }
            await new Promise(r => setTimeout(r, 200));
        }

        const adminLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        adminToken = ((await adminLogin.json()) as { token: string }).token;

        const staffLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        staffToken = ((await staffLogin.json()) as { token: string }).token;

        // Seed config, productTypes, and 100 units of inventory
        await apiReq('/api/data/config', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: TEST_CONFIG }),
        });
        await apiReq('/api/data/productTypes', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: TEST_PRODUCT_TYPES }),
        });
        await apiReq('/api/data/inventory', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [
                    {
                        id: 'INV-BULK-1',
                        firmId: 'SHARED',
                        productTypeId: 'PT-1',
                        type: 'New',
                        serialNumber: '',
                        purchaseDate: '2026-04-01',
                        purchasePrice: 9500,
                        mrp: 12000,
                        stock: 100,
                    },
                ],
            }),
        });
    });

    after(async () => {
        if (child) {
            await new Promise<void>(resolve => {
                child!.once('exit', resolve);
                child!.kill('SIGTERM');
                setTimeout(() => { try { child!.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 3000);
            });
        }
        fs.rmSync(LIVE_TMP, { recursive: true, force: true });
    });

    it('serializes 20 parallel checkouts for the same firm with gap-free consecutive numbers, exact stock deduction, and version sync', async () => {
        const COUNT = 20;
        const responses = await Promise.all(
            Array.from({ length: COUNT }, (_, i) =>
                apiReq('/api/checkout', i % 2 === 0 ? adminToken : staffToken, {
                    method: 'POST',
                    body: JSON.stringify({
                        transaction: makeSalePayload({ customerName: `Counter Customer ${i + 1}` }),
                    }),
                }),
            ),
        );

        const bodies = await Promise.all(
            responses.map(async res => {
                assert.equal(res.status, 201);
                return res.json() as Promise<{
                    transaction: Transaction;
                    versions: Record<string, number>;
                    collections: { transactions: Transaction[]; inventory?: InventoryItem[] };
                }>;
            }),
        );

        const issuedNumbers = bodies.map(b => b.transaction.invoiceNumber!).sort();
        const expectedNumbers = Array.from(
            { length: COUNT },
            (_, i) => `INV/26-27/${String(i + 1).padStart(4, '0')}`,
        );
        assert.deepEqual(issuedNumbers, expectedNumbers);

        // Verify final inventory is exactly 100 - 20 = 80
        const invRes = await apiReq('/api/data/inventory', adminToken);
        const invBody = (await invRes.json()) as { data: InventoryItem[]; version: number };
        assert.equal(invBody.data[0].stock, 80);

        // Verify returned collection version allows clean subsequent PUT without 409
        const latest = bodies.reduce((best, curr) =>
            curr.versions.transactions > best.versions.transactions ? curr : best,
        );
        const putRes = await apiReq('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: latest.collections.transactions,
                version: latest.versions.transactions,
            }),
        });
        assert.equal(putRes.status, 200);
    });

    it('rejects >16-char firm numbering config edits and logs valid admin edits to audit_log', async () => {
        const currentCfgRes = await apiReq('/api/data/config', adminToken);
        const { data: currentCfg, version } = (await currentCfgRes.json()) as { data: AppConfig; version: number };

        // 1. Over-length format rejected with 400
        const invalidCfg: AppConfig = structuredClone(currentCfg);
        invalidCfg.firms[0].financials.invoiceNumbering!.series.taxInvoice.prefix = 'SUPERLONGPREFIX';
        const badRes = await apiReq('/api/data/config', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: invalidCfg, version }),
        });
        assert.equal(badRes.status, 400);

        // 2. Staff user attempting to change numbering is rejected with 403
        const validCfg: AppConfig = structuredClone(currentCfg);
        validCfg.firms[0].financials.invoiceNumbering!.series.taxInvoice.prefix = 'UT';
        const staffRes = await apiReq('/api/data/config', staffToken, {
            method: 'PUT',
            body: JSON.stringify({ value: validCfg, version }),
        });
        assert.equal(staffRes.status, 403);

        // 3. Admin valid update succeeds and writes audit_log
        const okRes = await apiReq('/api/data/config', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: validCfg, version }),
        });
        assert.equal(okRes.status, 200);

        const auditRes = await apiReq('/api/audit?limit=50', adminToken);
        const auditBody = (await auditRes.json()) as { entries: Array<{ entityType: string; entityId: string; details: string }> };
        assert.ok(
            auditBody.entries.some(
                e => e.entityType === 'Config' && e.entityId === 'FIRM001' && e.details.includes('UT/'),
            ),
            'Expected Config audit_log entry for FIRM001 numbering update',
        );
    });
});
