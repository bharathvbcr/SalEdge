/**
 * Comprehensive tests for the hash-chained, tamper-evident audit log:
 *  - Unit/DB-level: SHA-256 chain linking, genesis hash, pre-migration legacy rows,
 *    offline tampering (row edit, row deletion, trigger drop), backup archive + SHA-256 manifest.
 *  - Live-server integration: all 12 sensitive server handlers logging source='server' chained rows
 *    without leaking secrets/passwords, POST /api/audit allowlist + string validation + per-user 429,
 *    GET /api/audit pagination/filters, GET /api/audit/verify, GET /api/audit/export (CSV & JSONL)
 *    with AUDIT_EXPORTED logging, and admin-only RBAC enforcement.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import Database from 'better-sqlite3';

// ---------------------------------------------------------------------------
// 1. Isolated DB-layer tests (legacy migration, hash chain, tamper detection, backup archive)
// ---------------------------------------------------------------------------

const DB_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-auditchain-db-'));
const DB_TMP_PATH = path.join(DB_TMP_DIR, 'bsms.sqlite');

// Pre-seed a legacy database with pre-migration audit_log rows (no source/prev_hash/entry_hash)
{
    const legacy = new Database(DB_TMP_PATH);
    legacy.exec(`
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
        INSERT INTO audit_log (ts, user_id, username, role, action, entity_type, entity_id, details)
        VALUES ('2025-01-01T00:00:00.000Z', 1, 'admin', 'admin', 'DATA_IMPORT', 'AppData', 'inventory', 'legacy row 1');
        INSERT INTO audit_log (ts, user_id, username, role, action, entity_type, entity_id, details)
        VALUES ('2025-01-02T00:00:00.000Z', 1, 'admin', 'admin', 'DATA_RESET', 'AppData', NULL, 'legacy row 2');
    `);
    legacy.close();
}

process.env.BSMS_DATA_DIR = DB_TMP_DIR;
process.env.DATABASE_PATH = DB_TMP_PATH;

const {
    createDb,
    initDb,
    closeDb,
    appendAuditLog,
    listAuditLogsFiltered,
    verifyAuditChain,
    backupDatabase,
    AUDIT_GENESIS_HASH,
    BACKUP_DIR,
} = await import('../server/db.ts');

initDb();

describe('audit hash chain & migration (DB layer)', () => {
    it('handles pre-migration legacy rows and starts first chained row from genesis hash', () => {
        const id1 = appendAuditLog({
            userId: 1,
            username: 'admin',
            role: 'admin',
            action: 'DATA_UPDATE',
            entityType: 'AppData',
            entityId: 'inventory',
            details: 'chained row 1',
        });
        const id2 = appendAuditLog({
            userId: 2,
            username: 'staff',
            role: 'staff',
            source: 'client',
            action: 'DELETE',
            entityType: 'Transaction',
            entityId: 'TX-1',
            details: 'chained row 2',
        });

        assert.equal(id1, 3);
        assert.equal(id2, 4);

        const { rows } = listAuditLogsFiltered({ limit: 10, offset: 0 });
        const row3 = rows.find(r => r.id === 3)!;
        const row4 = rows.find(r => r.id === 4)!;

        assert.equal(row3.source, 'server');
        assert.equal(row3.prev_hash, AUDIT_GENESIS_HASH);
        assert.match(row3.entry_hash!, /^[a-f0-9]{64}$/);

        assert.equal(row4.source, 'client');
        assert.equal(row4.prev_hash, row3.entry_hash);
        assert.match(row4.entry_hash!, /^[a-f0-9]{64}$/);

        const verification = verifyAuditChain();
        assert.deepEqual(verification, {
            valid: true,
            checkedCount: 2,
            legacyCount: 2,
            firstBrokenId: null,
            headHash: row4.entry_hash,
        });
    });

    it('keeps the chain valid when a length limit splits a surrogate pair', () => {
        const before = verifyAuditChain();
        const store = createDb({ dataDir: path.join(DB_TMP_DIR, 'surrogate') });
        store.init();
        store.appendAuditLog({ username: 'staff', role: 'staff', source: 'client', action: 'DELETE', details: 'battery 🔋'.slice(0, -1) });
        store.appendAuditLog({ username: 'staff', role: 'staff', source: 'client', action: 'DELETE', details: 'next' });
        assert.equal(store.verifyAuditChain().valid, true);
        store.close();
        assert.deepEqual(verifyAuditChain(), before, 'separate stores never share a chain');
    });

    it('writes a verifiable JSONL audit archive and SHA-256 manifest on backupDatabase', async () => {
        const backupFile = await backupDatabase('audit-test');
        const stem = backupFile.slice(0, -'.sqlite'.length);
        const archivePath = `${stem}.audit.jsonl`;
        const manifestPath = `${stem}.audit.sha256.json`;

        assert.ok(fs.existsSync(backupFile), 'sqlite backup exists');
        assert.ok(fs.existsSync(archivePath), 'audit JSONL archive exists');
        assert.ok(fs.existsSync(manifestPath), 'audit SHA-256 manifest exists');
        assert.equal(path.dirname(archivePath), BACKUP_DIR);

        const rawArchive = fs.readFileSync(archivePath);
        const actualSha256 = crypto.createHash('sha256').update(rawArchive).digest('hex');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
            sha256: string;
            entryCount: number;
            headHash: string | null;
            archiveFile: string;
            backupFile: string;
        };

        assert.equal(manifest.sha256, actualSha256);
        assert.equal(manifest.entryCount, 4);
        assert.equal(manifest.headHash, verifyAuditChain().headHash);
        assert.equal(manifest.archiveFile, path.basename(archivePath));
        assert.equal(manifest.backupFile, path.basename(backupFile));

        const lines = rawArchive.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(lines.length, 4);
        assert.equal(lines[2].prevHash, AUDIT_GENESIS_HASH);
        assert.equal(lines[3].prevHash, lines[2].entryHash);
    });

    it('detects offline row modification and deletion after trigger bypass with exact firstBrokenId', () => {
        const id5 = appendAuditLog({
            userId: 1,
            username: 'admin',
            role: 'admin',
            action: 'BACKUP_CREATED',
            entityType: 'Database',
            details: 'chained row 3',
        });
        assert.equal(id5, 5);
        assert.equal(verifyAuditChain().valid, true);

        // Simulate offline attacker dropping triggers and modifying row #4
        const rawDb = new Database(DB_TMP_PATH);
        rawDb.exec('DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;');
        rawDb.prepare('UPDATE audit_log SET details = ? WHERE id = 4').run('tampered offline');

        const afterEdit = verifyAuditChain();
        assert.equal(afterEdit.valid, false);
        assert.equal(afterEdit.firstBrokenId, 4);

        // Now restore row #4's details? No — delete row #4 instead and verify row #5 breaks on prev_hash
        rawDb.prepare('DELETE FROM audit_log WHERE id = 4').run();
        rawDb.close();

        const afterDelete = verifyAuditChain();
        assert.equal(afterDelete.valid, false);
        assert.equal(afterDelete.firstBrokenId, 5);
    });

    after(() => {
        closeDb();
        fs.rmSync(DB_TMP_DIR, { recursive: true, force: true });
    });
});

// ---------------------------------------------------------------------------
// 2. Live-server integration tests (all 12 handlers, POST /api/audit hardening,
//    GET /api/audit pagination, /verify, /export CSV & JSONL, RBAC)
// ---------------------------------------------------------------------------

const SRV_PORT = String(4100 + Math.floor(Math.random() * 200));
const SRV_BASE = `http://127.0.0.1:${SRV_PORT}`;
const SRV_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-auditchain-srv-'));
const SRV_DB_PATH = path.join(SRV_TMP_DIR, 'bsms.sqlite');
const SRV_LOG_PATH = path.join(SRV_TMP_DIR, 'server.log');

let serverChild: ReturnType<typeof spawn> | null = null;
let serverLogFd: number | null = null;
let mockGspServer: http.Server | null = null;
let mockGspUrl = '';
let adminToken = '';
let staffToken = '';

function apiReq(urlPath: string, token: string, options: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${SRV_BASE}${urlPath}`, { ...options, headers });
}

/** Seeded accounts only reach business endpoints after rotating their password. */
async function rotatePassword(token: string, currentPassword: string, newPassword: string): Promise<string> {
    const res = await apiReq('/api/auth/change-password', token, {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { token: string }).token;
}

async function waitForServer(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (serverChild && serverChild.exitCode !== null) {
            throw new Error(`Server exited early (${serverChild.exitCode}) — see ${SRV_LOG_PATH}`);
        }
        try {
            const res = await fetch(`${SRV_BASE}/api/health`);
            if (res.ok) return;
        } catch { /* booting */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not boot on port ${SRV_PORT}`);
}

describe('audit log live server integration', () => {
    before(async () => {
        assert.ok(fs.existsSync('dist-server/index.mjs'), 'dist-server/index.mjs must exist before running tests');

        // Local mock GSP server for testing E-Invoice & E-Way Bill handlers
        mockGspServer = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/einvoice/generate') {
                res.end(JSON.stringify({
                    irn: 'a'.repeat(64),
                    ackNo: '123456789',
                    ackDate: '2026-12-29 12:00:00',
                }));
                return;
            }
            if (req.url === '/ewaybill/generate') {
                res.end(JSON.stringify({
                    eWayBillNo: '123456789012',
                    eWayBillDate: '2026-12-29 12:00:00',
                }));
                return;
            }
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'not found' }));
        });
        await new Promise<void>(resolve => mockGspServer!.listen(0, '127.0.0.1', resolve));
        const addr = mockGspServer.address() as { port: number };
        mockGspUrl = `http://127.0.0.1:${addr.port}`;

        serverLogFd = fs.openSync(SRV_LOG_PATH, 'a');
        serverChild = spawn(process.execPath, ['dist-server/index.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT: SRV_PORT,
                DATABASE_PATH: SRV_DB_PATH,
                BSMS_DATA_DIR: SRV_TMP_DIR,
                BSMS_HTTPS: 'false',
                BSMS_DEV: 'true',
                ALLOW_REGISTRATION: 'true',
                SEMANTIC_LAYER_AUTO_START: 'false',
            },
            stdio: ['ignore', serverLogFd, serverLogFd],
        });

        await waitForServer();

        const adminLogin = await apiReq('/api/auth/login', '', {
            method: 'POST',
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(adminLogin.status, 200);
        adminToken = await rotatePassword(((await adminLogin.json()) as { token: string }).token, 'admin123', 'AdminAuditPassword!1');

        const staffLogin = await apiReq('/api/auth/login', '', {
            method: 'POST',
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        assert.equal(staffLogin.status, 200);
        staffToken = await rotatePassword(((await staffLogin.json()) as { token: string }).token, 'staff123', 'StaffAuditPassword!1');
    });

    after(async () => {
        if (mockGspServer) {
            await new Promise<void>(resolve => mockGspServer!.close(() => resolve()));
        }
        if (serverChild) {
            await new Promise<void>(resolve => {
                serverChild!.once('exit', resolve);
                serverChild!.kill('SIGTERM');
                setTimeout(() => { try { serverChild!.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
            });
        }
        if (serverLogFd !== null) {
            try { fs.closeSync(serverLogFd); } catch { /* closed */ }
        }
        fs.rmSync(SRV_TMP_DIR, { recursive: true, force: true });
    });

    it('logs all 12 sensitive server handlers with source=server and never leaks passwords or secrets', async () => {
        const secretPassword = 'SuperSecretPassword99!';
        const secretApiKey = 'gsp-secret-token-xyz-98765';

        // 1. Failed login + successful login (already did 2 successful logins in before)
        const badLogin = await apiReq('/api/auth/login', '', {
            method: 'POST',
            body: JSON.stringify({ username: 'admin', password: 'wrong-password-123' }),
        });
        assert.equal(badLogin.status, 401);

        // 2. Register
        const regRes = await apiReq('/api/auth/register', '', {
            method: 'POST',
            body: JSON.stringify({ username: 'reguser', password: secretPassword, displayName: 'Reg User' }),
        });
        assert.equal(regRes.status, 201);
        const regToken = ((await regRes.json()) as { token: string }).token;

        // 3. Change password
        const chgRes = await apiReq('/api/auth/change-password', regToken, {
            method: 'POST',
            body: JSON.stringify({ currentPassword: secretPassword, newPassword: 'RotatedPassword99!' }),
        });
        assert.equal(chgRes.status, 200);

        // 4. Create user
        const createUserRes = await apiReq('/api/users', adminToken, {
            method: 'POST',
            body: JSON.stringify({ username: 'cashier1', password: secretPassword, displayName: 'Cashier 1', role: 'staff' }),
        });
        assert.equal(createUserRes.status, 201);
        const createdUserId = ((await createUserRes.json()) as { user: { id: number } }).user.id;

        // 5. Update user
        const updateUserRes = await apiReq(`/api/users/${createdUserId}`, adminToken, {
            method: 'PATCH',
            body: JSON.stringify({ role: 'admin', password: 'AnotherSecretPassword99!' }),
        });
        assert.equal(updateUserRes.status, 200);

        // 6. Put secret (configure mock GSP)
        assert.equal(
            (await apiReq('/api/secrets/eInvoiceApiKey', adminToken, {
                method: 'PUT',
                body: JSON.stringify({ value: secretApiKey }),
            })).status,
            200,
        );
        assert.equal(
            (await apiReq('/api/secrets/eInvoiceGspUrl', adminToken, {
                method: 'PUT',
                body: JSON.stringify({ value: mockGspUrl }),
            })).status,
            200,
        );

        // 7. Put data
        assert.equal(
            (await apiReq('/api/data/expenses', adminToken, {
                method: 'PUT',
                body: JSON.stringify({ value: [{ id: 'E1', amount: 100 }], version: 0 }),
            })).status,
            200,
        );

        // 8. Bulk import
        assert.equal(
            (await apiReq('/api/data/import', adminToken, {
                method: 'POST',
                body: JSON.stringify({ expenses: [{ id: 'E2', amount: 200 }], expectedVersions: { expenses: 1 } }),
            })).status,
            200,
        );

        // 9. Reset data
        assert.equal(
            (await apiReq('/api/data/reset', adminToken, {
                method: 'POST',
                body: JSON.stringify({ confirmText: 'RESET' }),
            })).status,
            200,
        );

        // 10. Create backup
        assert.equal((await apiReq('/api/backup', adminToken, { method: 'POST' })).status, 201);

        // 11. Generate E-Invoice
        assert.equal(
            (await apiReq('/api/einvoice/generate', staffToken, {
                method: 'POST',
                body: JSON.stringify({ transaction: { id: 'INV-101', total: 5000 } }),
            })).status,
            200,
        );

        // 12. Generate E-Way Bill
        assert.equal(
            (await apiReq('/api/einvoice/ewaybill', staffToken, {
                method: 'POST',
                body: JSON.stringify({ transaction: { id: 'INV-101', total: 65000 } }),
            })).status,
            200,
        );

        // Inspect all recorded entries
        const auditRes = await apiReq('/api/audit?limit=200', adminToken);
        assert.equal(auditRes.status, 200);
        const body = await auditRes.json() as {
            entries: { action: string; source: string; prevHash: string; entryHash: string; details?: string }[];
            total: number;
        };

        const expectedActions = [
            'AUTH_LOGIN',
            'AUTH_LOGIN_FAILED',
            'AUTH_REGISTER',
            'AUTH_PASSWORD_CHANGED',
            'USER_CREATED',
            'USER_UPDATED',
            'SECRET_UPDATED',
            'DATA_UPDATE',
            'DATA_IMPORT',
            'DATA_RESET',
            'BACKUP_CREATED',
            'EINVOICE_GENERATED',
            'EWAYBILL_GENERATED',
        ];
        const recordedActions = new Set(body.entries.map(e => e.action));
        for (const action of expectedActions) {
            assert.ok(recordedActions.has(action), `expected server audit action ${action} to be recorded`);
        }

        // All server rows have source='server' and valid hashes
        for (const entry of body.entries) {
            assert.equal(entry.source, 'server');
            assert.match(entry.prevHash, /^[a-f0-9]{64}$/);
            assert.match(entry.entryHash, /^[a-f0-9]{64}$/);
        }

        // Zero secret/password leakage anywhere in audit trail
        const serialized = JSON.stringify(body.entries);
        assert.ok(!serialized.includes(secretPassword), 'must never log user password');
        assert.ok(!serialized.includes('RotatedPassword99!'), 'must never log rotated password');
        assert.ok(!serialized.includes('AnotherSecretPassword99!'), 'must never log admin-reset password');
        assert.ok(!serialized.includes('wrong-password-123'), 'must never log failed login password');
        assert.ok(!serialized.includes(secretApiKey), 'must never log secret API key');
    });

    it('hardens POST /api/audit against unallowlisted actions, non-string fields, and bursts', async () => {
        // Forged server action -> 400
        const forged = await apiReq('/api/audit', staffToken, {
            method: 'POST',
            body: JSON.stringify({ action: 'DATA_RESET', details: 'spoofed' }),
        });
        assert.equal(forged.status, 400);

        // Non-string optional field -> 400 (previously crashed with 500)
        const nonString = await apiReq('/api/audit', staffToken, {
            method: 'POST',
            body: JSON.stringify({ action: 'DELETE', entityId: 12345, details: { nested: true } }),
        });
        assert.equal(nonString.status, 400);

        // Valid client action -> 201 and source='client'
        const okRes = await apiReq('/api/audit', staffToken, {
            method: 'POST',
            body: JSON.stringify({ action: 'DELETE', entityType: 'Transaction', entityId: 'T-9', details: 'deleted sale' }),
        });
        assert.equal(okRes.status, 201);

        // Burst > 30 per minute for staff -> 429
        const burstStatuses: number[] = [];
        for (let i = 0; i < 35; i++) {
            const res = await apiReq('/api/audit', staffToken, {
                method: 'POST',
                body: JSON.stringify({ action: 'UPDATE', entityType: 'Transaction', entityId: `T-B-${i}` }),
            });
            burstStatuses.push(res.status);
        }
        assert.ok(burstStatuses.includes(429), 'burst must trigger HTTP 429');

        // Admin user has independent per-user bucket and is NOT throttled by staff burst
        const adminPost = await apiReq('/api/audit', adminToken, {
            method: 'POST',
            body: JSON.stringify({ action: 'CREATE', entityType: 'Purchase', entityId: 'P-1' }),
        });
        assert.equal(adminPost.status, 201);
    });

    it('enforces admin-only RBAC on list, verify, and export endpoints', async () => {
        assert.equal((await apiReq('/api/audit', staffToken)).status, 403);
        assert.equal((await apiReq('/api/audit/verify', staffToken)).status, 403);
        assert.equal((await apiReq('/api/audit/export?format=csv', staffToken)).status, 403);
    });

    it('verifies intact chain via GET /api/audit/verify and streams CSV/JSONL exports with AUDIT_EXPORTED logging', async () => {
        const verifyBefore = await apiReq('/api/audit/verify', adminToken);
        assert.equal(verifyBefore.status, 200);
        const vBody = await verifyBefore.json() as {
            valid: boolean;
            checkedCount: number;
            legacyCount: number;
            firstBrokenId: number | null;
            headHash: string | null;
        };
        assert.equal(vBody.valid, true);
        assert.ok(vBody.checkedCount > 15);
        assert.equal(vBody.legacyCount, 0);
        assert.equal(vBody.firstBrokenId, null);
        assert.match(vBody.headHash!, /^[a-f0-9]{64}$/);

        // CSV export
        const csvRes = await apiReq('/api/audit/export?format=csv', adminToken);
        assert.equal(csvRes.status, 200);
        assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
        assert.match(csvRes.headers.get('content-disposition') || '', /attachment; filename="saledge-audit-log-.*\.csv"/);
        const csvText = await csvRes.text();
        const csvLines = csvText.trim().split('\n');
        assert.equal(csvLines[0], 'id,ts,userId,username,role,source,action,entityType,entityId,details,prevHash,entryHash');
        assert.ok(csvLines.length > 15);
        assert.ok(csvText.includes('admin'));

        // JSONL export
        const jsonlRes = await apiReq('/api/audit/export?format=jsonl', adminToken);
        assert.equal(jsonlRes.status, 200);
        assert.match(jsonlRes.headers.get('content-type') || '', /application\/x-ndjson/);
        const jsonlLines = (await jsonlRes.text()).trim().split('\n').map(l => JSON.parse(l));
        assert.ok(jsonlLines.length > 15);
        // Should include the AUDIT_EXPORTED row from the CSV export above!
        assert.ok(jsonlLines.some((r: { action: string; source: string }) => r.action === 'AUDIT_EXPORTED' && r.source === 'server'));
        assert.ok(jsonlLines.every((r: { prevHash: string; entryHash: string }) =>
            /^[a-f0-9]{64}$/.test(r.prevHash) && /^[a-f0-9]{64}$/.test(r.entryHash)
        ));

        // Cells that a spreadsheet would evaluate as a formula are neutralised.
        await apiReq('/api/auth/login', '', {
            method: 'POST',
            body: JSON.stringify({ username: '=cmd()', password: 'x' }),
        });
        const injected = await (await apiReq('/api/audit/export?format=csv&action=AUTH_LOGIN_FAILED', adminToken)).text();
        assert.ok(injected.includes(",'=cmd(),"), 'leading = must be escaped');
        assert.ok(!injected.includes(',=cmd()'));

        // Invalid format -> 400
        assert.equal((await apiReq('/api/audit/export?format=xml', adminToken)).status, 400);

        // Chain remains valid after exports
        const verifyAfter = await (await apiReq('/api/audit/verify', adminToken)).json() as { valid: boolean };
        assert.equal(verifyAfter.valid, true);
    });

    it('supports pagination and filtering on GET /api/audit', async () => {
        const page1 = await (await apiReq('/api/audit?limit=10&offset=0', adminToken)).json() as {
            entries: { id: string }[];
            total: number;
            limit: number;
            offset: number;
        };
        const page2 = await (await apiReq('/api/audit?limit=10&offset=10', adminToken)).json() as {
            entries: { id: string }[];
            total: number;
            limit: number;
            offset: number;
        };
        assert.equal(page1.entries.length, 10);
        assert.equal(page2.entries.length, 10);
        assert.ok(page1.total > 20);
        assert.notEqual(page1.entries[0]!.id, page2.entries[0]!.id);

        const clientOnly = await (await apiReq('/api/audit?source=client&limit=50', adminToken)).json() as {
            entries: { source: string }[];
        };
        assert.ok(clientOnly.entries.length > 0);
        assert.ok(clientOnly.entries.every(e => e.source === 'client'));
    });
});
