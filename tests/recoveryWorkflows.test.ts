import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Expense, Firm, InventoryItem, PaymentVoucher, ProductType, Purchase, Transaction } from '../types.ts';
import { computeCustomerStatement, normalizeCustomerKey } from '../utils/partyLedger.ts';
import { isEInvoiceEligible } from '../utils/gstCompliance.ts';
import { requiresEWayBill } from '../utils/eInvoiceService.ts';
import { computeStockAdjustments } from '../utils/inventoryMutations.ts';
import { generateInvoicePdf } from '../utils/invoicePdfGenerator.ts';
import { buildInvoiceUpiLink, normalizeInvoiceDocumentFromTransaction } from '../utils/invoiceTemplate.ts';
import { computeCustomerOverdueMeta } from '../utils/reminderLogs.ts';
import { computeTransactionBalanceDue, isNonSaleTransaction, isQuotationTransaction } from '../utils/transactionStatus.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { computeGstr3b } from '../utils/gstReports.ts';
import {
    computeHsnSummary,
    computeInventoryTurnover,
    computeProfitLoss,
    computeReceivablesAging,
    computeSalesByCategory,
} from '../utils/reports.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { buildCustomerIndex } from '../utils/customerLookup.ts';
import { computeMonthlySales } from '../utils/forecasting.ts';
import {
    parseAuditSnapshot,
    validateExpenseRestore,
    validatePaymentVoucherRestore,
    validatePurchaseRestore,
    validateTransactionRestore,
} from '../utils/auditRestore.ts';

function makeTxn(partial: Partial<Transaction>): Transaction {
    return {
        id: 'TRN-1',
        invoiceNumber: 'INV-2026-001',
        firmId: 'F1',
        type: 'Sale',
        date: '2026-12-29T10:00:00.000Z',
        customerName: 'Ramesh',
        customerPhone: '9876543210',
        saleCategory: 'Car',
        items: [
            {
                id: 'INV-ITEM-1',
                name: 'Exide Xpress 65Ah',
                quantity: 1,
                price: 5000,
                purchasePrice: 3500,
                serialNumbers: 'SN-1001',
                discount: { type: 'fixed', value: 0 },
                gstRate: 28,
            },
        ],
        subtotal: 5000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1093.75,
        totalCgst: 546.87,
        totalSgst: 546.88,
        total: 5000,
        payments: [{ method: 'Cash', amount: 5000 }],
        status: 'Paid',
        ...partial,
    };
}

describe('cancelled transactions have zero financial, tax, and customer impact', () => {
    const activeSale = makeTxn({ id: 'TRN-ACTIVE', invoiceNumber: 'INV-001', total: 5000, taxAmount: 1093.75 });
    const cancelledSale = makeTxn({
        id: 'TRN-CANCEL-SALE',
        invoiceNumber: 'INV-002',
        status: 'Cancelled',
        cancelledAt: '2026-12-29T12:00:00.000Z',
        cancelReason: 'Wrong GSTIN',
        cancelledBy: 'admin',
        total: 9000,
        taxAmount: 1968.75,
        payments: [{ method: 'Cash', amount: 9000 }],
    });
    const cancelledReturn = makeTxn({
        id: 'TRN-CANCEL-RET',
        invoiceNumber: 'CN-001',
        type: 'Return',
        status: 'Cancelled',
        total: 4000,
        taxAmount: 875,
        payments: [{ method: 'UPI', amount: 4000 }],
    });
    const allTxns = [activeSale, cancelledSale, cancelledReturn];
    const productTypes: ProductType[] = [
        { id: 'PT1', brandName: 'Exide', name: 'Xpress 65Ah', category: 'Car', hsnCode: '85071000', specifications: { capacity: '65Ah', voltage: '12V' } },
    ];
    const inventory: InventoryItem[] = [
        {
            id: 'INV-ITEM-1',
            firmId: 'SHARED',
            productTypeId: 'PT1',
            type: 'New',
            serialNumber: 'SN-1001',
            purchaseDate: '2026-12-01',
            purchasePrice: 3500,
            mrp: 5500,
            stock: 1,
        },
    ];

    it('computeBalances ignores cancelled sales and returns', () => {
        const balances = computeBalances(allTxns, [], [], []);
        assert.equal(balances.cashBalance, 5000);
        assert.equal(balances.bankBalance, 0);
    });

    it('computeDayBook and computePeriodSummary ignore cancelled transactions', () => {
        const dayBook = computeDayBook(allTxns, [], '2026-12-29', 'F1');
        assert.equal(dayBook.cashIn, 5000);
        assert.equal(dayBook.upiIn, 0);

        const summary = computePeriodSummary(allTxns, []);
        assert.equal(summary.revenue, 3906.25);
        assert.equal(summary.cashIn, 5000);
        assert.equal(summary.transactionCount, 1);
    });

    it('computeGstr3b and computeHsnSummary ignore cancelled transactions', () => {
        const gstr3b = computeGstr3b(allTxns, []);
        assert.equal(gstr3b.outwardTax, 1093.75);
        assert.equal(gstr3b.outwardTaxable, 3906.25);

        const hsn = computeHsnSummary(allTxns, productTypes, 28);
        assert.equal(hsn.length, 1);
        assert.equal(hsn[0].qty, 1);
    });

    it('computeProfitLoss, computeReceivablesAging, computeSalesByCategory, computeInventoryTurnover, and computeMonthlySales ignore cancelled transactions', () => {
        const pl = computeProfitLoss(allTxns, []);
        assert.equal(pl.revenue, 3906.25);
        assert.equal(pl.returns, 0);
        assert.equal(pl.cogs, 3500);

        const aging = computeReceivablesAging([
            makeTxn({ id: 'TRN-CANCEL-DUE', status: 'Cancelled', payments: [], total: 12000 }),
        ]);
        assert.equal(aging.aging.total.count, 0);
        assert.equal(aging.aging.total.amount, 0);

        const cats = computeSalesByCategory(allTxns);
        assert.equal(cats.length, 1);
        assert.equal(cats[0].count, 1);
        assert.equal(cats[0].revenue, 5000);

        const turnover = computeInventoryTurnover(allTxns, inventory, productTypes, 30);
        assert.equal(turnover[0].unitsSold, 1);

        const monthly = computeMonthlySales(allTxns);
        assert.equal(monthly.length, 1);
        assert.equal(monthly[0].count, 1);
        assert.equal(monthly[0].revenue, 5000);
    });

    it('computeCustomerFinancials and buildCustomerIndex ignore cancelled transactions', () => {
        const financials = computeCustomerFinancials(allTxns, [], { enabled: true, earnRate: 100 });
        assert.equal(financials.totalSpent, 5000);
        assert.equal(financials.totalDue, 0);
        assert.equal(financials.loyaltyPoints, 50);

        const index = buildCustomerIndex([cancelledSale]);
        assert.equal(index.length, 0);
    });
});

describe('cancelled bills stay out of dues, statements, stock and payment links', () => {
    const cancelled = makeTxn({ status: 'Cancelled', cancelReason: 'Duplicate', cancelledBy: 'asha', payments: [], total: 60000 });
    const firm = {
        id: 'F1', name: 'Shop',
        shopDetails: { name: 'Shop', address: '', phone: '', gstin: '07AABCS1429B1Z5' },
        financials: { gstRate: 28, taxRegime: 'Regular', currencySymbol: '₹', upiId: 'shop@upi' },
    } as unknown as Firm;

    it('owes nothing and asks for nothing', () => {
        assert.equal(isNonSaleTransaction(cancelled), true);
        assert.equal(isQuotationTransaction(cancelled), false);
        assert.equal(computeTransactionBalanceDue(cancelled), 0);
        assert.deepEqual(computeCustomerStatement({
            customerId: normalizeCustomerKey(cancelled.customerName, cancelled.customerPhone),
            transactions: [cancelled],
            paymentVouchers: [],
        }).entries, []);
        assert.equal(isEInvoiceEligible(cancelled), false);
        assert.equal(requiresEWayBill(cancelled), false);
        const doc = normalizeInvoiceDocumentFromTransaction(cancelled, firm);
        assert.equal(doc.kind, 'sale');
        assert.equal(buildInvoiceUpiLink(doc, firm), '');
        const overdue = computeCustomerOverdueMeta({ transactionIds: [cancelled.id], totalDue: 500 }, [cancelled]);
        assert.equal(overdue.dueInvoiceCount, 0);
    });

    it('stamps the PDF as cancelled with the reason', () => {
        const pdf = generateInvoicePdf(normalizeInvoiceDocumentFromTransaction(cancelled, firm), firm);
        const raw = (pdf.internal as unknown as { pages: string[][] }).pages.flat().join('\n');
        assert.ok(raw.includes('(CANCELLED)'));
        assert.ok(raw.includes('Reason: Duplicate'));
    });

    it('cancelling returns the full quantity across repeated lines, exactly once', () => {
        const line = { ...makeTxn({}).items[0], id: 'BATCH', serialNumbers: '' };
        const sale = makeTxn({ items: [{ ...line, quantity: 2 }, { ...line, quantity: 3 }] });
        const toVoid = { status: 'Cancelled' as const, items: [] };
        assert.equal(computeStockAdjustments(sale, toVoid).get('BATCH'), 5);
        assert.equal(computeStockAdjustments({ ...sale, status: 'Cancelled' }, toVoid).size, 0);
    });

    it('will not restore a deleted bill whose number has been reissued', () => {
        const deleted = makeTxn({ id: 'OLD', status: 'Quotation' });
        assert.equal(validateTransactionRestore(deleted, [makeTxn({ id: 'NEW' })], []).ok, false);
    });
});

describe('audit snapshot parsing and restore validation', () => {
    const baseInventory: InventoryItem[] = [
        {
            id: 'INV-1',
            firmId: 'SHARED',
            productTypeId: 'PT1',
            type: 'New',
            serialNumber: 'SN-AVAIL',
            purchaseDate: '2026-12-01',
            purchasePrice: 3000,
            mrp: 4500,
            stock: 1,
        },
        {
            id: 'INV-2',
            firmId: 'SHARED',
            productTypeId: 'PT1',
            type: 'New',
            serialNumber: 'SN-SOLD',
            purchaseDate: '2026-12-01',
            purchasePrice: 3000,
            mrp: 4500,
            stock: 0,
        },
    ];

    it('rejects malformed or truncated JSON snapshots', () => {
        const truncated = parseAuditSnapshot('{"id":"TRN-1","customerName":"Alice"');
        assert.equal(truncated.ok, false);
        assert.match((truncated as { ok: false; error: string }).error, /malformed|truncated/i);

        const missingId = parseAuditSnapshot('{"customerName":"Alice"}');
        assert.equal(missingId.ok, false);
    });

    it('blocks restoring a deleted Sale when its serial was already sold', () => {
        const tx = makeTxn({
            id: 'TRN-DEL-1',
            items: [
                {
                    id: 'INV-2',
                    name: 'Exide 65Ah',
                    quantity: 1,
                    price: 4500,
                    serialNumbers: 'SN-SOLD',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });
        const res = validateTransactionRestore(tx, [], baseInventory);
        assert.equal(res.ok, false);
        assert.match(res.error!, /SN-SOLD/);
    });

    it('allows restoring a deleted Sale when its serial is still in stock and ID is unique', () => {
        const tx = makeTxn({
            id: 'TRN-DEL-2',
            items: [
                {
                    id: 'INV-1',
                    name: 'Exide 65Ah',
                    quantity: 1,
                    price: 4500,
                    serialNumbers: 'SN-AVAIL',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });
        assert.equal(validateTransactionRestore(tx, [], baseInventory).ok, true);
        // Duplicate ID is blocked
        assert.equal(validateTransactionRestore(tx, [tx], baseInventory).ok, false);
    });

    it('blocks restoring a deleted Received Purchase if a serial is already in stock', () => {
        const purchase: Purchase = {
            id: 'PUR-1',
            firmId: 'F1',
            supplierId: 'SUP-1',
            supplierInvoiceNumber: 'S-100',
            date: '2026-12-20',
            entryDate: '2026-12-20',
            items: [
                {
                    productTypeId: 'PT1',
                    type: 'New',
                    quantity: 1,
                    unitPrice: 3000,
                    mrp: 4500,
                    taxRate: 28,
                    taxAmount: 840,
                    total: 3840,
                    serialNumbers: ['SN-AVAIL'],
                },
            ],
            subtotal: 3000,
            totalTax: 840,
            totalAmount: 3840,
            status: 'Received',
            paymentStatus: 'Paid',
            paidAmount: 3840,
        };
        const res = validatePurchaseRestore(purchase, [], baseInventory);
        assert.equal(res.ok, false);
        assert.match(res.error!, /SN-AVAIL/);

        const safePurchase: Purchase = {
            ...purchase,
            id: 'PUR-2',
            items: [{ ...purchase.items[0], serialNumbers: ['SN-NEW-999'] }],
        };
        assert.equal(validatePurchaseRestore(safePurchase, [], baseInventory).ok, true);
    });

    it('validates Expense and PaymentVoucher duplicate ID checks', () => {
        const expense: Expense = { id: 'EXP-1', date: '2026-12-29', category: 'Rent', description: 'Shop rent', amount: 15000 };
        assert.equal(validateExpenseRestore(expense, []).ok, true);
        assert.equal(validateExpenseRestore(expense, [expense]).ok, false);

        const voucher: PaymentVoucher = {
            id: 'VCH-1',
            firmId: 'F1',
            date: '2026-12-29',
            type: 'Receipt',
            partyType: 'Customer',
            partyId: 'ramesh|9876543210',
            partyName: 'Ramesh',
            amount: 2000,
            method: 'Cash',
        };
        assert.equal(validatePaymentVoucherRestore(voucher, []).ok, true);
        assert.equal(validatePaymentVoucherRestore(voucher, [voucher]).ok, false);
    });
});

/** Seeded accounts only reach business endpoints after rotating their password. */
async function rotatePassword(base: string, token: string, currentPassword: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword, newPassword: `${currentPassword}-Rotated1!` }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { token: string }).token;
}

describe('HTTP API: lazy audit snapshot endpoint (/api/audit/:id)', () => {
    const PORT = String(5600 + Math.floor(Math.random() * 90));
    const BASE = `http://127.0.0.1:${PORT}`;
    const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-audit-api-'));
    let child: ReturnType<typeof spawn> | null = null;
    let adminToken = '';
    let staffToken = '';

    before(async () => {
        if (!fs.existsSync('dist-server/index.cjs')) {
            throw new Error('dist-server/index.cjs not found — run build:server first');
        }
        child = spawn(process.execPath, ['dist-server/index.cjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT,
                DATABASE_PATH: `${TMP_ROOT}/bsms.sqlite`,
                BSMS_DATA_DIR: TMP_ROOT,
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
        assert.equal(adminLogin.status, 200);
        adminToken = ((await adminLogin.json()) as { token: string }).token;
        adminToken = await rotatePassword(BASE, adminToken, 'admin123');

        const staffLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        assert.equal(staffLogin.status, 200);
        staffToken = ((await staffLogin.json()) as { token: string }).token;
        staffToken = await rotatePassword(BASE, staffToken, 'staff123');
    });

    after(async () => {
        if (child) {
            await new Promise<void>(resolve => {
                child!.once('exit', resolve);
                child!.kill('SIGTERM');
                setTimeout(() => { try { child!.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 3000);
            });
        }
        try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('list endpoint omits raw snapshot while exposing hasSnapshot, and GET /api/audit/:id enforces admin-only access', async () => {
        const snapshotPayload = JSON.stringify({
            id: 'VCH-999',
            type: 'Receipt',
            partyName: 'Test Customer',
            amount: 1250,
        });

        const createRes = await fetch(`${BASE}/api/audit`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${staffToken}`,
            },
            body: JSON.stringify({
                action: 'DELETE',
                entityType: 'PaymentVoucher',
                entityId: 'VCH-999',
                details: 'Deleted Receipt voucher',
                snapshot: snapshotPayload,
            }),
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as { ok: boolean; id: number };
        assert.ok(created.id > 0);

        // List endpoint (admin) returns hasSnapshot=true without raw snapshot
        const listRes = await fetch(`${BASE}/api/audit?limit=10`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as { entries: Array<Record<string, unknown>> };
        const entry = listBody.entries.find(e => e.id === `SRV-${created.id}`);
        assert.ok(entry);
        assert.equal(entry.hasSnapshot, true);
        assert.equal('snapshot' in entry, false);

        // Admin can fetch full snapshot via SRV-<id>
        const snapRes = await fetch(`${BASE}/api/audit/SRV-${created.id}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(snapRes.status, 200);
        const snapBody = (await snapRes.json()) as { id: string; snapshot: string };
        assert.equal(snapBody.id, `SRV-${created.id}`);
        assert.equal(snapBody.snapshot, snapshotPayload);

        // Staff user is rejected with 403
        const staffRes = await fetch(`${BASE}/api/audit/SRV-${created.id}`, {
            headers: { Authorization: `Bearer ${staffToken}` },
        });
        assert.equal(staffRes.status, 403);

        // Unauthenticated request is rejected with 401
        const unauthRes = await fetch(`${BASE}/api/audit/SRV-${created.id}`);
        assert.equal(unauthRes.status, 401);

        // Invalid ID -> 400; missing ID -> 404
        const badRes = await fetch(`${BASE}/api/audit/not-a-number`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(badRes.status, 400);

        const missingRes = await fetch(`${BASE}/api/audit/999999`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(missingRes.status, 404);
    });
});
