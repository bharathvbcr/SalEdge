/**
 * LIVE-SERVER TRANSACTIONAL COMMAND INTEGRATION TESTS
 *
 * Boots the real built server (dist-server/index.mjs) against an isolated
 * temp SQLite DB and verifies commit success, rollback on validation error,
 * and rollback on HTTP 409 version conflict across sales, purchases, stock
 * operations, and reminder sync.
 */
const PORT = String(4010 + Math.floor(Math.random() * 40));
const BASE = `http://127.0.0.1:${PORT}`;

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-cmd-'));
const SERVER_LOG = `${TMP_ROOT}/server.log`;

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;
let adminToken = '';

function apiReq(urlPath: string, options: RequestInit & { noAuth?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (adminToken && !options.noAuth) {
        headers.Authorization = `Bearer ${adminToken}`;
    }
    return fetch(`${BASE}${urlPath}`, { ...options, headers });
}

async function postCmd(urlPath: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
    const res = await apiReq(urlPath, {
        method: 'POST',
        body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, json };
}

async function getKey(key: string): Promise<{ data: any; version: number } | null> {
    const res = await apiReq(`/api/data/${key}`);
    if (res.status === 404) return null;
    assert.equal(res.status, 200);
    return (await res.json()) as { data: any; version: number };
}

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child && child.exitCode !== null) {
            throw new Error(`Server exited (code ${child.exitCode}) before healthy — see ${SERVER_LOG}`);
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* booting */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

before(async () => {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run `npm run build:server` first');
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

    const login = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(login.status, 200);
    adminToken = ((await login.json()) as { token: string }).token;

    // Seed productTypes for human-readable inventory log names & low-stock reminders
    const seedPt = await apiReq('/api/data/productTypes', {
        method: 'PUT',
        body: JSON.stringify({
            value: [{
                id: 'PT-EXIDE-150',
                brandName: 'Exide',
                name: 'InvaMaster 150Ah',
                category: 'Inverter',
                specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
                lowStockThreshold: 2,
            }],
        }),
    });
    assert.equal(seedPt.status, 200);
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
    try {
        fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    } catch { /* best effort */ }
});

describe('commands: auth enforcement', () => {
    it('rejects unauthenticated requests to command endpoints with 401', async () => {
        const res = await apiReq('/api/commands/stock/add', {
            method: 'POST',
            noAuth: true,
            body: JSON.stringify({ item: {} }),
        });
        assert.equal(res.status, 401);
    });
});

describe('commands: stock operations (commit, validation rollback, 409 rollback)', () => {
    let addedItemId = '';
    let versions: Record<string, number> = {};

    it('addStock commits inventory and inventoryLogs atomically', async () => {
        const { status, json } = await postCmd('/api/commands/stock/add', {
            item: {
                firmId: 'SHARED',
                productTypeId: 'PT-EXIDE-150',
                type: 'New',
                serialNumber: 'STK-SN-001',
                purchaseDate: '2026-08-01',
                purchasePrice: 10000,
                mrp: 14000,
                stock: 1,
            },
            versions: {},
        });
        assert.equal(status, 200);
        assert.equal(json.ok, true);
        assert.equal(json.item.serialNumber, 'STK-SN-001');
        assert.equal(json.collections.inventory.length, 1);
        assert.equal(json.collections.inventoryLogs.length, 1);
        assert.equal(json.versions.inventory, 1);
        assert.equal(json.versions.inventoryLogs, 1);

        addedItemId = json.item.id;
        versions = { ...json.versions };
    });

    it('addStock rolls back on duplicate serial validation error (400)', async () => {
        const { status, json } = await postCmd('/api/commands/stock/add', {
            item: {
                firmId: 'SHARED',
                productTypeId: 'PT-EXIDE-150',
                type: 'New',
                serialNumber: 'STK-SN-001',
                purchaseDate: '2026-08-02',
                purchasePrice: 10000,
                mrp: 14000,
                stock: 1,
            },
            versions,
        });
        assert.equal(status, 400);
        assert.match(json.error, /already in stock/i);

        // Verify zero mutations in SQLite
        const inv = await getKey('inventory');
        const logs = await getKey('inventoryLogs');
        assert.equal(inv!.version, versions.inventory);
        assert.equal(logs!.version, versions.inventoryLogs);
        assert.equal(inv!.data.length, 1);
        assert.equal(logs!.data.length, 1);
    });

    it('performStockTake commits variances and rolls back completely on 409 conflict', async () => {
        // Stale inventoryLogs version while inventory version is fresh -> MUST roll back inventory write too!
        const conflict = await postCmd('/api/commands/stock/stock-take', {
            adjustments: [{ inventoryItemId: addedItemId, countedQty: 0 }],
            versions: {
                inventory: versions.inventory,
                inventoryLogs: 999,
            },
        });
        assert.equal(conflict.status, 409);
        assert.ok(conflict.json.conflicts.includes('inventoryLogs'));
        assert.equal(conflict.json.versions.inventory, versions.inventory);
        assert.equal(conflict.json.collections.inventory[0].stock, 1);

        // Verify inventory was NOT mutated in SQLite
        const invAfterConflict = await getKey('inventory');
        assert.equal(invAfterConflict!.version, versions.inventory);
        assert.equal(invAfterConflict!.data[0].stock, 1);

        // Now submit with fresh versions -> succeeds atomically
        const ok = await postCmd('/api/commands/stock/stock-take', {
            adjustments: [{ inventoryItemId: addedItemId, countedQty: 0 }],
            versions: conflict.json.versions,
        });
        assert.equal(ok.status, 200);
        assert.equal(ok.json.changed, true);
        assert.equal(ok.json.adjustedCount, 1);
        assert.equal(ok.json.collections.inventory[0].stock, 0);
        assert.equal(ok.json.versions.inventory, versions.inventory + 1);
        assert.equal(ok.json.versions.inventoryLogs, versions.inventoryLogs + 1);
        versions = { ...ok.json.versions };

        // Restore stock back to 1 via adjustStock for downstream tests
        const adj = await postCmd('/api/commands/stock/adjust', {
            inventoryItemId: addedItemId,
            newQuantity: 1,
            reason: 'Restored after count',
            versions,
        });
        assert.equal(adj.status, 200);
        assert.equal(adj.json.collections.inventory[0].stock, 1);
        versions = { ...adj.json.versions };
    });

    it('updateStockQuantity rejects positive addition on serial-tracked item (400)', async () => {
        const res = await postCmd('/api/commands/stock/update-quantity', {
            inventoryItemId: addedItemId,
            quantityToAdd: 1,
            versions,
        });
        assert.equal(res.status, 400);
        assert.match(res.json.error, /serial number/i);
    });
});

describe('commands: purchase lifecycle (stale-closure fix, read-only delete check, audit, 409)', () => {
    let p1Id = '';
    let p2Id = '';
    let versions: Record<string, number> = {};

    before(async () => {
        const inv = await getKey('inventory');
        const logs = await getKey('inventoryLogs');
        versions = {
            inventory: inv!.version,
            inventoryLogs: logs!.version,
        };
    });

    it('addPurchase atomically writes purchases, inventory, and inventoryLogs', async () => {
        const { status, json } = await postCmd('/api/commands/purchases/add', {
            purchase: {
                firmId: 'F1',
                supplierId: 'SUP1',
                supplierInvoiceNumber: 'PB-001',
                date: '2026-08-05',
                entryDate: '2026-08-05T10:00:00Z',
                items: [{
                    productTypeId: 'PT-EXIDE-150',
                    type: 'New',
                    quantity: 2,
                    unitPrice: 10000,
                    mrp: 14000,
                    taxRate: 28,
                    taxAmount: 5600,
                    total: 25600,
                    serialNumbers: ['PUR-SN-1', 'PUR-SN-2'],
                }],
                subtotal: 20000,
                totalTax: 5600,
                totalAmount: 25600,
                status: 'Received',
                paymentStatus: 'Paid',
                paidAmount: 25600,
            },
            versions,
        });
        assert.equal(status, 200);
        p1Id = json.purchase.id;
        assert.equal(json.collections.purchases.length, 1);
        assert.ok(json.collections.inventory.some((i: any) => i.serialNumber === 'PUR-SN-1'));
        assert.ok(json.collections.inventory.some((i: any) => i.serialNumber === 'PUR-SN-2'));
        versions = { ...versions, ...json.versions };
    });

    it('importPurchases rolls back entire batch when a later bill contains a duplicate serial', async () => {
        const beforeInv = await getKey('inventory');
        const beforePur = await getKey('purchases');

        const { status, json } = await postCmd('/api/commands/purchases/import', {
            drafts: [
                {
                    firmId: 'F1',
                    supplierId: 'SUP1',
                    supplierInvoiceNumber: 'IMP-1',
                    date: '2026-08-06',
                    entryDate: '2026-08-06T10:00:00Z',
                    items: [{
                        productTypeId: 'PT-EXIDE-150',
                        type: 'New',
                        quantity: 1,
                        unitPrice: 10000,
                        mrp: 14000,
                        taxRate: 28,
                        taxAmount: 2800,
                        total: 12800,
                        serialNumbers: ['IMP-OK-1'],
                    }],
                    subtotal: 10000,
                    totalTax: 2800,
                    totalAmount: 12800,
                    status: 'Received',
                    paymentStatus: 'Paid',
                    paidAmount: 12800,
                },
                {
                    firmId: 'F1',
                    supplierId: 'SUP1',
                    supplierInvoiceNumber: 'IMP-2',
                    date: '2026-08-06',
                    entryDate: '2026-08-06T10:00:00Z',
                    items: [{
                        productTypeId: 'PT-EXIDE-150',
                        type: 'New',
                        quantity: 1,
                        unitPrice: 10000,
                        mrp: 14000,
                        taxRate: 28,
                        taxAmount: 2800,
                        total: 12800,
                        serialNumbers: ['PUR-SN-1'], // duplicate of existing stock!
                    }],
                    subtotal: 10000,
                    totalTax: 2800,
                    totalAmount: 12800,
                    status: 'Received',
                    paymentStatus: 'Paid',
                    paidAmount: 12800,
                },
            ],
            versions,
        });
        assert.equal(status, 400);
        assert.match(json.error, /already in stock/i);

        // Verify IMP-OK-1 was NOT partially committed
        const afterInv = await getKey('inventory');
        const afterPur = await getKey('purchases');
        assert.equal(afterInv!.version, beforeInv!.version);
        assert.equal(afterPur!.version, beforePur!.version);
        assert.ok(!afterInv!.data.some((i: any) => i.serialNumber === 'IMP-OK-1'));

        // Valid import succeeds
        const ok = await postCmd('/api/commands/purchases/import', {
            drafts: [{
                firmId: 'F1',
                supplierId: 'SUP1',
                supplierInvoiceNumber: 'PB-002',
                date: '2026-08-06',
                entryDate: '2026-08-06T10:00:00Z',
                items: [{
                    productTypeId: 'PT-EXIDE-150',
                    type: 'New',
                    quantity: 1,
                    unitPrice: 10000,
                    mrp: 14000,
                    taxRate: 28,
                    taxAmount: 2800,
                    total: 12800,
                    serialNumbers: ['PUR-SN-3'],
                }],
                subtotal: 10000,
                totalTax: 2800,
                totalAmount: 12800,
                status: 'Received',
                paymentStatus: 'Due',
                paidAmount: 0,
                paymentDueDate: '2026-08-12',
            }],
            versions,
        });
        assert.equal(ok.status, 200);
        p2Id = ok.json.imported[0].id;
        versions = { ...versions, ...ok.json.versions };
    });

    it('updatePurchase preserves unchanged serials and rejects genuine duplicates against post-revert inventory', async () => {
        const purKey = await getKey('purchases');
        const p1 = purKey!.data.find((p: any) => p.id === p1Id);

        // Edit PB-001: keep PUR-SN-1 unchanged, swap PUR-SN-2 -> PUR-SN-2B
        const editOk = await postCmd('/api/commands/purchases/update', {
            purchase: {
                ...p1,
                items: [{
                    ...p1.items[0],
                    serialNumbers: ['PUR-SN-1', 'PUR-SN-2B'],
                }],
            },
            versions,
        });
        assert.equal(editOk.status, 200);
        const serials = editOk.json.collections.inventory.map((i: any) => i.serialNumber);
        assert.ok(serials.includes('PUR-SN-1'), 'unchanged serial must be preserved');
        assert.ok(serials.includes('PUR-SN-2B'), 'replacement serial must be added');
        assert.ok(!serials.includes('PUR-SN-2'), 'removed serial must be reverted');
        versions = { ...versions, ...editOk.json.versions };

        // Attempt to edit PB-001 to include PUR-SN-3 (owned by PB-002) -> rejected with 400 and rolled back!
        const dupAttempt = await postCmd('/api/commands/purchases/update', {
            purchase: {
                ...editOk.json.purchase,
                items: [{
                    ...editOk.json.purchase.items[0],
                    serialNumbers: ['PUR-SN-1', 'PUR-SN-3'],
                }],
            },
            versions,
        });
        assert.equal(dupAttempt.status, 400);
        assert.match(dupAttempt.json.error, /already in stock/i);

        // Verify PUR-SN-1 and PUR-SN-2B are still intact in SQLite (revert was rolled back!)
        const invAfter = await getKey('inventory');
        assert.equal(invAfter!.version, versions.inventory);
        const serialsAfter = invAfter!.data.map((i: any) => i.serialNumber);
        assert.ok(serialsAfter.includes('PUR-SN-1'));
        assert.ok(serialsAfter.includes('PUR-SN-2B'));
    });

    it('unconfirmed deletePurchase runs read-only without mutating inventory or audit_log', async () => {
        const beforeInv = await getKey('inventory');
        const beforePur = await getKey('purchases');
        const beforeAudit = await (await apiReq('/api/audit?limit=50')).json() as { entries: any[] };

        const dryRun = await postCmd('/api/commands/purchases/delete', {
            purchaseId: p1Id,
            confirmed: false,
            versions,
        });
        assert.equal(dryRun.status, 200);
        assert.equal(dryRun.json.dryRun, true);
        assert.equal(dryRun.json.canDelete, true);

        const afterInv = await getKey('inventory');
        const afterPur = await getKey('purchases');
        const afterAudit = await (await apiReq('/api/audit?limit=50')).json() as { entries: any[] };
        assert.equal(afterInv!.version, beforeInv!.version);
        assert.equal(afterPur!.version, beforePur!.version);
        assert.equal(afterAudit.entries.length, beforeAudit.entries.length);
    });

    it('confirmed deletePurchase rolls back on 409 conflict and commits atomically with audit_log on fresh versions', async () => {
        // Stale purchases version -> 409 rollback
        const conflict = await postCmd('/api/commands/purchases/delete', {
            purchaseId: p1Id,
            confirmed: true,
            versions: { ...versions, purchases: 0 },
        });
        assert.equal(conflict.status, 409);
        assert.ok(conflict.json.conflicts.includes('purchases'));
        assert.equal(conflict.json.versions.inventory, versions.inventory);

        // Fresh versions -> atomic delete + audit log
        const del = await postCmd('/api/commands/purchases/delete', {
            purchaseId: p1Id,
            confirmed: true,
            versions,
        });
        assert.equal(del.status, 200);
        assert.equal(del.json.deletedId, p1Id);
        assert.ok(!del.json.collections.purchases.some((p: any) => p.id === p1Id));
        assert.ok(!del.json.collections.inventory.some((i: any) => i.serialNumber === 'PUR-SN-1'));
        assert.equal(del.json.auditEntry.action, 'DELETE');
        assert.equal(del.json.auditEntry.entityType, 'Purchase');
        assert.equal(del.json.auditEntry.entityId, p1Id);

        const auditRes = await (await apiReq('/api/audit?limit=10')).json() as { entries: any[] };
        assert.ok(auditRes.entries.some(e => e.action === 'DELETE' && e.entityType === 'Purchase' && e.entityId === p1Id));
        versions = { ...versions, ...del.json.versions };

        // Keep p2Id reference used
        assert.ok(p2Id);
    });
});

describe('commands: sales lifecycle (commit, rollback on validation & 409, delete audit)', () => {
    let saleItemId = '';
    let txId = '';
    let versions: Record<string, number> = {};

    before(async () => {
        const inv = await getKey('inventory');
        const logs = await getKey('inventoryLogs');
        const target = inv!.data.find((i: any) => i.serialNumber === 'PUR-SN-3');
        assert.ok(target, 'PUR-SN-3 should be in stock');
        saleItemId = target.id;
        versions = {
            inventory: inv!.version,
            inventoryLogs: logs!.version,
        };
    });

    it('addTransaction rolls back on insufficient stock (400)', async () => {
        const res = await postCmd('/api/commands/transactions/add', {
            transaction: {
                firmId: 'F1',
                type: 'Sale',
                date: '2026-08-10T10:00:00Z',
                customerName: 'Asha',
                customerPhone: '9999999999',
                items: [{
                    id: saleItemId,
                    name: 'Exide InvaMaster 150Ah',
                    quantity: 5, // only 1 in stock!
                    price: 14000,
                    discount: { type: 'fixed', value: 0 },
                }],
                subtotal: 70000,
                discount: { type: 'fixed', value: 0 },
                taxRegime: 'Regular',
                taxAmount: 10000,
                total: 70000,
                payments: [{ method: 'Cash', amount: 70000 }],
                status: 'Paid',
            },
            versions,
        });
        assert.equal(res.status, 400);
        assert.match(res.json.error, /insufficient stock/i);
        assert.equal(await getKey('transactions'), null);
    });

    it('addTransaction rolls back all collections on 409 conflict', async () => {
        const res = await postCmd('/api/commands/transactions/add', {
            transaction: {
                firmId: 'F1',
                type: 'Sale',
                date: '2026-08-10T10:00:00Z',
                customerName: 'Asha',
                customerPhone: '9999999999',
                items: [{
                    id: saleItemId,
                    name: 'Exide InvaMaster 150Ah',
                    quantity: 1,
                    price: 14000,
                    serialNumbers: 'PUR-SN-3',
                    guaranteePeriodMonths: 24,
                    warrantyPeriodMonths: 12,
                    discount: { type: 'fixed', value: 0 },
                }],
                subtotal: 14000,
                discount: { type: 'fixed', value: 0 },
                taxRegime: 'Regular',
                taxAmount: 3062.5,
                total: 14000,
                payments: [{ method: 'Cash', amount: 14000 }],
                status: 'Paid',
            },
            versions: {
                inventory: versions.inventory,
                inventoryLogs: 999, // stale!
            },
        });
        assert.equal(res.status, 409);
        assert.equal(await getKey('transactions'), null);
        assert.equal(await getKey('warrantyLogs'), null);
        const inv = await getKey('inventory');
        assert.equal(inv!.data.find((i: any) => i.id === saleItemId).stock, 1);
    });

    it('addTransaction commits transactions, inventory, inventoryLogs, warrantyLogs, and scrapInventory atomically', async () => {
        const { status, json } = await postCmd('/api/commands/transactions/add', {
            id: 'TRN-TEST-1',
            transaction: {
                firmId: 'F1',
                type: 'Sale',
                date: '2026-08-10T10:00:00Z',
                customerName: 'Asha',
                customerPhone: '9999999999',
                items: [
                    {
                        id: saleItemId,
                        name: 'Exide InvaMaster 150Ah',
                        quantity: 1,
                        price: 14000,
                        serialNumbers: 'PUR-SN-3',
                        guaranteePeriodMonths: 24,
                        warrantyPeriodMonths: 12,
                        discount: { type: 'fixed', value: 0 },
                    },
                    {
                        id: 'BUYBACK-1',
                        name: 'Old Battery',
                        quantity: 1,
                        price: -1200,
                        isBuyback: true,
                        buybackBrand: 'Luminous',
                        buybackCapacity: '150Ah',
                        discount: { type: 'fixed', value: 0 },
                    },
                ],
                subtotal: 12800,
                discount: { type: 'fixed', value: 0 },
                taxRegime: 'Regular',
                taxAmount: 2800,
                total: 12800,
                payments: [],
                status: 'Due',
                paymentDueDate: '2026-08-01', // overdue for reminder sync test
            },
            versions,
        });
        assert.equal(status, 200);
        txId = json.transaction.id;
        assert.equal(txId, 'TRN-TEST-1');
        assert.equal(json.collections.transactions.length, 1);
        assert.equal(json.collections.inventory.find((i: any) => i.id === saleItemId).stock, 0);
        assert.equal(json.collections.warrantyLogs.length, 1);
        assert.equal(json.collections.scrapInventory.length, 1);
        versions = { ...versions, ...json.versions };
    });

    it('deleteTransaction atomically reverses stock, clears warrantyLogs, removes transaction, and writes audit_log', async () => {
        const { status, json } = await postCmd('/api/commands/transactions/delete', {
            transactionId: txId,
            confirmed: true,
            versions,
        });
        assert.equal(status, 200);
        assert.equal(json.deletedId, txId);
        assert.equal(json.collections.transactions.length, 0);
        assert.equal(json.collections.warrantyLogs.length, 0);
        assert.equal(json.collections.inventory.find((i: any) => i.id === saleItemId).stock, 1);
        assert.equal(json.auditEntry.action, 'DELETE');
        assert.equal(json.auditEntry.entityType, 'Transaction');
        assert.equal(json.auditEntry.entityId, txId);

        const auditRes = await (await apiReq('/api/audit?limit=10')).json() as { entries: any[] };
        assert.ok(auditRes.entries.some(e => e.action === 'DELETE' && e.entityType === 'Transaction' && e.entityId === txId));
        versions = { ...versions, ...json.versions };
    });
});

describe('commands: reminder sync (commit + 409 rollback)', () => {
    it('syncDueReminders commits notificationSyncKey and appNotifications atomically and rolls back on 409', async () => {
        // First sync creates both notificationSyncKey and appNotifications (low_stock / upcoming payable)
        const first = await postCmd('/api/commands/notifications/sync-due-reminders', {
            versions: {},
            now: '2026-08-20T10:00:00Z',
        });
        assert.equal(first.status, 200);
        assert.equal(first.json.changed, true);
        assert.equal(typeof first.json.collections.notificationSyncKey, 'string');
        assert.ok(Array.isArray(first.json.collections.appNotifications));
        assert.ok(first.json.collections.appNotifications.length >= 1);
        const notifVersions = first.json.versions;

        // Re-running with same state is a no-op
        const noop = await postCmd('/api/commands/notifications/sync-due-reminders', {
            versions: notifVersions,
            now: '2026-08-20T10:00:00Z',
        });
        assert.equal(noop.status, 200);
        assert.equal(noop.json.changed, false);

        // Add an overdue sale so syncKey changes, then send stale appNotifications version -> 409 rolls back notificationSyncKey too!
        const txKey = await getKey('transactions');
        const invKey = await getKey('inventory');
        const logsKey = await getKey('inventoryLogs');
        const wtyKey = await getKey('warrantyLogs');
        const scrapKey = await getKey('scrapInventory');
        const addSale = await postCmd('/api/commands/transactions/add', {
            transaction: {
                firmId: 'F1',
                type: 'Sale',
                date: '2026-08-01T10:00:00Z',
                customerName: 'Vikram',
                customerPhone: '8888888888',
                items: [{
                    id: 'CUSTOM-1',
                    name: 'Service Charge',
                    quantity: 1,
                    price: 500,
                    isCustom: true,
                    discount: { type: 'fixed', value: 0 },
                }],
                subtotal: 500,
                discount: { type: 'fixed', value: 0 },
                taxRegime: 'Regular',
                taxAmount: 76.27,
                total: 500,
                payments: [],
                status: 'Due',
                paymentDueDate: '2026-08-05',
            },
            versions: {
                transactions: txKey?.version,
                inventory: invKey?.version,
                inventoryLogs: logsKey?.version,
                warrantyLogs: wtyKey?.version,
                scrapInventory: scrapKey?.version,
            },
        });
        assert.equal(addSale.status, 200);

        const conflict = await postCmd('/api/commands/notifications/sync-due-reminders', {
            versions: {
                notificationSyncKey: notifVersions.notificationSyncKey,
                appNotifications: 999, // stale!
            },
            now: '2026-08-20T10:00:00Z',
        });
        assert.equal(conflict.status, 409);
        assert.ok(conflict.json.conflicts.includes('appNotifications'));

        // Verify notificationSyncKey was rolled back!
        const syncKeyAfterConflict = await getKey('notificationSyncKey');
        assert.equal(syncKeyAfterConflict!.version, notifVersions.notificationSyncKey);

        // Retry with fresh versions from 409 response -> commits both atomically!
        const retry = await postCmd('/api/commands/notifications/sync-due-reminders', {
            versions: conflict.json.versions,
            now: '2026-08-20T10:00:00Z',
        });
        assert.equal(retry.status, 200);
        assert.equal(retry.json.changed, true);
        assert.equal(retry.json.versions.notificationSyncKey, notifVersions.notificationSyncKey + 1);
        assert.equal(retry.json.versions.appNotifications, notifVersions.appNotifications + 1);
        assert.ok(retry.json.collections.appNotifications.some((n: any) => n.type === 'overdue' && n.title.includes('Vikram')));
    });
});
