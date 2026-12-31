/**
 * LIVE-SERVER SCOPED STAFF OPS & RBAC SUITE
 *
 * Boots dist-server/index.mjs against an isolated temp SQLite database and
 * verifies:
 *  1. Staff receives 403 on PUT /api/data/:key for every collection key.
 *  2. Staff receives 403 on GET /api/data/:key for admin-only collections and
 *     on /api/einvoice/* (with audit trail, no upstream GSP call).
 *  3. Staff receives sanitized config (without aiSettings) on GET /api/data/config
 *     and GET /api/data, with admin-only collections & __versions omitted.
 *  4. Staff executes atomic operational writes via /api/ops/* (transactions,
 *     inventory adjustments, stock-take, service jobs, warranty logs, scrap,
 *     customer profiles, notifications) with clean version increments and no
 *     409 loops.
 *  5. Staff cannot delete historical transactions, mutate closed-period
 *     records, or submit whole-collection array payloads to /api/ops/*.
 *  6. Admin retains full access to /api/data/:key, audit logs, and /api/einvoice/*.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const PORT = String(4800 + Math.floor(Math.random() * 100));
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-ops-'));
const SERVER_LOG = `${TMP_ROOT}/server.log`;

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;
let adminToken = '';
let staffToken = '';

function api(
    urlPath: string,
    token: string,
    options: RequestInit = {},
): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${urlPath}`, { ...options, headers });
}

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child && child.exitCode !== null) {
            throw new Error(
                `Server exited (code ${child.exitCode}) before becoming healthy — see ${SERVER_LOG}`,
            );
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

before(async () => {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run build:server before tests');
    }
    const logFd = fs.openSync(SERVER_LOG, 'a');
    serverLogFd = logFd;
    child = spawn(process.execPath, ['dist-server/index.mjs'], {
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
        stdio: ['ignore', logFd, logFd],
    });
    child.on('error', err => { spawnError = err; });

    await waitForHealth();

    const adminLogin = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(adminLogin.status, 200, 'admin login must succeed');
    adminToken = ((await adminLogin.json()) as { token: string }).token;

    const staffLogin = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'staff', password: 'staff123' }),
    });
    assert.equal(staffLogin.status, 200, 'staff login must succeed');
    staffToken = ((await staffLogin.json()) as { token: string }).token;

    // Seed baseline data as admin using PUT /api/data/:key ({ value })
    const seedProductTypes = [
        {
            id: 'pt-1',
            name: 'Amaron 12V Battery',
            brand: 'Amaron',
            category: 'Automotive',
            hsnCode: '85071000',
            gstRate: 28,
            warrantyMonths: 36,
        },
        {
            id: 'pt-serial-1',
            name: 'Exide Serial Battery',
            brand: 'Exide',
            category: 'Automotive',
            hsnCode: '85071000',
            gstRate: 28,
            warrantyMonths: 24,
        },
    ];
    let res = await api('/api/data/productTypes', adminToken, {
        method: 'PUT',
        body: JSON.stringify({ value: seedProductTypes }),
    });
    assert.equal(res.status, 200);

    const seedInventory = [
        {
            id: 'inv-1',
            productTypeId: 'pt-1',
            stock: 10,
            purchasePrice: 3000,
            salePrice: 4200,
            mrp: 4500,
            minStock: 2,
            warrantyMonths: 36,
        },
        {
            id: 'inv-serial-1',
            productTypeId: 'pt-serial-1',
            stock: 1,
            purchasePrice: 3500,
            salePrice: 5000,
            mrp: 5200,
            minStock: 0,
            warrantyMonths: 24,
            serialNumber: 'SN-10001',
        },
    ];
    res = await api('/api/data/inventory', adminToken, {
        method: 'PUT',
        body: JSON.stringify({ value: seedInventory }),
    });
    assert.equal(res.status, 200);

    const seedConfig = {
        firms: [
            {
                id: 'firm-1',
                name: 'SalEdge Battery House',
                gstin: '29ABCDE1234F1Z5',
                address: '123 Main Road',
                phone: '9999999999',
                invoicePrefix: 'INV-',
            },
        ],
        activeFirmId: 'firm-1',
        preferences: {
            currencySymbol: '₹',
            defaultGstRate: 28,
            aiSettings: {
                enabled: true,
                apiKey: 'SUPER-SECRET-GEMINI-KEY-12345',
                model: 'gemini-2.5-flash',
            },
        },
    };
    res = await api('/api/data/config', adminToken, {
        method: 'PUT',
        body: JSON.stringify({ value: seedConfig }),
    });
    assert.equal(res.status, 200);

    res = await api('/api/data/expenses', adminToken, {
        method: 'PUT',
        body: JSON.stringify({ value: [{ id: 'exp-1', amount: 1500, category: 'Rent', date: '2026-01-10' }] }),
    });
    assert.equal(res.status, 200);

    res = await api('/api/closes', adminToken, {
        method: 'POST',
        body: JSON.stringify({
            periodType: 'daily', date: '2026-01-15', expectedCash: 100, countedCash: 100,
            snapshot: { revenue: 100, expenses: 10, grossProfit: 40, netProfit: 30, transactionCount: 1 },
        }),
    });
    assert.equal(res.status, 201);
});

after(async () => {
    if (child) {
        await new Promise<void>(resolve => {
            child!.once('exit', resolve);
            child!.kill('SIGTERM');
            setTimeout(() => { try { child!.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
        });
    }
    if (serverLogFd !== null) {
        try { fs.closeSync(serverLogFd); } catch { /* already closed */ }
    }
    try {
        fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    } catch { /* best effort */ }
});

describe('scoped-ops: RBAC on /api/data and /api/einvoice', () => {
    const ALL_KEYS = [
        'inventory',
        'scrapInventory',
        'serviceJobs',
        'transactions',
        'warrantyLogs',
        'inventoryLogs',
        'purchases',
        'purchaseInvoiceQueue',
        'expenses',
        'paymentVouchers',
        'suppliers',
        'customerProfiles',
        'productTypes',
        'appNotifications',
        'notificationSyncKey',
        'config',
        'dailyCloses',
        'monthlyCloses',
        'yearlyCloses',
    ];

    const ADMIN_ONLY_KEYS = [
        'purchases',
        'purchaseInvoiceQueue',
        'expenses',
        'paymentVouchers',
        'suppliers',
    ];

    it('rejects staff PUT /api/data/:key with 403 for every collection key', async () => {
        for (const key of ALL_KEYS) {
            const res = await api(`/api/data/${key}`, staffToken, {
                method: 'PUT',
                body: JSON.stringify({ value: [] }),
            });
            assert.equal(res.status, 403, `Expected 403 for staff PUT /api/data/${key}, got ${res.status}`);
        }
    });

    it('rejects staff GET /api/data/:key with 403 for admin-only collections', async () => {
        for (const key of ADMIN_ONLY_KEYS) {
            const res = await api(`/api/data/${key}`, staffToken);
            assert.equal(res.status, 403, `Expected 403 for staff GET /api/data/${key}, got ${res.status}`);
        }
    });

    it('returns sanitized config without aiSettings on GET /api/data/config and GET /api/data for staff', async () => {
        const cfgRes = await api('/api/data/config', staffToken);
        assert.equal(cfgRes.status, 200);
        const cfgBody = (await cfgRes.json()) as {
            data: {
                firms: Array<{ name: string }>;
                preferences: Record<string, unknown>;
            };
        };
        assert.equal(cfgBody.data.firms[0]?.name, 'SalEdge Battery House');
        assert.equal(cfgBody.data.preferences.currencySymbol, '₹');
        assert.equal('aiSettings' in cfgBody.data.preferences, false, 'aiSettings must be stripped from staff config');
        assert.equal(JSON.stringify(cfgBody).includes('SUPER-SECRET-GEMINI-KEY'), false);

        const allRes = await api('/api/data', staffToken);
        assert.equal(allRes.status, 200);
        const allBody = (await allRes.json()) as Record<string, unknown> & {
            __versions?: Record<string, number>;
        };
        for (const adminKey of ADMIN_ONLY_KEYS) {
            assert.equal(adminKey in allBody, false, `Admin key ${adminKey} must be omitted from staff GET /api/data`);
            assert.equal(
                adminKey in (allBody.__versions || {}),
                false,
                `Admin key ${adminKey} must be omitted from staff __versions`,
            );
        }
        assert.equal(JSON.stringify(allBody).includes('SUPER-SECRET-GEMINI-KEY'), false);
    });

    it('blocks staff on /api/einvoice/generate and /api/einvoice/ewaybill with 403 and logs audit entry', async () => {
        const genRes = await api('/api/einvoice/generate', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transaction: { id: 'tx-fake' } }),
        });
        assert.equal(genRes.status, 403);

        const ewbRes = await api('/api/einvoice/ewaybill', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transaction: { id: 'tx-fake' } }),
        });
        assert.equal(ewbRes.status, 403);

        // Verify admin audit log recorded the blocked attempts
        const auditRes = await api('/api/audit', adminToken);
        assert.equal(auditRes.status, 200);
        const auditBody = (await auditRes.json()) as {
            entries: Array<{ action: string; entityType?: string; entityId?: string; username: string; details?: string }>;
        };
        const blocked = auditBody.entries.filter(
            e =>
                e.username === 'staff' &&
                (e.action === 'ADMIN_ROUTE_FORBIDDEN' || e.action === 'EINVOICE_FORBIDDEN') &&
                ((e.entityId && e.entityId.includes('/api/einvoice')) ||
                    (e.details && e.details.includes('/api/einvoice'))),
        );
        assert.ok(blocked.length >= 2, `Expected >=2 audit log entries for blocked staff e-invoice calls, got ${blocked.length}`);
    });

    it('allows admin to access admin collections and reach /api/einvoice/* without 403', async () => {
        const expRes = await api('/api/data/expenses', adminToken);
        assert.equal(expRes.status, 200);

        const cfgRes = await api('/api/data/config', adminToken);
        assert.equal(cfgRes.status, 200);
        const cfgBody = (await cfgRes.json()) as {
            data: { preferences: { aiSettings?: { apiKey?: string } } };
        };
        assert.equal(cfgBody.data.preferences.aiSettings?.apiKey, 'SUPER-SECRET-GEMINI-KEY-12345');

        // Admin reaches the e-invoice handler (gets 400 not configured, NOT 403)
        const einvRes = await api('/api/einvoice/generate', adminToken, {
            method: 'POST',
            body: JSON.stringify({ transaction: { id: 'tx-1' } }),
        });
        assert.notEqual(einvRes.status, 403);
    });
});

describe('scoped-ops: atomic staff operational mutations via /api/ops/*', () => {
    let createdTxId = '';

    it('rejects whole-collection array payloads to POST /api/checkout with 400', async () => {
        const res = await api('/api/checkout', staffToken, {
            method: 'POST',
            body: JSON.stringify([{ id: 'tx-overwrite' }]),
        });
        assert.equal(res.status, 400);
    });

    it('rejects creating a transaction dated inside a closed daily period with 423 for staff', async () => {
        const res = await api('/api/checkout', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transactionId: 'TRN-CLOSED', transaction: {
                firmId: 'firm-1',
                invoiceNumber: 'INV-CLOSED-1',
                date: '2026-01-15T12:00:00Z',
                type: 'Sale',
                status: 'Paid',
                customerName: 'Closed Period Buyer',
                items: [
                    {
                        id: 'inv-1',
                        name: 'Amaron 12V Battery',
                        quantity: 1,
                        price: 4200,
                        gstRate: 28,
                    },
                ],
                total: 4200,
                payments: [{ id: 'p-1', amount: 4200, method: 'Cash', date: '2026-01-15T12:00:00Z' }],
            } }),
        });
        assert.equal(res.status, 423);
    });

    it('atomically creates a sale via POST /api/checkout, updates stock/logs/warranty/scrap, and strips compliance fields for staff', async () => {
        const beforeInv = (await (await api('/api/data/inventory', staffToken)).json()) as {
            version: number;
            data: Array<{ id: string; stock: number }>;
        };
        const startStock = beforeInv.data.find(p => p.id === 'inv-1')!.stock;

        const res = await api('/api/checkout', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transactionId: 'TRN-STAFF-1', transaction: {
                firmId: 'firm-1',
                invoiceNumber: 'INV-1001',
                date: '2026-02-20T10:30:00Z',
                type: 'Sale',
                status: 'Paid',
                customerName: 'Ravi Kumar',
                customerPhone: '9876543210',
                items: [
                    {
                        id: 'inv-1',
                        name: 'Amaron 12V Battery',
                        quantity: 2,
                        price: 4200,
                        gstRate: 28,
                        serialNumbers: 'AMR-2026-001',
                        warrantyPeriodMonths: 36,
                    },
                    {
                        id: 'buyback-1',
                        name: 'Old 12V Scrap Battery',
                        quantity: 1,
                        price: -600,
                        gstRate: 0,
                        isBuyback: true,
                    },
                ],
                total: 7800,
                payments: [{ id: 'p-2', amount: 7800, method: 'UPI', date: '2026-02-20T10:30:00Z' }],
                // Attempt to spoof compliance fields as staff — must be stripped
                eInvoiceIrn: 'FAKE-IRN-123',
                eWayBillNo: 'FAKE-EWB-456',
            } }),
        });
        assert.equal(res.status, 201, `Expected 201, got ${res.status}: ${await res.clone().text()}`);
        const body = (await res.json()) as {
            transaction: { id: string; eInvoiceIrn?: string; eWayBillNo?: string };
            collections: Record<string, unknown[]>;
            versions: Record<string, number>;
        };
        createdTxId = body.transaction.id;
        assert.equal(createdTxId, 'TRN-STAFF-1');
        assert.equal(body.transaction.eInvoiceIrn, undefined, 'Staff-supplied eInvoiceIrn must be stripped');
        assert.equal(body.transaction.eWayBillNo, undefined, 'Staff-supplied eWayBillNo must be stripped');

        // Verify inventory decremented atomically and version incremented
        assert.ok(body.versions.inventory > beforeInv.version);
        const updatedProd = (body.collections.inventory as Array<{ id: string; stock: number }>)
            .find(p => p.id === 'inv-1');
        assert.equal(updatedProd?.stock, startStock - 2);

        // Verify inventoryLogs, warrantyLogs, scrapInventory, and transactions updated
        assert.ok(body.collections.inventoryLogs.length >= 1);
        assert.ok(body.collections.warrantyLogs.length >= 1);
        assert.ok(body.collections.scrapInventory.length >= 1);
        assert.equal(
            (body.collections.transactions as Array<{ id: string }>).some(t => t.id === createdTxId),
            true,
        );
    });

    it('rejects sale with insufficient stock (409) and leaves inventory & versions untouched', async () => {
        const beforeInv = (await (await api('/api/data/inventory', staffToken)).json()) as {
            version: number;
            data: Array<{ id: string; stock: number }>;
        };
        const res = await api('/api/checkout', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transactionId: 'TRN-OVER', transaction: {
                firmId: 'firm-1',
                invoiceNumber: 'INV-OVER-1',
                date: '2026-02-20T11:00:00Z',
                type: 'Sale',
                status: 'Paid',
                customerName: 'Too Many',
                items: [
                    {
                        id: 'inv-1',
                        name: 'Amaron 12V Battery',
                        quantity: 999,
                        price: 4200,
                        gstRate: 28,
                    },
                ],
                total: 4195800,
                payments: [{ id: 'p-3', amount: 4195800, method: 'Cash', date: '2026-02-20T11:00:00Z' }],
            } }),
        });
        assert.equal(res.status, 409);

        const afterInv = (await (await api('/api/data/inventory', staffToken)).json()) as {
            version: number;
            data: Array<{ id: string; stock: number }>;
        };
        assert.equal(afterInv.version, beforeInv.version);
        assert.equal(
            afterInv.data.find(p => p.id === 'inv-1')?.stock,
            beforeInv.data.find(p => p.id === 'inv-1')?.stock,
        );
    });

    it('forbids staff from deleting a historical transaction (403)', async () => {
        const res = await api('/api/commands/transactions/delete', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transactionId: createdTxId, confirmed: true }),
        });
        assert.equal(res.status, 403);
    });

    it('enforces bounded stock adjustments and performs valid adjustment & stock-take', async () => {
        // Out-of-bounds delta (> 500) rejected
        const badDelta = await api('/api/commands/stock/adjust', staffToken, {
            method: 'POST',
            body: JSON.stringify({ inventoryItemId: 'inv-1', newQuantity: 999, reason: 'Huge jump' }),
        });
        assert.equal(badDelta.status, 400);

        // Serial-tracked item > 1 rejected
        const badSerial = await api('/api/commands/stock/adjust', staffToken, {
            method: 'POST',
            body: JSON.stringify({ inventoryItemId: 'inv-serial-1', newQuantity: 2, reason: 'Invalid serial qty' }),
        });
        assert.equal(badSerial.status, 400);

        // Valid adjustment succeeds
        const goodAdj = await api('/api/commands/stock/adjust', staffToken, {
            method: 'POST',
            body: JSON.stringify({ inventoryItemId: 'inv-1', newQuantity: 12, reason: 'Physical count' }),
        });
        assert.equal(goodAdj.status, 200);
        const adjBody = (await goodAdj.json()) as {
            collections: { inventory: Array<{ id: string; stock: number }> };
        };
        assert.equal(adjBody.collections.inventory.find(p => p.id === 'inv-1')?.stock, 12);

        // Stock take succeeds
        const stRes = await api('/api/commands/stock/stock-take', staffToken, {
            method: 'POST',
            body: JSON.stringify({
                adjustments: [{ inventoryItemId: 'inv-1', countedQty: 11 }],
            }),
        });
        assert.equal(stRes.status, 200);
        const stBody = (await stRes.json()) as {
            collections: { inventory: Array<{ id: string; stock: number }> };
        };
        assert.equal(stBody.collections.inventory.find(p => p.id === 'inv-1')?.stock, 11);
    });

    it('supports staff service jobs, warranty logs, scrap items, customer profiles, and notifications', async () => {
        // Service job create + patch
        const sjCreate = await api('/api/ops/service-jobs', staffToken, {
            method: 'POST',
            body: JSON.stringify({
                id: 'sj-1',
                customerName: 'Anil',
                customerPhone: '9123456789',
                vehicleDetails: 'KA-01-AB-1234',
                issueDescription: 'Battery slow charging',
                priority: 'Medium',
            }),
        });
        assert.equal(sjCreate.status, 201);

        const sjPatch = await api('/api/ops/service-jobs/sj-1', staffToken, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'Completed' }),
        });
        assert.equal(sjPatch.status, 200);

        // Warranty log create + patch
        const wlCreate = await api('/api/ops/warranty-logs', staffToken, {
            method: 'POST',
            body: JSON.stringify({
                id: 'wl-1',
                serialNumber: 'AMR-2026-001',
                customerName: 'Ravi Kumar',
                status: 'Active',
            }),
        });
        assert.equal(wlCreate.status, 201);

        const wlPatch = await api('/api/ops/warranty-logs/wl-1', staffToken, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'Claimed' }),
        });
        assert.equal(wlPatch.status, 200);

        // Scrap create + patch
        const scCreate = await api('/api/ops/scrap', staffToken, {
            method: 'POST',
            body: JSON.stringify({
                id: 'scrap-1',
                productName: 'Old 12V Scrap',
                quantity: 2,
                purchasePrice: 1200,
                status: 'In Stock',
            }),
        });
        assert.equal(scCreate.status, 201);

        const scPatch = await api('/api/ops/scrap/scrap-1', staffToken, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'Sold', notes: 'Sold to recycler' }),
        });
        assert.equal(scPatch.status, 200);

        // Customer profile upsert
        const custRes = await api('/api/ops/customers/cust-1', staffToken, {
            method: 'PUT',
            body: JSON.stringify({
                name: 'Ravi Kumar',
                phone: '9876543210',
                email: 'ravi@example.com',
            }),
        });
        assert.equal(custRes.status, 200);

        // Notifications sync, read, mark-all-read, dismiss
        const dueSale = await api('/api/checkout', staffToken, {
            method: 'POST',
            body: JSON.stringify({ transaction: {
                firmId: 'firm-1', type: 'Sale', status: 'Due', customerName: 'Late Payer',
                date: '2026-02-21T10:00:00Z', dueDate: '2026-02-25',
                items: [{ id: 'inv-1', name: 'Amaron 12V Battery', quantity: 1, price: 4200 }],
                total: 4200, payments: [],
            } }),
        });
        assert.equal(dueSale.status, 201);
        const notifSync = await api('/api/commands/notifications/sync-due-reminders', staffToken, {
            method: 'POST',
            body: JSON.stringify({}),
        });
        assert.equal(notifSync.status, 200);
        const notifBody = (await notifSync.json()) as {
            collections: { appNotifications: Array<{ id: string }> };
        };
        const notifId = notifBody.collections.appNotifications[0]?.id;
        assert.ok(notifId, 'Expected created notification id');

        const notifRead = await api(`/api/ops/notifications/${notifId}/read`, staffToken, {
            method: 'PATCH',
        });
        assert.equal(notifRead.status, 200);

        const notifAll = await api('/api/ops/notifications/mark-all-read', staffToken, {
            method: 'POST',
        });
        assert.equal(notifAll.status, 200);

        const notifDismiss = await api(`/api/ops/notifications/${notifId}`, staffToken, {
            method: 'DELETE',
        });
        assert.equal(notifDismiss.status, 200);
    });
});

describe('scoped-ops: other write paths cannot be used to bypass staff limits', () => {
    const post = (path: string, body: unknown, token = staffToken) =>
        api(path, token, { method: 'POST', body: JSON.stringify(body) });

    it('blocks staff from PATCH, stock-in, import and reset', async () => {
        const patch = await api('/api/data/inventory', staffToken, {
            method: 'PATCH',
            body: JSON.stringify({ operations: [{ op: 'upsert', id: 'inv-1', value: { stock: 9999 }, merge: true }] }),
        });
        assert.equal(patch.status, 403);
        for (const path of ['/api/commands/stock/add', '/api/commands/purchases/add', '/api/data/import', '/api/data/reset']) {
            assert.equal((await post(path, {})).status, 403, path);
        }
    });

    it('limits staff stock changes on every stock command and records them', async () => {
        assert.equal((await post('/api/commands/stock/update-quantity', { inventoryItemId: 'inv-1', quantityToAdd: 501 })).status, 400);
        assert.equal((await post('/api/commands/stock/stock-take', { adjustments: [{ inventoryItemId: 'inv-1', countedQty: 900 }] })).status, 400);
        assert.equal((await post('/api/commands/stock/adjust', { inventoryItemId: 'inv-1', newQuantity: 9, reason: ' ' })).status, 400);
        assert.equal((await post('/api/commands/stock/adjust', { inventoryItemId: 'inv-1', newQuantity: 900, reason: 'Bulk' }, adminToken)).status, 200);
        assert.equal((await post('/api/commands/stock/adjust', { inventoryItemId: 'inv-1', newQuantity: 10, reason: 'Undo' }, adminToken)).status, 200);
        const { entries } = (await (await api('/api/audit', adminToken)).json()) as { entries: Array<{ action: string; username: string }> };
        assert.ok(entries.some(e => e.username === 'staff' && e.action === 'OPS_STOCK_ADJUST'));
        assert.ok(entries.some(e => e.username === 'staff' && e.action === 'OPS_STOCK_TAKE'));
    });

    it('keeps admin-issued e-invoice details when staff edit the bill', async () => {
        const patch = await api('/api/data/transactions', adminToken, {
            method: 'PATCH',
            body: JSON.stringify({ operations: [{ op: 'upsert', id: 'TRN-STAFF-1', value: { eInvoiceIrn: 'IRN-REAL' }, merge: true, precondition: { exists: true } }] }),
        });
        assert.equal(patch.status, 200);
        const { data } = (await (await api('/api/data/transactions', staffToken)).json()) as { data: Array<Record<string, unknown>> };
        const bill = data.find(t => t.id === 'TRN-STAFF-1')!;
        const edit = await post('/api/checkout', {
            existingTransactionId: bill.id,
            transaction: { ...bill, notes: 'edited', eInvoiceIrn: 'IRN-FAKE', eWayBillNo: 'EWB-FAKE' },
        });
        assert.equal(edit.status, 200, await edit.clone().text());
        const { transaction } = (await edit.json()) as { transaction: Record<string, unknown> };
        assert.equal(transaction.eInvoiceIrn, 'IRN-REAL');
        assert.equal(transaction.eWayBillNo, undefined);
    });

    it('shows staff which periods are locked without the profit figures', async () => {
        const body = (await (await api('/api/closes', staffToken)).json()) as { dailyCloses: Array<Record<string, unknown>> };
        assert.equal(body.dailyCloses[0].date, '2026-01-15');
        assert.equal('snapshot' in body.dailyCloses[0], false);
        assert.equal('expectedCash' in body.dailyCloses[0], false);
    });

    it('streams only staff-readable collection versions to staff', async () => {
        const controller = new AbortController();
        const res = await api('/api/data/events', staffToken, { signal: controller.signal });
        const { value } = await res.body!.getReader().read();
        controller.abort();
        const text = new TextDecoder().decode(value);
        assert.match(text, /"inventory"/);
        assert.match(text, /"periodCloses"/);
        assert.doesNotMatch(text, /"expenses"/);
    });

    it('rejects a duplicate service job id and handles ids containing a percent sign', async () => {
        assert.equal((await post('/api/ops/service-jobs', { id: 'sj-1', customerName: 'A', issueDescription: 'B' })).status, 409);
        const customer = await api(`/api/ops/customers/${encodeURIComponent('100% Power|98')}`, staffToken, {
            method: 'PUT', body: JSON.stringify({ name: '100% Power', phone: '98' }),
        });
        assert.equal(customer.status, 200);
    });
});
