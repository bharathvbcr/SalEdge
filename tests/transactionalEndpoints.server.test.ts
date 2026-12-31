/**
 * LIVE-SERVER TRANSACTIONAL ENDPOINTS, CONCURRENCY, RBAC & SSE SUITE
 *
 * Boots the built Express server (dist-server/index.mjs) against an isolated
 * temp SQLite DB and verifies:
 *  1. Two concurrent sales of distinct serials both succeed with zero conflicts.
 *  2. Two concurrent sales of the same serial yield one success and one rejection with no negative stock or orphan records.
 *  3. Editing and deleting a transaction update all collections atomically and write audit logs.
 *  4. RBAC middleware enforces admin-only access on delete and purchase endpoints.
 *  5. The purchase commands manage stock intake, reversal, and audit trails atomically.
 *  6. GET /api/data/events broadcasts committed versions to other connected clients via SSE.
 */
process.env.TXN_TEST_PORT = String(4900 + Math.floor(Math.random() * 100));
const PORT = process.env.TXN_TEST_PORT;
const BASE = `http://127.0.0.1:${PORT}`;

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-txn-'));
const SERVER_LOG = `${TMP_ROOT}/server.log`;

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;
let adminToken = '';
let staffToken = '';

function apiReq(
    endpoint: string,
    token: string,
    options: RequestInit = {},
): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${endpoint}`, { ...options, headers });
}

function command(name: string, token: string, body: unknown): Promise<Response> {
    return apiReq(`/api/commands/${name}`, token, { method: 'POST', body: JSON.stringify(body) });
}

function checkout(token: string, body: unknown): Promise<Response> {
    return apiReq('/api/checkout', token, { method: 'POST', body: JSON.stringify(body) });
}

const recordSale = (token: string, transaction: unknown) => checkout(token, { transaction });
const SALE_OK = 201;
const SALE_REJECTED = 409;

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child && child.exitCode !== null) {
            throw new Error(`Server exited (code ${child.exitCode}) — see ${SERVER_LOG}`);
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* booting */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

function buildSalePayload(invId: string, serial: string, customerName: string) {
    return {
        firmId: 'FIRM-1',
        type: 'Sale',
        date: '2026-03-15T10:00:00.000Z',
        customerName,
        customerPhone: '9999999999',
        items: [
            {
                id: invId,
                name: 'Exide IT500',
                quantity: 1,
                price: 15000,
                purchasePrice: 11000,
                serialNumbers: serial,
                guaranteePeriodMonths: 36,
                warrantyPeriodMonths: 24,
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 15000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2200,
        total: 15000,
        payments: [{ method: 'Cash', amount: 15000 }],
        status: 'Paid',
    };
}

before(async () => {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run `bun run build:server` before tests');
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

    const adminLogin = await apiReq('/api/auth/login', '', {
        method: 'POST',
        body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(adminLogin.status, 200);
    adminToken = ((await adminLogin.json()) as { token: string }).token;

    const staffLogin = await apiReq('/api/auth/login', '', {
        method: 'POST',
        body: JSON.stringify({ username: 'staff', password: 'staff123' }),
    });
    assert.equal(staffLogin.status, 200);
    staffToken = ((await staffLogin.json()) as { token: string }).token;

    // Seed initial productTypes and inventory
    const seedRes = await apiReq('/api/data/import', adminToken, {
        method: 'POST',
        body: JSON.stringify({
            productTypes: [
                {
                    id: 'PT-1',
                    brandName: 'Exide',
                    name: 'IT500',
                    category: 'Inverter',
                    specifications: { capacity: '150Ah', voltage: '12V' },
                },
            ],
            inventory: [
                {
                    id: 'INV-A',
                    firmId: 'SHARED',
                    productTypeId: 'PT-1',
                    type: 'New',
                    serialNumber: 'SN-A',
                    purchaseDate: '2026-01-01',
                    purchasePrice: 11000,
                    mrp: 15000,
                    stock: 1,
                },
                {
                    id: 'INV-B',
                    firmId: 'SHARED',
                    productTypeId: 'PT-1',
                    type: 'New',
                    serialNumber: 'SN-B',
                    purchaseDate: '2026-01-01',
                    purchasePrice: 11000,
                    mrp: 15000,
                    stock: 1,
                },
                {
                    id: 'INV-GUARD',
                    firmId: 'SHARED',
                    productTypeId: 'PT-1',
                    type: 'New',
                    serialNumber: '',
                    purchaseDate: '2026-01-01',
                    purchasePrice: 11000,
                    mrp: 15000,
                    stock: 5,
                },
                {
                    id: 'INV-RACE',
                    firmId: 'SHARED',
                    productTypeId: 'PT-1',
                    type: 'New',
                    serialNumber: 'SN-RACE',
                    purchaseDate: '2026-01-01',
                    purchasePrice: 11000,
                    mrp: 15000,
                    stock: 1,
                },
                {
                    id: 'INV-EDIT',
                    firmId: 'SHARED',
                    productTypeId: 'PT-1',
                    type: 'New',
                    serialNumber: 'SN-EDIT',
                    purchaseDate: '2026-01-01',
                    purchasePrice: 11000,
                    mrp: 15000,
                    stock: 1,
                },
            ],
            transactions: [],
            inventoryLogs: [],
            warrantyLogs: [],
            scrapInventory: [],
            purchases: [],
        }),
    });
    assert.equal(seedRes.status, 200);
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
        for (const entry of fs.readdirSync(TMP_ROOT)) {
            if (entry === 'server.log') continue;
            fs.rmSync(`${TMP_ROOT}/${entry}`, { recursive: true, force: true });
        }
    } catch { /* best effort */ }
});

describe('transactional checkout endpoints', () => {
    it('allows two concurrent checkouts for distinct serials to both succeed with zero conflicts', async () => {
        const [resA, resB] = await Promise.all([
            recordSale(adminToken, buildSalePayload('INV-A', 'SN-A', 'Counter Customer')),
            recordSale(staffToken, buildSalePayload('INV-B', 'SN-B', 'Mobile Customer')),
        ]);

        assert.equal(resA.status, SALE_OK);
        assert.equal(resB.status, SALE_OK);

        const bodyA = await resA.json() as { transaction: { id: string }; versions: Record<string, number> };
        const bodyB = await resB.json() as { transaction: { id: string }; versions: Record<string, number> };
        assert.notEqual(bodyA.transaction.id, bodyB.transaction.id);

        const allData = await (await apiReq('/api/data', adminToken)).json() as {
            inventory: { id: string; stock: number }[];
            transactions: { id: string }[];
            inventoryLogs: { referenceId: string }[];
            warrantyLogs: { serialNumber: string }[];
        };

        assert.equal(allData.inventory.find(i => i.id === 'INV-A')?.stock, 0);
        assert.equal(allData.inventory.find(i => i.id === 'INV-B')?.stock, 0);
        assert.ok(allData.transactions.some(t => t.id === bodyA.transaction.id));
        assert.ok(allData.transactions.some(t => t.id === bodyB.transaction.id));
        assert.ok(allData.inventoryLogs.some(l => l.referenceId === bodyA.transaction.id));
        assert.ok(allData.inventoryLogs.some(l => l.referenceId === bodyB.transaction.id));
        assert.ok(allData.warrantyLogs.some(w => w.serialNumber === 'SN-A'));
        assert.ok(allData.warrantyLogs.some(w => w.serialNumber === 'SN-B'));
    });

    it('serializes two concurrent checkouts for the same serial: one success and one rejection with no orphan records', async () => {
        const [r1, r2] = await Promise.all([
            recordSale(adminToken, buildSalePayload('INV-RACE', 'SN-RACE', 'Buyer 1')),
            recordSale(staffToken, buildSalePayload('INV-RACE', 'SN-RACE', 'Buyer 2')),
        ]);

        const statuses = [r1.status, r2.status].sort();
        assert.deepEqual(statuses, [SALE_OK, SALE_REJECTED]);

        const rejected = r1.status === SALE_REJECTED ? r1 : r2;
        const errBody = await rejected.json() as { error: string; code: string };
        assert.equal(errBody.code, 'insufficient_stock');
        assert.match(errBody.error, /SN-RACE/);

        const allData = await (await apiReq('/api/data', adminToken)).json() as {
            inventory: { id: string; stock: number }[];
            transactions: { items: { serialNumbers?: string }[] }[];
            warrantyLogs: { serialNumber: string }[];
            inventoryLogs: { inventoryItemId: string }[];
        };

        assert.equal(allData.inventory.find(i => i.id === 'INV-RACE')?.stock, 0);
        const raceTxns = allData.transactions.filter(t => t.items.some(i => i.serialNumbers === 'SN-RACE'));
        const raceWarranties = allData.warrantyLogs.filter(w => w.serialNumber === 'SN-RACE');
        const raceLogs = allData.inventoryLogs.filter(l => l.inventoryItemId === 'INV-RACE');
        assert.equal(raceTxns.length, 1);
        assert.equal(raceWarranties.length, 1);
        assert.equal(raceLogs.length, 1);
    });

    it('replays a repeated checkout, and rejects double conversion, over-returns and un-issuing a bill', async () => {
        const stock = async () => {
            const { data } = await (await apiReq('/api/data/inventory', adminToken)).json() as { data: { id: string; stock: number }[] };
            return data.find(i => i.id === 'INV-GUARD')!.stock;
        };
        const expectCode = async (res: Response, status: number, code: string) => {
            const body = await res.json() as { code?: string };
            assert.deepEqual([res.status, body.code], [status, code]);
        };
        const sale = buildSalePayload('INV-GUARD', '', 'Guard Buyer');

        const first = await checkout(staffToken, { transactionId: 'TRN-GUARD-1', transaction: sale });
        assert.equal(first.status, 201);
        const issued = (await first.json() as { transaction: { invoiceNumber: string } }).transaction;
        const again = await checkout(staffToken, { transactionId: 'TRN-GUARD-1', transaction: sale });
        assert.equal(again.status, 200);
        const replay = await again.json() as { replayed: boolean; transaction: { invoiceNumber: string } };
        assert.equal(replay.replayed, true);
        assert.equal(replay.transaction.invoiceNumber, issued.invoiceNumber);
        assert.equal(await stock(), 4);
        await expectCode(await checkout(staffToken, {
            transactionId: 'TRN-GUARD-1', transaction: { ...sale, customerName: 'Someone Else' },
        }), 409, 'duplicate_transaction');

        await expectCode(await checkout(staffToken, {
            existingTransactionId: 'TRN-GUARD-1', transaction: { ...sale, status: 'Quotation' },
        }), 400, 'invalid_status');

        const refund = { ...sale, type: 'Return', originalTransactionId: 'TRN-GUARD-1' };
        assert.equal((await checkout(staffToken, { transaction: refund })).status, 201);
        await expectCode(await checkout(staffToken, { transaction: refund }), 409, 'return_exceeds_sale');
        assert.equal(await stock(), 5);

        assert.equal((await checkout(staffToken, { transactionId: 'TRN-GUARD-Q', transaction: { ...sale, status: 'Quotation' } })).status, 201);
        assert.equal((await checkout(staffToken, { convertFromQuotationId: 'TRN-GUARD-Q', transaction: sale })).status, 201);
        await expectCode(await checkout(staffToken, { convertFromQuotationId: 'TRN-GUARD-Q', transaction: sale }), 409, 'already_converted');
        assert.equal(await stock(), 4);
    });

    it('edits and deletes a transaction atomically and records an audit log entry', async () => {
        // Create quotation first (no stock deduction)
        const createRes = await recordSale(adminToken, { ...buildSalePayload('INV-EDIT', 'SN-EDIT', 'Quote Buyer'), status: 'Quotation' });
        assert.equal(createRes.status, SALE_OK);
        const created = await createRes.json() as { transaction: { id: string } };
        const txId = created.transaction.id;

        // Convert quotation -> Paid sale by editing it
        const editRes = await checkout(staffToken, { existingTransactionId: txId, transaction: { ...buildSalePayload('INV-EDIT', 'SN-EDIT', 'Quote Buyer'), status: 'Paid' } });
        assert.equal(editRes.status, 200);
        const edited = await editRes.json() as { collections: { inventory: { id: string; stock: number }[]; warrantyLogs: { transactionId: string }[] } };
        assert.equal(edited.collections.inventory.find(i => i.id === 'INV-EDIT')?.stock, 0);
        assert.ok(edited.collections.warrantyLogs.some(w => w.transactionId === txId));

        // Staff cannot delete transaction (403)
        const staffDelete = await command('transactions/delete', staffToken, { transactionId: txId });
        assert.equal(staffDelete.status, 403);

        // Admin deletes transaction -> restores stock, removes warranty log, writes audit_log
        const adminDelete = await command('transactions/delete', adminToken, { transactionId: txId });
        assert.equal(adminDelete.status, 200);
        const delBody = await adminDelete.json() as {
            ok: boolean;
            collections: {
                inventory: { id: string; stock: number }[];
                warrantyLogs: { transactionId: string }[];
                transactions: { id: string }[];
            };
        };
        assert.equal(delBody.ok, true);
        assert.equal(delBody.collections.inventory.find(i => i.id === 'INV-EDIT')?.stock, 1);
        assert.ok(!delBody.collections.warrantyLogs.some(w => w.transactionId === txId));
        assert.ok(!delBody.collections.transactions.some(t => t.id === txId));

        const auditRes = await apiReq('/api/audit?limit=20', adminToken);
        const auditBody = await auditRes.json() as { entries: { action: string; entityType: string; entityId: string }[] };
        assert.ok(auditBody.entries.some(e => e.action === 'DELETE' && e.entityType === 'Transaction' && e.entityId === txId));
    });
});

describe('transactional purchase endpoints & RBAC', () => {
    const purchasePayload = {
        firmId: 'FIRM-1',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'PI-500',
        date: '2026-03-01',
        entryDate: '2026-03-01T08:00:00.000Z',
        items: [
            {
                productTypeId: 'PT-1',
                type: 'New',
                quantity: 1,
                unitPrice: 10000,
                mrp: 14500,
                taxRate: 28,
                taxAmount: 2800,
                total: 12800,
                serialNumbers: ['PUR-SN-1'],
            },
        ],
        subtotal: 10000,
        totalTax: 2800,
        totalAmount: 12800,
        status: 'Received',
        paymentStatus: 'Paid',
        paidAmount: 12800,
    };

    it('enforces admin-only RBAC on purchase endpoints', async () => {
        const staffCreate = await command('purchases/add', staffToken, { purchase: purchasePayload });
        assert.equal(staffCreate.status, 403);

        const staffUpdate = await command('purchases/update', staffToken, { purchase: { ...purchasePayload, id: 'PUR-1' } });
        assert.equal(staffUpdate.status, 403);

        const staffDelete = await command('purchases/delete', staffToken, { purchaseId: 'PUR-1' });
        assert.equal(staffDelete.status, 403);
    });

    it('creates, updates, and deletes purchases atomically with stock validation and audit log', async () => {
        const createRes = await command('purchases/add', adminToken, { purchase: purchasePayload });
        assert.equal(createRes.status, 200);
        const created = await createRes.json() as {
            purchase: { id: string };
            collections: { inventory: { serialNumber: string; stock: number }[] };
        };
        assert.ok(created.collections.inventory.some(i => i.serialNumber === 'PUR-SN-1' && i.stock === 1));

        // Duplicate serial in another purchase is rejected
        const dupRes = await command('purchases/add', adminToken, { purchase: purchasePayload });
        assert.equal(dupRes.status, 400);

        // Update purchase serial from PUR-SN-1 to PUR-SN-2
        const updateRes = await command('purchases/update', adminToken, {
            purchase: {
                ...purchasePayload,
                id: created.purchase.id,
                items: [{ ...purchasePayload.items[0], serialNumbers: ['PUR-SN-2'] }],
            },
        });
        assert.equal(updateRes.status, 200);
        const updated = await updateRes.json() as {
            collections: { inventory: { serialNumber: string }[] };
        };
        assert.ok(!updated.collections.inventory.some(i => i.serialNumber === 'PUR-SN-1'));
        assert.ok(updated.collections.inventory.some(i => i.serialNumber === 'PUR-SN-2'));

        // Delete purchase -> removes stock & writes audit log
        const delRes = await command('purchases/delete', adminToken, { purchaseId: created.purchase.id });
        assert.equal(delRes.status, 200);
        const delBody = await delRes.json() as {
            collections: { inventory: { serialNumber: string }[] };
        };
        assert.ok(!delBody.collections.inventory.some(i => i.serialNumber === 'PUR-SN-2'));

        const auditRes = await apiReq('/api/audit?limit=20', adminToken);
        const auditBody = await auditRes.json() as { entries: { action: string; entityType: string; entityId: string }[] };
        assert.ok(auditBody.entries.some(e => e.action === 'DELETE' && e.entityType === 'Purchase' && e.entityId === created.purchase.id));
    });
});

describe('SSE version broadcast (/api/data/events)', () => {
    it('broadcasts committed collection versions to connected clients promptly', async () => {
        const controller = new AbortController();
        const sseRes = await fetch(`${BASE}/api/data/events`, {
            headers: {
                Accept: 'text/event-stream',
                Authorization: `Bearer ${staffToken}`,
            },
            signal: controller.signal,
        });
        assert.equal(sseRes.status, 200);
        assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        async function readNextEvent(timeoutMs = 5000): Promise<{ event: string; data: Record<string, unknown> }> {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const sep = buffer.indexOf('\n\n');
                if (sep !== -1) {
                    const frame = buffer.slice(0, sep);
                    buffer = buffer.slice(sep + 2);
                    let event = 'message';
                    const dataLines: string[] = [];
                    for (const line of frame.split(/\r?\n/)) {
                        if (line.startsWith('event:')) event = line.slice(6).trim();
                        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
                    }
                    if (dataLines.length > 0) {
                        return { event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> };
                    }
                    continue;
                }
                const { value, done } = await reader.read();
                if (done) throw new Error('SSE stream closed unexpectedly');
                buffer += decoder.decode(value, { stream: true });
            }
            throw new Error('Timed out waiting for SSE event');
        }

        try {
            const connected = await readNextEvent();
            assert.equal(connected.event, 'connected');
            assert.equal(typeof connected.data.versions, 'object');

            // Trigger a sale from admin client
            const saleRes = await recordSale(adminToken, buildSalePayload('INV-EDIT', 'SN-EDIT', 'SSE Buyer'));
            assert.equal(saleRes.status, SALE_OK);
            const saleBody = await saleRes.json() as { versions: Record<string, number> };

            const broadcast = await readNextEvent();
            assert.equal(broadcast.event, 'versions');
            const versions = broadcast.data.versions as Record<string, number>;
            assert.equal(versions.inventory, saleBody.versions.inventory);
            assert.equal(versions.transactions, saleBody.versions.transactions);
            assert.equal(versions.warrantyLogs, saleBody.versions.warrantyLogs);
            assert.equal(versions.inventoryLogs, saleBody.versions.inventoryLogs);
        } finally {
            controller.abort();
        }
    });
});
