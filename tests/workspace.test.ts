/**
 * Integration tests for server-managed workspace provisioning, isolated demo
 * sandbox, cross-mode concurrency/import guards, workspace-scoped reset, and
 * automatic migration of legacy single-tenant SQLite databases.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { createDb } from '../server/db.ts';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

interface RunningServer {
    port: number;
    base: string;
    tmpRoot: string;
    dbPath: string;
    child: ChildProcess;
    logFd: number;
}

async function bootServer(dbSetup?: (dbPath: string) => void): Promise<RunningServer> {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run `bun run build:server` first');
    }
    const port = 4100 + Math.floor(Math.random() * 400);
    const base = `http://127.0.0.1:${port}`;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-ws-'));
    const dbPath = path.join(tmpRoot, 'bsms.sqlite');
    if (dbSetup) dbSetup(dbPath);

    const logFd = fs.openSync(path.join(tmpRoot, 'server.log'), 'a');
    let spawnError: Error | null = null;
    const child = spawn(process.execPath, ['dist-server/index.mjs'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: String(port),
            DATABASE_PATH: dbPath,
            BSMS_DATA_DIR: tmpRoot,
            BSMS_HTTPS: 'false',
            BSMS_DEV: 'true',
            SEMANTIC_LAYER_AUTO_START: 'false',
        },
        stdio: ['ignore', logFd, logFd],
    });
    child.on('error', err => { spawnError = err; });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null) {
            throw new Error(`Server exited with code ${child.exitCode}`);
        }
        try {
            const res = await fetch(`${base}/api/health`);
            if (res.ok) return { port, base, tmpRoot, dbPath, child, logFd };
        } catch { /* wait */ }
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Server did not become healthy on port ${port}`);
}

async function stopServer(srv: RunningServer | null): Promise<void> {
    if (!srv) return;
    await new Promise<void>(resolve => {
        if (srv.child.exitCode !== null) { resolve(); return; }
        srv.child.once('exit', () => resolve());
        srv.child.kill('SIGTERM');
        setTimeout(() => { try { srv.child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 4000);
    });
    try { fs.closeSync(srv.logFd); } catch { /* ignore */ }
    try { fs.rmSync(srv.tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Logs in and rotates the seeded password, which every business endpoint requires. */
async function loginAdmin(base: string): Promise<string> {
    const post = async (route: string, body: unknown, token?: string) => {
        const res = await fetch(`${base}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        return ((await res.json()) as { token: string }).token;
    };
    const token = await post('/api/auth/login', { username: 'admin', password: 'admin123' });
    return post('/api/auth/change-password', { currentPassword: 'admin123', newPassword: 'admin123-Rotated!1' }, token);
}

describe('workspace provisioning & isolated demo sandbox', () => {
    let srv: RunningServer | null = null;
    let token = '';

    const apiReq = (urlPath: string, options: RequestInit = {}) =>
        fetch(`${srv!.base}${urlPath}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                ...(options.headers as Record<string, string> | undefined),
            },
        });

    before(async () => {
        srv = await bootServer();
        token = await loginAdmin(srv.base);
    });

    after(async () => {
        await stopServer(srv);
    });

    it('reports provisioned: false on a fresh server boot', async () => {
        const res = await apiReq('/api/workspace/status');
        assert.equal(res.status, 200);
        const status = (await res.json()) as { provisioned: boolean; activeMode: string };
        assert.equal(status.provisioned, false);
        assert.equal(status.activeMode, 'live');
    });

    it('validates provisioning payload and creates clean live books with zero demo records', async () => {
        const badRes = await apiReq('/api/workspace/provision', {
            method: 'POST',
            body: JSON.stringify({ legalName: '', stateCode: '27' }),
        });
        assert.equal(badRes.status, 400);

        const badGstin = await apiReq('/api/workspace/provision', {
            method: 'POST',
            body: JSON.stringify({ legalName: 'Test Co', stateCode: '27', gstin: 'INVALID_GSTIN' }),
        });
        assert.equal(badGstin.status, 400);

        const res = await apiReq('/api/workspace/provision', {
            method: 'POST',
            body: JSON.stringify({
                legalName: 'Apex Battery Works',
                gstin: '27AABCU9603R1ZM',
                stateCode: '27',
                address: '10 MG Road, Pune',
                phone: '+91 98000 11111',
                email: 'billing@apexbattery.in',
                taxRegime: 'Regular',
                gstRate: 18,
                financialYearStart: '2026-04-01',
                invoicePrefix: 'APX',
                upiId: 'apex@upi',
                bankName: 'SBI',
                bankAccountNumber: '1234567890',
                bankIfsc: 'SBIN0001234',
                bankBranch: 'Pune Main',
            }),
        });
        assert.equal(res.status, 201);
        const body = (await res.json()) as { ok: boolean; status: { provisioned: boolean; activeMode: string } };
        assert.equal(body.ok, true);
        assert.equal(body.status.provisioned, true);
        assert.equal(body.status.activeMode, 'live');

        const dataRes = await apiReq('/api/data');
        assert.equal(dataRes.status, 200);
        const data = (await dataRes.json()) as Record<string, unknown>;
        assert.equal(data.__workspace, 'live');
        assert.deepEqual(data.inventory, []);
        assert.deepEqual(data.transactions, []);
        assert.deepEqual(data.productTypes, []);
        const firms = (data.config as { firms: Array<{ shopDetails: { name: string; invoicePrefix: string }; financials: { bankName: string } }> }).firms;
        assert.equal(firms.length, 1);
        assert.equal(firms[0].shopDetails.name, 'Apex Battery Works');
        assert.equal(firms[0].shopDetails.invoicePrefix, 'APX');
        assert.equal(firms[0].financials.bankName, 'SBI');
    });

    it('isolates Demo Sandbox edits from Live Books and prevents cross-mode overwrites', async () => {
        // Add one real record to Live Books
        const liveInvRes = await apiReq('/api/data/inventory');
        const liveInv = (await liveInvRes.json()) as { data: unknown[]; version: number };
        const putLive = await apiReq('/api/data/inventory', {
            method: 'PUT',
            headers: { 'X-Workspace-Id': 'live' },
            body: JSON.stringify({
                value: [{ id: 'LIVE-1', serialNumber: 'LIVE-SN-001', stock: 1 }],
                version: liveInv.version,
                workspace: 'live',
            }),
        });
        assert.equal(putLive.status, 200);

        // Switch to Demo Sandbox
        const toDemo = await apiReq('/api/workspace/mode', {
            method: 'POST',
            body: JSON.stringify({ mode: 'demo' }),
        });
        assert.equal(toDemo.status, 200);

        const demoDataRes = await apiReq('/api/data');
        const demoData = (await demoDataRes.json()) as Record<string, unknown>;
        assert.equal(demoData.__workspace, 'demo');
        assert.ok(Array.isArray(demoData.inventory) && demoData.inventory.length > 0, 'demo sandbox should have seeded inventory');
        assert.ok(Array.isArray(demoData.transactions) && demoData.transactions.length > 0, 'demo sandbox should have seeded transactions');

        // Stale write claiming workspace: 'live' while server is in 'demo' must be rejected with 409
        const crossModeWrite = await apiReq('/api/data/inventory', {
            method: 'PUT',
            headers: { 'X-Workspace-Id': 'live' },
            body: JSON.stringify({ value: [{ id: 'BAD' }], version: 1, workspace: 'live' }),
        });
        assert.equal(crossModeWrite.status, 409);

        // Mutate demo inventory
        const demoInvGet = await apiReq('/api/data/inventory');
        const demoInv = (await demoInvGet.json()) as { data: unknown[]; version: number };
        const putDemo = await apiReq('/api/data/inventory', {
            method: 'PUT',
            headers: { 'X-Workspace-Id': 'demo' },
            body: JSON.stringify({
                value: [...demoInv.data, { id: 'DEMO-EXTRA', serialNumber: 'DEMO-ONLY-999', stock: 1 }],
                version: demoInv.version,
                workspace: 'demo',
            }),
        });
        assert.equal(putDemo.status, 200);

        // Switch back to Live Books and verify zero cross-contamination
        const toLive = await apiReq('/api/workspace/mode', {
            method: 'POST',
            body: JSON.stringify({ mode: 'live' }),
        });
        assert.equal(toLive.status, 200);

        const liveDataAfter = (await (await apiReq('/api/data')).json()) as Record<string, unknown>;
        assert.equal(liveDataAfter.__workspace, 'live');
        assert.deepEqual(liveDataAfter.inventory, [{ id: 'LIVE-1', serialNumber: 'LIVE-SN-001', stock: 1 }]);

        // Reject importing a Demo Sandbox snapshot into Live Books
        const badImport = await apiReq('/api/data/import', {
            method: 'POST',
            body: JSON.stringify(demoData),
        });
        assert.equal(badImport.status, 400);
    });

    it('resets only the active workspace and clears provisioned state when resetting live', async () => {
        // Reset Demo Sandbox first — Live Books must remain untouched
        await apiReq('/api/workspace/mode', {
            method: 'POST',
            body: JSON.stringify({ mode: 'demo' }),
        });
        const resetDemo = await apiReq('/api/data/reset', {
            method: 'POST',
            body: JSON.stringify({ confirmText: 'RESET' }),
        });
        assert.equal(resetDemo.status, 200);
        const resetDemoBody = (await resetDemo.json()) as { status: { provisioned: boolean } };
        assert.equal(resetDemoBody.status.provisioned, true, 'resetting demo must not unprovision live books');

        // Return to Live Books — still intact
        await apiReq('/api/workspace/mode', {
            method: 'POST',
            body: JSON.stringify({ mode: 'live' }),
        });
        const liveCheck = (await (await apiReq('/api/data/inventory')).json()) as { data: unknown[] };
        assert.equal(liveCheck.data.length, 1);

        // Now reset Live Books — clears live keys and sets provisioned: false
        const resetLive = await apiReq('/api/data/reset', {
            method: 'POST',
            body: JSON.stringify({ confirmText: 'RESET' }),
        });
        assert.equal(resetLive.status, 200);
        const resetLiveBody = (await resetLive.json()) as { status: { provisioned: boolean } };
        assert.equal(resetLiveBody.status.provisioned, false);
    });
});

describe('legacy single-tenant SQLite database auto-migration', () => {
    let srv: RunningServer | null = null;
    let token = '';

    before(async () => {
        srv = await bootServer(dbPath => {
            const db = new Database(dbPath);
            db.exec(`
                CREATE TABLE app_data (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE audit_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts TEXT NOT NULL,
                    user_id INTEGER,
                    username TEXT NOT NULL,
                    role TEXT NOT NULL,
                    action TEXT NOT NULL,
                    entity_type TEXT,
                    entity_id TEXT,
                    details TEXT,
                    snapshot TEXT
                );
            `);
            const now = new Date().toISOString();
            db.prepare(`INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, ?, ?)`).run(
                'config',
                JSON.stringify({ firms: [{ id: 'FIRM001', shopDetails: { name: 'Legacy Battery Shop', gstin: '29AABCU9603R1ZM' }, financials: { taxRegime: 'Regular', gstRate: 18, currencySymbol: '₹' } }], preferences: { defaultFirmId: 'FIRM001' } }),
                7,
                now,
            );
            db.prepare(`INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, ?, ?)`).run(
                'transactions',
                JSON.stringify([{ id: 'LEGACY-TRN-1', total: 15000 }]),
                4,
                now,
            );
            db.prepare(`INSERT INTO audit_log (ts, username, role, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
                now,
                'admin',
                'admin',
                'DELETE',
                'Transaction',
                'OLD-1',
                'Historical audit entry',
            );
            db.close();
        });
        token = await loginAdmin(srv.base);
    });

    after(async () => {
        await stopServer(srv);
    });

    it('migrates legacy unprefixed collections into live:* preserving versions and audit logs', async () => {
        const statusRes = await fetch(`${srv!.base}/api/workspace/status`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(statusRes.status, 200);
        const status = (await statusRes.json()) as { provisioned: boolean; activeMode: string };
        assert.equal(status.provisioned, true);
        assert.equal(status.activeMode, 'live');

        const dataRes = await fetch(`${srv!.base}/api/data`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const data = (await dataRes.json()) as Record<string, unknown>;
        assert.equal(data.__workspace, 'live');
        assert.deepEqual(data.transactions, [{ id: 'LEGACY-TRN-1', total: 15000 }]);
        assert.equal((data.__versions as Record<string, number>).config, 7);
        assert.equal((data.__versions as Record<string, number>).transactions, 4);

        const auditRes = await fetch(`${srv!.base}/api/audit?limit=10`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const audit = (await auditRes.json()) as { entries: Array<{ details: string }> };
        assert.ok(audit.entries.some(e => e.details === 'Historical audit entry'));
    });
});

describe('workspace safety', () => {
    let app: TestAppHandle;
    let admin = '';
    let staff = '';
    const config = { firms: [{ id: 'FIRM001', shopDetails: { name: 'Live Shop' } }], preferences: {} };

    before(async () => {
        app = await startTestApp();
        admin = (await app.login('admin', 'admin123')).token;
        staff = (await app.login('staff', 'staff123')).token;
        const provisioned = await app.request('/api/workspace/provision', {
            method: 'POST', token: admin, body: { legalName: 'Live Shop', stateCode: '27' },
        });
        assert.equal(provisioned.status, 201);
        app.db.setData('live:transactions', [{ id: 'LIVE-TRN' }]);
    });

    after(async () => { await app.close(); });

    const setMode = (mode: 'live' | 'demo', token = admin) =>
        app.request('/api/workspace/mode', { method: 'POST', token, body: { mode } });

    it('refuses to provision again over existing live books', async () => {
        const res = await app.request('/api/workspace/provision', {
            method: 'POST', token: admin, body: { legalName: 'Second', stateCode: '27' },
        });
        assert.equal(res.status, 409);
        assert.deepEqual(app.db.getData('live:transactions')?.value, [{ id: 'LIVE-TRN' }]);
    });

    it('lets only an admin move everyone into the sandbox, and anyone return to live', async () => {
        assert.equal((await setMode('demo', staff)).status, 403);
        assert.equal(app.db.getActiveWorkspace(), 'live');
        assert.equal((await setMode('demo')).status, 200);
        assert.equal((await setMode('live', staff)).status, 200);
    });

    it('does not let a stale sandbox tab reset, import into or restore the live books', async () => {
        await setMode('live');
        const headers = { 'X-Workspace-Id': 'demo' };
        for (const [route, body] of [
            ['/api/data/reset', { confirmText: 'RESET' }],
            ['/api/data/import', { transactions: [], expectedVersions: { transactions: 1 } }],
            ['/api/data/snapshots/_snapshot_x/restore', {}],
        ] as const) {
            const res = await app.request(route, { method: 'POST', token: admin, headers, body });
            assert.equal(res.status, 409, route);
            assert.equal(res.json.code, 'workspace_mismatch');
        }
        assert.deepEqual(app.db.getData('live:transactions')?.value, [{ id: 'LIVE-TRN' }]);
    });

    it('never files e-invoices from the sandbox', async () => {
        await setMode('demo');
        const res = await app.request('/api/einvoice/generate', {
            method: 'POST', token: admin, body: { transaction: { id: 'TRN001' } },
        });
        assert.equal(res.status, 403);
        await setMode('live');
    });

    it('keeps snapshots of the two workspaces apart', async () => {
        const liveSnapshot = app.db.createDataSnapshot('live state');
        await setMode('demo');
        for (let i = 0; i < 7; i++) app.db.createDataSnapshot(`demo ${i}`);
        assert.ok(app.db.listDataSnapshots().every(s => s.key.startsWith('_snapshot_demo_')));
        assert.equal(app.db.restoreDataSnapshot(liveSnapshot, new Set(['transactions']), 'admin').ok, false);
        await setMode('live');
        assert.ok(app.db.listDataSnapshots().some(s => s.key === liveSnapshot), 'demo snapshots must not evict live ones');
    });

    it('restoring the pre-reset snapshot brings the books back without the setup wizard', async () => {
        const reset = await app.request('/api/data/reset', { method: 'POST', token: admin, body: { confirmText: 'RESET' } });
        assert.equal(reset.json.status.provisioned, false);
        const restored = await app.request(`/api/data/snapshots/${reset.json.snapshotKey}/restore`, { method: 'POST', token: admin });
        assert.equal(restored.status, 200);
        assert.equal(app.db.getWorkspaceMeta().provisioned, true);
        assert.deepEqual(app.db.getData('live:transactions')?.value, [{ id: 'LIVE-TRN' }]);
    });

    it('scrubs credentials from namespaced configs and their backups', async () => {
        const leaky = { ...config, preferences: { aiSettings: { provider: 'gemini', geminiApiKey: 'leak-ns-key' } } };
        app.db.setData('live:config', leaky);
        app.db.setData('demo:config', leaky);
        assert.equal(app.db.readLegacySecretsRow()?.geminiApiKey, 'leak-ns-key');
        const backup = fs.readFileSync(await app.db.backupDatabase('manual'), 'latin1');
        assert.ok(!backup.includes('leak-ns-key'));
        assert.ok(backup.includes('live:config'));
        app.db.deleteLegacySecretsRow();
        assert.equal(app.db.readLegacySecretsRow(), null);
    });
});

describe('upgrade of books saved before workspaces', () => {
    function openWith(rows: Record<string, unknown>) {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-upgrade-'));
        const db = createDb({ dataDir });
        db.init();
        db.close();
        const raw = new Database(db.dbPath);
        raw.exec('DELETE FROM app_data');
        for (const [key, value] of Object.entries(rows)) {
            raw.prepare('INSERT INTO app_data VALUES (?, ?, 3, ?)').run(key, JSON.stringify(value), '2025-01-01');
        }
        raw.close();
        db.init();
        return { db, done: () => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
    }

    it('stores the default firms and products the old client only showed', () => {
        const { db, done } = openWith({ transactions: [{ id: 'T1', firmId: 'FIRM002' }] });
        assert.equal(db.getWorkspaceMeta().provisioned, true);
        assert.deepEqual(db.getData('transactions'), { value: [{ id: 'T1', firmId: 'FIRM002' }], version: 3 });
        const firms = db.getData<{ firms: { id: string }[] }>('config')!.value.firms;
        assert.deepEqual(firms.map(f => f.id), ['FIRM001', 'FIRM002']);
        assert.ok(db.getData<unknown[]>('productTypes')!.value.length > 0);
        done();
    });

    it('still offers setup when nothing but notifications was ever saved', () => {
        const { db, done } = openWith({ appNotifications: [] });
        assert.equal(db.getWorkspaceMeta().provisioned, false);
        assert.equal(db.getData('config'), null);
        done();
    });

    it('keeps collections written by an older build after a downgrade as a snapshot', () => {
        const { db, done } = openWith({
            _workspace_meta: { provisioned: true, activeMode: 'live' },
            'live:expenses': ['current'],
            expenses: ['older build'],
        });
        assert.deepEqual(db.getData('expenses')?.value, ['current']);
        const [snapshot] = db.listDataSnapshots();
        assert.deepEqual(snapshot.collections, ['expenses']);
        done();
    });
});
