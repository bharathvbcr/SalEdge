/**
 * Period-close unit & live-server integration tests.
 *
 * Covers:
 * - Client lock matching (utils/periodLocks.ts) across daily, monthly, yearly, multi-firm, and firm-less expenses.
 * - /api/closes CRUD (create, update, list, reopen) and persistence across server restarts.
 * - Composite uniqueness (period_type, period_key, firm_scope) isolating Firm A and Firm B.
 * - HTTP 423 Locked enforcement on PUT /api/data/:key for transactions, expenses, purchases, paymentVouchers.
 * - RBAC: staff DELETE /api/closes/:id -> 403, direct PUT /api/data/dailyCloses -> 400.
 * - Atomic server audit logging for PERIOD_CLOSE, PERIOD_CLOSE_UPDATE, and PERIOD_REOPEN.
 * - Export (GET /api/data), admin bulk import (POST /api/data/import), and reset (POST /api/data/reset) with snapshots.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { findClientPeriodLock, extractDateParts } from '../utils/periodLocks.ts';
import type { DailyClose, MonthlyClose, YearlyClose } from '../types.ts';

const PORT = String(4600 + Math.floor(Math.random() * 100));
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-closes-'));
const DB_FILE = path.join(TMP_ROOT, 'bsms.sqlite');
const SERVER_LOG = path.join(TMP_ROOT, 'server.log');

let child: ChildProcess | null = null;
let serverLogFd: number | null = null;
let adminToken = '';
let staffToken = '';

const SAMPLE_SNAPSHOT = {
    revenue: 50000,
    expenses: 12000,
    grossProfit: 20000,
    netProfit: 8000,
    transactionCount: 15,
};

async function startServer(): Promise<void> {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run `npm run build:server` before tests');
    }
    serverLogFd = fs.openSync(SERVER_LOG, 'a');
    child = spawn(process.execPath, ['dist-server/index.mjs'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT,
            DATABASE_PATH: DB_FILE,
            BSMS_DATA_DIR: TMP_ROOT,
            BSMS_HTTPS: 'false',
            BSMS_DEV: 'true',
            SEMANTIC_LAYER_AUTO_START: 'false',
        },
        stdio: ['ignore', serverLogFd, serverLogFd],
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Server exited with code ${child.exitCode}`);
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* wait */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

async function stopServer(): Promise<void> {
    if (child && child.exitCode === null) {
        const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
        child.kill('SIGTERM');
        await Promise.race([exited, new Promise(r => setTimeout(r, 4000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
    }
    child = null;
    if (serverLogFd !== null) {
        try { fs.closeSync(serverLogFd); } catch { /* ignore */ }
        serverLogFd = null;
    }
}

function apiFetch(urlPath: string, token: string, options: RequestInit = {}): Promise<Response> {
    return fetch(`${BASE}${urlPath}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...(options.headers as Record<string, string> | undefined),
        },
    });
}

describe('utils/periodLocks unit tests', () => {
    it('extracts date keys from YYYY-MM-DD and ISO timestamps', () => {
        assert.deepEqual(extractDateParts('2026-03-15'), {
            dateKey: '2026-03-15',
            monthKey: '2026-03',
            yearKey: '2026',
            year: 2026,
            month: 3,
        });
        assert.equal(extractDateParts('2026-03-15T14:22:10.000Z')?.dateKey, '2026-03-15');
        assert.equal(extractDateParts('not-a-date'), null);
    });

    it('isolates firm-scoped closes while locking firm-less expenses across any firm', () => {
        const dailyCloses: DailyClose[] = [];
        const monthlyCloses: MonthlyClose[] = [{
            id: 'MC-1',
            year: 2026,
            month: 3,
            firmId: 'firm-a',
            snapshot: SAMPLE_SNAPSHOT,
            closedAt: '2026-03-31T18:00:00.000Z',
        }];
        const yearlyCloses: YearlyClose[] = [];

        assert.equal(findClientPeriodLock('2026-03-15', 'firm-a', { dailyCloses, monthlyCloses, yearlyCloses })?.id, 'MC-1');
        assert.equal(findClientPeriodLock('2026-03-15', 'firm-b', { dailyCloses, monthlyCloses, yearlyCloses }), null);
        // Expense has no firmId -> locked by Firm A's close
        assert.equal(findClientPeriodLock('2026-03-15', undefined, { dailyCloses, monthlyCloses, yearlyCloses })?.id, 'MC-1');
    });
});

describe('period closes REST API, locking, audit, restart, import/reset', () => {
    before(async () => {
        await startServer();
        const adminLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(adminLogin.status, 200);
        adminToken = ((await adminLogin.json()) as { token: string }).token;

        const staffLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        assert.equal(staffLogin.status, 200);
        staffToken = ((await staffLogin.json()) as { token: string }).token;
    });

    after(async () => {
        await stopServer();
        try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('rejects direct /api/data/dailyCloses writes with HTTP 400', async () => {
        const res = await apiFetch('/api/data/dailyCloses', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: [] }),
        });
        assert.equal(res.status, 400);
    });

    let firmAMonthCloseId = '';
    let firmBMonthCloseId = '';
    let dailyCloseId = '';
    let yearlyCloseId = '';

    it('creates, updates, and isolates daily, monthly, and yearly closes across firms', async () => {
        // Daily close for Firm A on 2026-02-10
        const dailyCreate = await apiFetch('/api/closes', staffToken, {
            method: 'POST',
            body: JSON.stringify({
                periodType: 'daily',
                date: '2026-02-10',
                firmId: 'firm-a',
                expectedCash: 5000,
                countedCash: 4950,
                notes: 'Initial count',
                snapshot: SAMPLE_SNAPSHOT,
            }),
        });
        assert.equal(dailyCreate.status, 201);
        const dailyBody = (await dailyCreate.json()) as { created: boolean; close: DailyClose; auditId: number };
        assert.equal(dailyBody.created, true);
        assert.equal(dailyBody.close.date, '2026-02-10');
        assert.equal(dailyBody.close.firmId, 'firm-a');
        assert.equal(dailyBody.close.variance, -50);
        assert.ok(dailyBody.auditId > 0);
        dailyCloseId = dailyBody.close.id;

        // Update same daily close -> 200 and preserves ID
        const dailyUpdate = await apiFetch('/api/closes', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                periodType: 'daily',
                date: '2026-02-10',
                firmId: 'firm-a',
                expectedCash: 5000,
                countedCash: 5000,
                notes: 'Recounted exact',
                snapshot: SAMPLE_SNAPSHOT,
            }),
        });
        assert.equal(dailyUpdate.status, 200);
        const dailyUpdated = (await dailyUpdate.json()) as { created: boolean; close: DailyClose };
        assert.equal(dailyUpdated.created, false);
        assert.equal(dailyUpdated.close.id, dailyCloseId);
        assert.equal(dailyUpdated.close.variance, 0);

        // Monthly close for Firm A and Firm B for 2026-03 must coexist independently
        const mA = await apiFetch('/api/closes', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                periodType: 'monthly',
                year: 2026,
                month: 3,
                firmId: 'firm-a',
                notes: 'Firm A March',
                snapshot: { ...SAMPLE_SNAPSHOT, revenue: 111000 },
            }),
        });
        assert.equal(mA.status, 201);
        firmAMonthCloseId = ((await mA.json()) as { close: MonthlyClose }).close.id;

        const mB = await apiFetch('/api/closes', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                periodType: 'monthly',
                year: 2026,
                month: 3,
                firmId: 'firm-b',
                notes: 'Firm B March',
                snapshot: { ...SAMPLE_SNAPSHOT, revenue: 222000 },
            }),
        });
        assert.equal(mB.status, 201);
        firmBMonthCloseId = ((await mB.json()) as { close: MonthlyClose }).close.id;
        assert.notEqual(firmAMonthCloseId, firmBMonthCloseId);

        // Yearly close for 2025 (all firms)
        const yRes = await apiFetch('/api/closes', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                periodType: 'yearly',
                year: 2025,
                snapshot: SAMPLE_SNAPSHOT,
                monthlyBreakdown: [{ month: 1, label: 'Jan', revenue: 50000, expenses: 12000, profit: 8000, transactionCount: 15 }],
            }),
        });
        assert.equal(yRes.status, 201);
        yearlyCloseId = ((await yRes.json()) as { close: YearlyClose }).close.id;

        // List closes and verify both firms' March closes exist without overwriting each other
        const listRes = await apiFetch('/api/closes', adminToken);
        assert.equal(listRes.status, 200);
        const listed = (await listRes.json()) as {
            dailyCloses: DailyClose[];
            monthlyCloses: MonthlyClose[];
            yearlyCloses: YearlyClose[];
        };
        assert.equal(listed.dailyCloses.length, 1);
        assert.equal(listed.monthlyCloses.length, 2);
        assert.equal(listed.yearlyCloses.length, 1);
        assert.equal(listed.monthlyCloses.find(c => c.firmId === 'firm-a')?.snapshot.revenue, 111000);
        assert.equal(listed.monthlyCloses.find(c => c.firmId === 'firm-b')?.snapshot.revenue, 222000);
    });

    it('persists period closes across server restarts', async () => {
        await stopServer();
        await startServer();

        const listRes = await apiFetch('/api/closes', adminToken);
        assert.equal(listRes.status, 200);
        const listed = (await listRes.json()) as {
            dailyCloses: DailyClose[];
            monthlyCloses: MonthlyClose[];
            yearlyCloses: YearlyClose[];
        };
        assert.equal(listed.dailyCloses.length, 1);
        assert.equal(listed.monthlyCloses.length, 2);
        assert.equal(listed.yearlyCloses.length, 1);
    });

    it('enforces HTTP 423 Locked on PUT /api/data/:key for closed periods across collections', async () => {
        // Seed an open-period transaction (2026-04-05) -> succeeds
        const openTxn = { id: 'T-OPEN', firmId: 'firm-a', date: '2026-04-05T10:00:00.000Z', total: 1000 };
        const createOpen = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: [openTxn] }),
        });
        assert.equal(createOpen.status, 200);
        const v1 = ((await createOpen.json()) as { version: number }).version;

        // Backdated transaction in Firm A's closed March 2026 -> 423 Locked
        const closedTxn = { id: 'T-LOCKED', firmId: 'firm-a', date: '2026-03-12T10:00:00.000Z', total: 2000 };
        const blockedCreate = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({ value: [openTxn, closedTxn], version: v1 }),
        });
        assert.equal(blockedCreate.status, 423);
        const blockedBody = (await blockedCreate.json()) as { locked: boolean; lock: { periodType: string; periodKey: string } };
        assert.equal(blockedBody.locked, true);
        assert.equal(blockedBody.lock.periodType, 'monthly');
        assert.equal(blockedBody.lock.periodKey, '2026-03');

        // Backdated transaction in Firm A's closed daily period (2026-02-10) -> 423 Locked
        const dailyBlocked = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [openTxn, { id: 'T-DAY', firmId: 'firm-a', date: '2026-02-10', total: 500 }],
                version: v1,
            }),
        });
        assert.equal(dailyBlocked.status, 423);

        // Transaction for Firm B on 2026-02-10 (only Firm A closed that day) -> 200 OK
        const firmBAllowed = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [openTxn, { id: 'T-FIRMB', firmId: 'firm-b', date: '2026-02-10', total: 500 }],
                version: v1,
            }),
        });
        assert.equal(firmBAllowed.status, 200);
        const v2 = ((await firmBAllowed.json()) as { version: number }).version;

        // Backdated transaction in closed year 2025 (all firms) -> 423 Locked
        const yearlyBlocked = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [openTxn, { id: 'T-YR', firmId: 'firm-c', date: '2025-07-01', total: 900 }],
                version: v2,
            }),
        });
        assert.equal(yearlyBlocked.status, 423);

        // Expense (no firmId) on 2026-02-10 (closed by Firm A) -> 423 Locked
        const expenseBlocked = await apiFetch('/api/data/expenses', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [{ id: 'E-1', date: '2026-02-10', category: 'Rent', description: 'Test', amount: 100 }],
            }),
        });
        assert.equal(expenseBlocked.status, 423);

        // Purchase & PaymentVoucher in closed March 2026 for Firm A -> 423 Locked
        const purchaseBlocked = await apiFetch('/api/data/purchases', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [{ id: 'P-1', firmId: 'firm-a', date: '2026-03-20', totalAmount: 5000 }],
            }),
        });
        assert.equal(purchaseBlocked.status, 423);

        const voucherBlocked = await apiFetch('/api/data/paymentVouchers', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [{ id: 'V-1', firmId: 'firm-a', date: '2026-03-20', amount: 1500 }],
            }),
        });
        assert.equal(voucherBlocked.status, 423);
    });

    it('lets staff close a day but not close a month, close a year or rewrite an existing close', async () => {
        const post = (body: Record<string, unknown>) => apiFetch('/api/closes', staffToken, {
            method: 'POST',
            body: JSON.stringify({ snapshot: SAMPLE_SNAPSHOT, ...body }),
        });
        const month = await post({ periodType: 'monthly', year: 2026, month: 9 });
        const year = await post({ periodType: 'yearly', year: 2024 });
        const rewrite = await post({ periodType: 'daily', date: '2026-02-10', firmId: 'firm-a', expectedCash: 1, countedCash: 1 });
        assert.deepEqual([month.status, year.status, rewrite.status], [403, 403, 403]);
    });

    it('enforces the same lock on checkout, commands and entity patches', async () => {
        const bill = (id: string, date: string, extra: Record<string, unknown> = {}) => ({
            transactionId: id,
            transaction: {
                firmId: 'firm-a', type: 'Sale', date, customerName: 'Walk-in', customerPhone: '9999999999',
                items: [{ id: 'CUSTOM', name: 'Fitting', quantity: 1, price: 200, isCustom: true, discount: { type: 'fixed', value: 0 } }],
                subtotal: 200, discount: { type: 'fixed', value: 0 }, taxRegime: 'Regular', taxAmount: 0, total: 200,
                payments: [{ method: 'Cash', amount: 200 }], status: 'Paid',
                ...extra,
            },
        });
        const post = (url: string, body: unknown, token = adminToken) =>
            apiFetch(url, token, { method: 'POST', body: JSON.stringify(body) });
        const storedTransactions = async () =>
            ((await (await apiFetch('/api/data/transactions', adminToken)).json()) as { data: { id: string }[] }).data;
        const before = (await storedTransactions()).length;

        for (const token of [staffToken, adminToken]) {
            const res = await post('/api/checkout', bill('TRN-LOCKED', '2026-03-12T10:00:00.000Z'), token);
            assert.equal(res.status, 423);
            assert.equal(((await res.json()) as { code: string }).code, 'period_locked');
        }
        assert.equal((await storedTransactions()).length, before);

        // An open bill cannot be moved into the closed month either.
        assert.equal((await post('/api/checkout', bill('TRN-MOVE', '2026-02-12T10:00:00.000Z'))).status, 201);
        const moved = await post('/api/checkout', {
            existingTransactionId: 'TRN-MOVE',
            transaction: bill('TRN-MOVE', '2026-03-12T10:00:00.000Z').transaction,
        });
        assert.equal(moved.status, 423);

        const purchase = await post('/api/commands/purchases/add', {
            purchase: {
                firmId: 'firm-a', supplierId: 'S1', supplierInvoiceNumber: 'PB-L', date: '2026-03-20', entryDate: '2026-03-20',
                items: [], subtotal: 0, totalTax: 0, totalAmount: 0, status: 'Ordered', paymentStatus: 'Due', paidAmount: 0,
            },
        });
        assert.equal(purchase.status, 423);

        // Closing the day an existing bill is dated freezes that bill everywhere.
        const close = await post('/api/closes', {
            periodType: 'daily', date: '2026-02-12', firmId: 'firm-a', expectedCash: 0, countedCash: 0, snapshot: SAMPLE_SNAPSHOT,
        });
        assert.equal(close.status, 201);
        assert.equal((await post('/api/commands/transactions/delete', { transactionId: 'TRN-MOVE' })).status, 423);
        const patch = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PATCH',
            body: JSON.stringify({ operations: [{ op: 'upsert', id: 'TRN-MOVE', merge: true, precondition: { exists: true }, value: { eInvoiceStatus: 'Pending' } }] }),
        });
        assert.equal(patch.status, 423);
        assert.ok((await storedTransactions()).some(t => t.id === 'TRN-MOVE'));

        const { id } = ((await close.json()) as { close: { id: string } }).close;
        assert.equal((await apiFetch(`/api/closes/${id}`, adminToken, { method: 'DELETE' })).status, 200);
    });

    it('blocks staff reopen with 403, allows admin reopen with audit entry, and unlocks only that firm', async () => {
        const staffDelete = await apiFetch(`/api/closes/${firmAMonthCloseId}`, staffToken, {
            method: 'DELETE',
            body: JSON.stringify({ reason: 'Unauthorized attempt' }),
        });
        assert.equal(staffDelete.status, 403);

        const adminDelete = await apiFetch(`/api/closes/${firmAMonthCloseId}`, adminToken, {
            method: 'DELETE',
            body: JSON.stringify({ reason: 'Tax adjustment' }),
        });
        assert.equal(adminDelete.status, 200);

        // Fetch current transactions version
        const cur = await apiFetch('/api/data/transactions', adminToken);
        const curBody = (await cur.json()) as { data: unknown[]; version: number };

        // Firm A March 2026 is now unlocked -> 200 OK
        const firmAUnlocked = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [...curBody.data, { id: 'T-ADJ', firmId: 'firm-a', date: '2026-03-18', total: 750 }],
                version: curBody.version,
            }),
        });
        assert.equal(firmAUnlocked.status, 200);
        const nextVersion = ((await firmAUnlocked.json()) as { version: number }).version;

        // Firm B March 2026 is STILL locked -> 423 Locked
        const firmBStillLocked = await apiFetch('/api/data/transactions', adminToken, {
            method: 'PUT',
            body: JSON.stringify({
                value: [...curBody.data, { id: 'T-ADJ', firmId: 'firm-a', date: '2026-03-18', total: 750 }, { id: 'T-B-LOCK', firmId: 'firm-b', date: '2026-03-18', total: 100 }],
                version: nextVersion,
            }),
        });
        assert.equal(firmBStillLocked.status, 423);

        // Verify atomic audit entries exist for create, update, and reopen
        const auditRes = await apiFetch('/api/audit?limit=50', adminToken);
        assert.equal(auditRes.status, 200);
        const { entries } = (await auditRes.json()) as { entries: Array<{ action: string; entityType: string; entityId: string; details: string }> };
        assert.ok(entries.some(e => e.action === 'PERIOD_CLOSE' && e.entityType === 'PeriodClose' && e.entityId === dailyCloseId));
        assert.ok(entries.some(e => e.action === 'PERIOD_CLOSE_UPDATE' && e.entityType === 'PeriodClose' && e.entityId === dailyCloseId));
        assert.ok(entries.some(e => e.action === 'PERIOD_REOPEN' && e.entityType === 'PeriodClose' && e.entityId === firmAMonthCloseId && e.details.includes('Tax adjustment')));
    });

    it('includes closes in GET /api/data export, restores them on bulk import, and clears them on reset with snapshot', async () => {
        const exportRes = await apiFetch('/api/data', adminToken);
        assert.equal(exportRes.status, 200);
        const exported = (await exportRes.json()) as {
            dailyCloses: DailyClose[];
            monthlyCloses: MonthlyClose[];
            yearlyCloses: YearlyClose[];
        };
        assert.equal(exported.dailyCloses.length, 1);
        assert.equal(exported.monthlyCloses.length, 1); // Firm B only (Firm A was reopened)
        assert.equal(exported.monthlyCloses[0].id, firmBMonthCloseId);
        assert.equal(exported.yearlyCloses.length, 1);
        assert.equal(exported.yearlyCloses[0].id, yearlyCloseId);

        // Reset clears both app_data and period_closes, saving snapshot with prior closes
        const resetRes = await apiFetch('/api/data/reset', adminToken, {
            method: 'POST',
            body: JSON.stringify({ confirmText: 'RESET' }),
        });
        assert.equal(resetRes.status, 200);
        const { snapshotKey } = (await resetRes.json()) as { snapshotKey: string };

        const afterReset = await apiFetch('/api/closes', adminToken);
        const afterResetBody = (await afterReset.json()) as { closes: unknown[] };
        assert.equal(afterResetBody.closes.length, 0);

        // Verify pre-reset snapshot captured period closes
        const db = new Database(DB_FILE, { readonly: true });
        const snapRow = db.prepare('SELECT value FROM app_data WHERE key = ?').get(snapshotKey) as { value: string };
        db.close();
        const snapParsed = JSON.parse(snapRow.value) as { data: { dailyCloses: unknown[]; monthlyCloses: unknown[]; yearlyCloses: unknown[] } };
        assert.equal(snapParsed.data.dailyCloses.length, 1);
        assert.equal(snapParsed.data.monthlyCloses.length, 1);
        assert.equal(snapParsed.data.yearlyCloses.length, 1);

        // Bulk import restores period closes cleanly
        const importRes = await apiFetch('/api/data/import', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                dailyCloses: exported.dailyCloses,
                monthlyCloses: exported.monthlyCloses,
                yearlyCloses: exported.yearlyCloses,
            }),
        });
        assert.equal(importRes.status, 200);
        const afterImport = await apiFetch('/api/closes', adminToken);
        const afterImportBody = (await afterImport.json()) as {
            dailyCloses: DailyClose[];
            monthlyCloses: MonthlyClose[];
            yearlyCloses: YearlyClose[];
        };
        assert.equal(afterImportBody.dailyCloses.length, 1);
        assert.equal(afterImportBody.monthlyCloses.length, 1);
        assert.equal(afterImportBody.yearlyCloses.length, 1);
    });
});
