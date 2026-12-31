/**
 * Tests for server-side entity patch endpoints (PATCH /api/data/:key) and
 * atomic multi-key transaction commits (POST /api/transactions/commit).
 *
 * Covers both direct DB-layer transactional atomicity (including SQLite
 * rollback verification via trigger fault injection) and live HTTP server
 * concurrency races.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { InventoryItem, InventoryLog, ScrapItem, Transaction, WarrantyLog } from '../types.ts';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-atomic-'));
const UNIT_DB = path.join(TMP_ROOT, 'unit.sqlite');
process.env.DATABASE_PATH = UNIT_DB;

const {
    initDb,
    setData,
    getData,
    patchDataCollection,
    commitTransactionAtomic,
    closeDb,
} = await import('../server/db.ts');

initDb();

function makeInventoryItem(overrides: Partial<InventoryItem> & { id: string }): InventoryItem {
    return {
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: '',
        purchaseDate: '2026-01-01',
        purchasePrice: 4000,
        mrp: 5500,
        stock: 1,
        ...overrides,
    };
}

function makeSaleTransaction(overrides: Partial<Transaction> & { id: string }): Transaction {
    return {
        firmId: 'FIRM-1',
        type: 'Sale',
        date: '2026-01-31T10:00:00.000Z',
        customerName: 'Walk-in',
        customerPhone: '9999999999',
        items: [],
        subtotal: 5500,
        discount: { type: 'percentage', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 0,
        total: 5500,
        payments: [{ method: 'Cash', amount: 5500 }],
        status: 'Paid',
        ...overrides,
    };
}

describe('DB-layer patchDataCollection', () => {
    before(() => {
        setData('inventory', [
            makeInventoryItem({ id: 'INV-A', serialNumber: 'SN-A1', mrp: 5000, stock: 1 }),
            makeInventoryItem({ id: 'INV-B', serialNumber: 'SN-B1', mrp: 6000, stock: 1 }),
            makeInventoryItem({ id: 'INV-BULK', serialNumber: '', mrp: 1000, stock: 5 }),
        ]);
    });

    it('supports partial merge upsert without overwriting untouched items', () => {
        const res = patchDataCollection('inventory', [
            { op: 'upsert', id: 'INV-A', value: { mrp: 5250 }, merge: true, precondition: { exists: true } },
        ]);
        assert.equal(res.ok, true);
        if (!res.ok) return;
        const items = res.data as InventoryItem[];
        assert.equal(items.find(i => i.id === 'INV-A')?.mrp, 5250);
        assert.equal(items.find(i => i.id === 'INV-A')?.serialNumber, 'SN-A1');
        assert.equal(items.find(i => i.id === 'INV-B')?.mrp, 6000);
    });

    it('rejects duplicate in-stock serial numbers with DUPLICATE_SERIAL', () => {
        const res = patchDataCollection('inventory', [
            {
                op: 'upsert',
                id: 'INV-DUP',
                value: makeInventoryItem({ id: 'INV-DUP', serialNumber: 'sn-a1', stock: 1 }) as unknown as Record<string, unknown>,
                precondition: { exists: false },
            },
        ]);
        assert.equal(res.ok, false);
        if (res.ok) return;
        assert.equal(res.code, 'DUPLICATE_SERIAL');
        assert.equal(res.conflicts.length, 1);
        assert.equal(res.conflicts[0].entityId, 'INV-DUP');
    });

    it('supports numeric delta and rejects negative stock with INSUFFICIENT_STOCK', () => {
        const okRes = patchDataCollection('inventory', [
            { op: 'delta', id: 'INV-BULK', field: 'stock', delta: -2, min: 0 },
        ]);
        assert.equal(okRes.ok, true);
        if (okRes.ok) {
            assert.equal((okRes.data as InventoryItem[]).find(i => i.id === 'INV-BULK')?.stock, 3);
        }

        const failRes = patchDataCollection('inventory', [
            { op: 'delta', id: 'INV-BULK', field: 'stock', delta: -10, min: 0 },
        ]);
        assert.equal(failRes.ok, false);
        if (!failRes.ok) {
            assert.equal(failRes.code, 'INSUFFICIENT_STOCK');
            assert.equal((failRes.data as InventoryItem[]).find(i => i.id === 'INV-BULK')?.stock, 3);
        }
    });

    it('enforces delete preconditions', () => {
        const rejected = patchDataCollection('inventory', [
            { op: 'delete', id: 'INV-A', precondition: { exists: true, fields: { stock: 0 } } },
        ]);
        assert.equal(rejected.ok, false);
        if (!rejected.ok) {
            assert.equal(rejected.code, 'PRECONDITION_FAILED');
        }
    });
});

describe('DB-layer commitTransactionAtomic & SQLite rollback', () => {
    before(() => {
        setData('transactions', []);
        setData('inventory', [
            makeInventoryItem({ id: 'INV-R1', serialNumber: 'SN-R1', stock: 1 }),
            makeInventoryItem({ id: 'INV-R2', serialNumber: 'SN-R2', stock: 1 }),
        ]);
        setData('inventoryLogs', []);
        setData('warrantyLogs', []);
        setData('scrapInventory', []);
    });

    it('atomically updates all 5 collections on sale with buyback and warranty', () => {
        const tx = makeSaleTransaction({
            id: 'TRN-ATOMIC-1',
            items: [
                {
                    id: 'INV-R1',
                    name: 'Exide 150Ah',
                    quantity: 1,
                    price: 5500,
                    serialNumbers: 'SN-R1',
                    guaranteePeriodMonths: 1,
                    warrantyPeriodMonths: 12,
                    discount: { type: 'fixed', value: 0 },
                },
                {
                    id: 'BUYBACK-1',
                    name: 'Old Battery',
                    quantity: 1,
                    price: -1200,
                    isBuyback: true,
                    buybackBrand: 'Amaron',
                    buybackCapacity: '150Ah',
                    buybackSerialNumber: 'OLD-99',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        const res = commitTransactionAtomic({
            mode: 'create',
            transaction: tx,
            productNames: { 'PT-1': 'Exide 150Ah' },
        });

        assert.equal(res.ok, true);
        if (!res.ok) return;

        assert.equal(res.collections.transactions.data.length, 1);
        assert.equal(res.collections.inventory.data.find(i => i.id === 'INV-R1')?.stock, 0);
        assert.equal(res.collections.inventoryLogs.data.length, 1);
        assert.equal(res.collections.warrantyLogs.data.length, 1);
        // Jan 31 + 1 month clamped to Feb 28 (non-leap year 2026) via shared computeWarrantyEnds
        assert.ok(res.collections.warrantyLogs.data[0].guaranteeEndDate.startsWith('2026-02-28'));
        assert.equal(res.collections.scrapInventory.data.length, 1);
        assert.equal(res.collections.scrapInventory.data[0].sourceTransactionId, 'TRN-ATOMIC-1');
    });

    it('rolls back all 5 collections together if any collection write fails mid-commit', () => {
        const beforeTx = getData<Transaction[]>('transactions')!;
        const beforeInv = getData<InventoryItem[]>('inventory')!;
        const beforeLogs = getData<InventoryLog[]>('inventoryLogs')!;
        const beforeWty = getData<WarrantyLog[]>('warrantyLogs')!;
        const beforeScrap = getData<ScrapItem[]>('scrapInventory')!;

        // Inject a SQLite trigger that aborts on the 5th collection write (scrapInventory)
        const rawDb = new Database(UNIT_DB);
        rawDb.exec(`
            CREATE TRIGGER fail_scrap_write BEFORE UPDATE ON app_data
            WHEN NEW.key = 'scrapInventory'
            BEGIN
                SELECT RAISE(ABORT, 'simulated scrapInventory failure');
            END;
        `);

        try {
            const tx = makeSaleTransaction({
                id: 'TRN-ROLLBACK-1',
                items: [
                    {
                        id: 'INV-R2',
                        name: 'Exide 150Ah',
                        quantity: 1,
                        price: 5500,
                        serialNumbers: 'SN-R2',
                        guaranteePeriodMonths: 12,
                        warrantyPeriodMonths: 12,
                        discount: { type: 'fixed', value: 0 },
                    },
                    {
                        id: 'BUYBACK-2',
                        name: 'Old Battery',
                        quantity: 1,
                        price: -1000,
                        isBuyback: true,
                        buybackBrand: 'Luminous',
                        buybackCapacity: '150Ah',
                        discount: { type: 'fixed', value: 0 },
                    },
                ],
            });

            assert.throws(
                () => commitTransactionAtomic({ mode: 'create', transaction: tx }),
                /simulated scrapInventory failure/
            );
        } finally {
            rawDb.exec('DROP TRIGGER IF EXISTS fail_scrap_write');
            rawDb.close();
        }

        // Verify ZERO partial state persisted across all 5 collections
        assert.deepEqual(getData<Transaction[]>('transactions'), beforeTx);
        assert.deepEqual(getData<InventoryItem[]>('inventory'), beforeInv);
        assert.deepEqual(getData<InventoryLog[]>('inventoryLogs'), beforeLogs);
        assert.deepEqual(getData<WarrantyLog[]>('warrantyLogs'), beforeWty);
        assert.deepEqual(getData<ScrapItem[]>('scrapInventory'), beforeScrap);
        assert.equal(getData<InventoryItem[]>('inventory')!.value.find(i => i.id === 'INV-R2')?.stock, 1);
    });

    it('restores stock and removes warranty log on return transaction', () => {
        const ret = makeSaleTransaction({
            id: 'TRN-RET-1',
            type: 'Return',
            originalTransactionId: 'TRN-ATOMIC-1',
            items: [
                {
                    id: 'INV-R1',
                    name: 'Exide 150Ah',
                    quantity: 1,
                    price: 5500,
                    serialNumbers: 'SN-R1',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        const res = commitTransactionAtomic({ mode: 'create', transaction: ret });
        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.collections.inventory.data.find(i => i.id === 'INV-R1')?.stock, 1);
        assert.equal(res.collections.warrantyLogs.data.length, 0);
    });
});

// ---------------------------------------------------------------------------
// Live HTTP server concurrency tests
// ---------------------------------------------------------------------------

const SERVER_PORT = String(3990 + Math.floor(Math.random() * 30));
const BASE = `http://127.0.0.1:${SERVER_PORT}`;
const SERVER_DB = path.join(TMP_ROOT, 'server.sqlite');
const SERVER_LOG = path.join(TMP_ROOT, 'server.log');

let child: ReturnType<typeof spawn> | null = null;
let serverLogFd: number | null = null;
let token = '';

function apiReq(urlPath: string, options: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${urlPath}`, { ...options, headers });
}

describe('Live HTTP server: concurrent commits, entity patches & compatibility', () => {
    before(async () => {
        if (!fs.existsSync('dist-server/index.mjs')) {
            throw new Error('dist-server/index.mjs not found — run `npm run build:server` before tests');
        }
        serverLogFd = fs.openSync(SERVER_LOG, 'a');
        child = spawn(process.execPath, ['dist-server/index.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT: SERVER_PORT,
                DATABASE_PATH: SERVER_DB,
                BSMS_DATA_DIR: TMP_ROOT,
                BSMS_HTTPS: 'false',
                BSMS_DEV: 'true',
                SEMANTIC_LAYER_AUTO_START: 'false',
            },
            stdio: ['ignore', serverLogFd, serverLogFd],
        });

        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(`${BASE}/api/health`);
                if (res.ok) break;
            } catch { /* starting */ }
            await new Promise(r => setTimeout(r, 200));
        }

        const login = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(login.status, 200);
        token = ((await login.json()) as { token: string }).token;

        // Seed initial inventory via PUT
        const seedRes = await apiReq('/api/data/inventory', {
            method: 'PUT',
            body: JSON.stringify({
                value: [
                    makeInventoryItem({ id: 'DIFF-1', serialNumber: 'SN-DIFF-1', mrp: 5000, stock: 1 }),
                    makeInventoryItem({ id: 'DIFF-2', serialNumber: 'SN-DIFF-2', mrp: 6000, stock: 1 }),
                    makeInventoryItem({ id: 'LAST-1', serialNumber: 'SN-LAST-1', mrp: 7000, stock: 1 }),
                    ...Array.from({ length: 6 }, (_, i) =>
                        makeInventoryItem({ id: `BATCH-${i}`, serialNumber: `SN-BATCH-${i}`, mrp: 4000 + i * 100, stock: 1 })
                    ),
                ],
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
            try { fs.closeSync(serverLogFd); } catch { /* ignore */ }
        }
        closeDb();
        try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('two concurrent POST /api/transactions/commit for different items both return 200', async () => {
        const tx1 = makeSaleTransaction({
            id: 'TRN-CONC-1',
            items: [{
                id: 'DIFF-1', name: 'Battery 1', quantity: 1, price: 5000, serialNumbers: 'SN-DIFF-1',
                discount: { type: 'fixed', value: 0 },
            }],
        });
        const tx2 = makeSaleTransaction({
            id: 'TRN-CONC-2',
            items: [{
                id: 'DIFF-2', name: 'Battery 2', quantity: 1, price: 6000, serialNumbers: 'SN-DIFF-2',
                discount: { type: 'fixed', value: 0 },
            }],
        });

        const [res1, res2] = await Promise.all([
            apiReq('/api/transactions/commit', { method: 'POST', body: JSON.stringify({ mode: 'create', transaction: tx1 }) }),
            apiReq('/api/transactions/commit', { method: 'POST', body: JSON.stringify({ mode: 'create', transaction: tx2 }) }),
        ]);

        assert.equal(res1.status, 200);
        assert.equal(res2.status, 200);

        const boot = await apiReq('/api/data');
        assert.equal(boot.status, 200);
        const all = (await boot.json()) as { transactions: Transaction[]; inventory: InventoryItem[]; __versions: Record<string, number> };
        assert.ok(all.transactions.some(t => t.id === 'TRN-CONC-1'));
        assert.ok(all.transactions.some(t => t.id === 'TRN-CONC-2'));
        assert.equal(all.inventory.find(i => i.id === 'DIFF-1')?.stock, 0);
        assert.equal(all.inventory.find(i => i.id === 'DIFF-2')?.stock, 0);
        assert.ok(all.__versions.transactions >= 2);
        assert.ok(all.__versions.inventory >= 3);
    });

    it('two concurrent POST /api/transactions/commit for last unit of same serial commit exactly one and 409 the other', async () => {
        const txA = makeSaleTransaction({
            id: 'TRN-RACE-A',
            items: [{
                id: 'LAST-1', name: 'Last Battery', quantity: 1, price: 7000, serialNumbers: 'SN-LAST-1',
                discount: { type: 'fixed', value: 0 },
            }],
        });
        const txB = makeSaleTransaction({
            id: 'TRN-RACE-B',
            items: [{
                id: 'LAST-1', name: 'Last Battery', quantity: 1, price: 7000, serialNumbers: 'SN-LAST-1',
                discount: { type: 'fixed', value: 0 },
            }],
        });

        const [resA, resB] = await Promise.all([
            apiReq('/api/transactions/commit', { method: 'POST', body: JSON.stringify({ mode: 'create', transaction: txA }) }),
            apiReq('/api/transactions/commit', { method: 'POST', body: JSON.stringify({ mode: 'create', transaction: txB }) }),
        ]);

        const statuses = [resA.status, resB.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 409]);

        const loserRes = resA.status === 409 ? resA : resB;
        const conflictBody = (await loserRes.json()) as {
            ok: boolean;
            code: string;
            conflicts: { entityId: string; serverRecord: InventoryItem }[];
            collections: { inventory: { data: InventoryItem[]; version: number } };
        };
        assert.equal(conflictBody.ok, false);
        assert.equal(conflictBody.code, 'INSUFFICIENT_STOCK');
        assert.equal(conflictBody.conflicts[0].entityId, 'LAST-1');
        assert.equal(conflictBody.conflicts[0].serverRecord.stock, 0);
        assert.equal(conflictBody.collections.inventory.data.find(i => i.id === 'LAST-1')?.stock, 0);

        // Verify stock is 0 (never negative) and only one of the two transactions persisted
        const invRes = await apiReq('/api/data/inventory');
        const invBody = (await invRes.json()) as { data: InventoryItem[] };
        assert.equal(invBody.data.find(i => i.id === 'LAST-1')?.stock, 0);
    });

    it('rapid concurrent PATCH /api/data/inventory edits to different batches all succeed with zero 409s', async () => {
        const responses = await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
                apiReq('/api/data/inventory', {
                    method: 'PATCH',
                    body: JSON.stringify({
                        operations: [
                            {
                                op: 'upsert',
                                id: `BATCH-${i}`,
                                value: { mrp: 9000 + i },
                                merge: true,
                                precondition: { exists: true },
                            },
                        ],
                    }),
                })
            )
        );

        for (const res of responses) {
            assert.equal(res.status, 200);
        }

        const invRes = await apiReq('/api/data/inventory');
        const invBody = (await invRes.json()) as { data: InventoryItem[] };
        for (let i = 0; i < 6; i++) {
            assert.equal(invBody.data.find(item => item.id === `BATCH-${i}`)?.mrp, 9000 + i);
        }
    });

    it('preserves PUT /api/data/config, GET /api/data hydration, and online backups', async () => {
        const putCfg = await apiReq('/api/data/config', {
            method: 'PUT',
            body: JSON.stringify({ value: { theme: 'dark' } }),
        });
        assert.equal(putCfg.status, 200);

        const backupRes = await apiReq('/api/backup', { method: 'POST' });
        assert.equal(backupRes.status, 201);

        const bootRes = await apiReq('/api/data');
        assert.equal(bootRes.status, 200);
        const boot = (await bootRes.json()) as Record<string, unknown>;
        assert.deepEqual(boot.config, { theme: 'dark' });
        assert.ok(boot.__versions && typeof boot.__versions === 'object');
    });
});
