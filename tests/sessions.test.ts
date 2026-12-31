/**
 * SERVER-SIDE SQLITE SESSION LIFECYCLE TESTS
 *
 * Boots the real built server (dist-server/index.mjs) on an ephemeral port
 * against an isolated temp SQLite database and verifies:
 *  - Hashed-only token storage (SHA-256) in SQLite `sessions` table
 *  - Seeded login `password_change_only` scoping (403 PASSWORD_CHANGE_REQUIRED)
 *  - Self-service password change rotation to `full` scope + revoking other sessions
 *  - Independent per-device logout (`POST /api/auth/logout`) and `POST /api/auth/logout-all`
 *  - Admin password reset and deactivation via `PATCH /api/users/:id` revoking all sessions
 *  - HttpOnly SameSite=Lax cookie authentication without Bearer header
 *  - 30-minute sliding idle timeout, 60-second last_active_at throttle, and 7-day absolute cap
 *  - Automatic pruning of expired/revoked sessions older than 7 days
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const PORT = String(3900 + Math.floor(Math.random() * 40));
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-sessions-'));
const DB_FILE = path.join(TMP_ROOT, 'bsms.sqlite');
const SERVER_LOG = path.join(TMP_ROOT, 'server.log');

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;

function sha256(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function extractSessionCookie(res: Response): string | null {
    const raw = res.headers.get('set-cookie');
    if (!raw) return null;
    const match = raw.match(/saledge_session=([^;]+)/);
    return match ? match[1] : null;
}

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
    throw new Error(`Server did not become healthy on port ${PORT}`);
}

async function apiLogin(username: string, password: string, userAgent = 'SalEdgeTest/1.0') {
    const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': userAgent,
        },
        body: JSON.stringify({ username, password }),
    });
    const body = await res.json() as { token?: string; mustChangePassword?: boolean; user?: { id: number; username: string; mustChangePassword: boolean }; error?: string };
    return { res, body, setCookie: res.headers.get('set-cookie') ?? '' };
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
            DATABASE_PATH: DB_FILE,
            BSMS_DATA_DIR: TMP_ROOT,
            BSMS_HTTPS: 'false',
            BSMS_DEV: 'true',
            SEMANTIC_LAYER_AUTO_START: 'false',
        },
        stdio: ['ignore', logFd, logFd],
    });
    child.on('error', err => { spawnError = err; });
    await waitForHealth();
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
        try { fs.closeSync(serverLogFd); } catch { /* closed */ }
    }
    try {
        fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    } catch { /* best effort */ }
});

describe('SQLite sessions: forced password change scoping & token hashing', () => {
    let adminFullToken = '';

    it('seeded login creates a 15-minute password_change_only session storing only SHA-256 hash', async () => {
        const { res, body, setCookie } = await apiLogin('admin', 'admin123', 'DesktopApp/1.0');
        assert.equal(res.status, 200);
        assert.equal(body.mustChangePassword, true);
        assert.ok(body.token && body.token.length >= 40);

        // HttpOnly + SameSite=Lax cookie is issued (no Secure on HTTP dev server).
        assert.match(setCookie, /saledge_session=/);
        assert.match(setCookie, /HttpOnly/i);
        assert.match(setCookie, /SameSite=Lax/i);
        assert.match(setCookie, /Max-Age=900/);

        // Verify SQLite stores SHA-256 hash, never raw token.
        const db = new Database(DB_FILE, { readonly: true });
        const byRaw = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(body.token);
        const byHash = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256(body.token)) as {
            scope: string;
            user_agent: string;
            created_at: string;
            expires_at: string;
        };
        db.close();

        assert.equal(byRaw, undefined, 'raw token must never be stored in SQLite');
        assert.ok(byHash, 'SHA-256 token hash must exist in sessions table');
        assert.equal(byHash.scope, 'password_change_only');
        assert.equal(byHash.user_agent, 'DesktopApp/1.0');
        const ttlMs = Date.parse(byHash.expires_at) - Date.parse(byHash.created_at);
        assert.ok(ttlMs >= 14 * 60_000 && ttlMs <= 16 * 60_000, `expected ~15m TTL, got ${ttlMs}ms`);

        // Allowed: GET /api/auth/me
        const meRes = await fetch(`${BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${body.token}` },
        });
        assert.equal(meRes.status, 200);

        // Blocked: business endpoints return HTTP 403 + PASSWORD_CHANGE_REQUIRED
        for (const [method, endpoint] of [
            ['GET', '/api/data'],
            ['GET', '/api/users'],
            ['GET', '/api/network-info'],
            ['POST', '/api/audit'],
        ] as const) {
            const blocked: Response = await fetch(`${BASE}${endpoint}`, {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${body.token}`,
                },
                body: method === 'POST' ? JSON.stringify({ action: 'TEST' }) : undefined,
            });
            assert.equal(blocked.status, 403, `${method} ${endpoint} must be blocked with 403`);
            const errBody = await blocked.json() as { code?: string };
            assert.equal(errBody.code, 'PASSWORD_CHANGE_REQUIRED');
        }

        // Complete forced password change -> rotates token and grants full scope
        const changeRes = await fetch(`${BASE}/api/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${body.token}`,
            },
            body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'AdminStrongPassword!1' }),
        });
        assert.equal(changeRes.status, 200);
        const changeBody = await changeRes.json() as { ok: boolean; token: string; user: { mustChangePassword: boolean } };
        assert.equal(changeBody.ok, true);
        assert.equal(changeBody.user.mustChangePassword, false);
        assert.ok(changeBody.token && changeBody.token !== body.token, 'token must rotate on password change');

        // Old token is immediately rejected with 401
        const oldMe = await fetch(`${BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${body.token}` },
        });
        assert.equal(oldMe.status, 401);

        // New rotated token accesses business endpoints
        adminFullToken = changeBody.token;
        const dataRes = await fetch(`${BASE}/api/data`, {
            headers: { Authorization: `Bearer ${adminFullToken}` },
        });
        assert.equal(dataRes.status, 200);
    });

    it('password_change_only session is allowed to call POST /api/auth/logout', async () => {
        const { res, body } = await apiLogin('staff', 'staff123', 'ShopPhone/1.0');
        assert.equal(res.status, 200);
        assert.equal(body.mustChangePassword, true);

        const logoutRes = await fetch(`${BASE}/api/auth/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${body.token}` },
        });
        assert.equal(logoutRes.status, 200);

        const afterLogout = await fetch(`${BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${body.token}` },
        });
        assert.equal(afterLogout.status, 401);
    });
});

describe('SQLite sessions: per-device logout, logout-all, and cookie auth', () => {
    it('logging out device A invalidates only device A while device B stays active', async () => {
        const deviceA = await apiLogin('admin', 'AdminStrongPassword!1', 'MobilePhone/1.0');
        const deviceB = await apiLogin('admin', 'AdminStrongPassword!1', 'BillingDesktop/2.0');
        assert.equal(deviceA.res.status, 200);
        assert.equal(deviceB.res.status, 200);

        // Device A signs out
        const logoutA = await fetch(`${BASE}/api/auth/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${deviceA.body.token}` },
        });
        assert.equal(logoutA.status, 200);
        assert.match(logoutA.headers.get('set-cookie') ?? '', /Max-Age=0/);

        // Device A is now 401
        const checkA = await fetch(`${BASE}/api/data`, {
            headers: { Authorization: `Bearer ${deviceA.body.token}` },
        });
        assert.equal(checkA.status, 401);

        // Device B continues to work
        const checkB = await fetch(`${BASE}/api/data`, {
            headers: { Authorization: `Bearer ${deviceB.body.token}` },
        });
        assert.equal(checkB.status, 200);

        // Device B also works via Cookie header alone (no Authorization header)
        const cookieVal = extractSessionCookie(deviceB.res);
        assert.ok(cookieVal, 'login must set saledge_session cookie');
        const cookieCheck = await fetch(`${BASE}/api/auth/me`, {
            headers: { Cookie: `other=1; saledge_session=${cookieVal}` },
        });
        assert.equal(cookieCheck.status, 200);

        // logout-all revokes Device B and any other sessions for admin
        const deviceC = await apiLogin('admin', 'AdminStrongPassword!1', 'Tablet/3.0');
        const logoutAll = await fetch(`${BASE}/api/auth/logout-all`, {
            method: 'POST',
            headers: { Cookie: `saledge_session=${cookieVal}` },
        });
        assert.equal(logoutAll.status, 200);

        const checkBAfter = await fetch(`${BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${deviceB.body.token}` },
        });
        const checkCAfter = await fetch(`${BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${deviceC.body.token}` },
        });
        assert.equal(checkBAfter.status, 401);
        assert.equal(checkCAfter.status, 401);
    });
});

describe('SQLite sessions: password change and admin revocation', () => {
    it('self-service password change revokes all other sessions for that user', async () => {
        const session1 = await apiLogin('admin', 'AdminStrongPassword!1', 'Desktop-1');
        const session2 = await apiLogin('admin', 'AdminStrongPassword!1', 'Phone-2');
        assert.equal(session1.res.status, 200);
        assert.equal(session2.res.status, 200);

        const changeRes = await fetch(`${BASE}/api/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${session1.body.token}`,
            },
            body: JSON.stringify({
                currentPassword: 'AdminStrongPassword!1',
                newPassword: 'AdminStrongPassword!2',
            }),
        });
        assert.equal(changeRes.status, 200);
        const { token: rotatedToken } = await changeRes.json() as { token: string };

        // Rotated token succeeds
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${rotatedToken}` } })).status, 200);
        // Old token on same device fails
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${session1.body.token}` } })).status, 401);
        // Other device's session fails
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${session2.body.token}` } })).status, 401);
    });

    it('admin password reset and deactivation via PATCH /api/users/:id immediately revoke all target sessions', async () => {
        const admin = await apiLogin('admin', 'AdminStrongPassword!2', 'AdminDesktop');
        assert.equal(admin.res.status, 200);

        // Create a fresh staff user
        const createRes = await fetch(`${BASE}/api/users`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${admin.body.token}`,
            },
            body: JSON.stringify({
                username: 'cashier1',
                password: 'CashierPassword!1',
                displayName: 'Cashier One',
                role: 'staff',
            }),
        });
        assert.equal(createRes.status, 201);
        const { user: cashier } = await createRes.json() as { user: { id: number } };

        // Cashier logs in on two devices
        const c1 = await apiLogin('cashier1', 'CashierPassword!1', 'POS-1');
        const c2 = await apiLogin('cashier1', 'CashierPassword!1', 'POS-2');
        assert.equal(c1.res.status, 200);
        assert.equal(c2.res.status, 200);

        // Admin resets cashier's password
        const resetRes = await fetch(`${BASE}/api/users/${cashier.id}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${admin.body.token}`,
            },
            body: JSON.stringify({ password: 'TempResetPassword!9' }),
        });
        assert.equal(resetRes.status, 200);

        // Both active cashier sessions are immediately revoked (401)
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${c1.body.token}` } })).status, 401);
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${c2.body.token}` } })).status, 401);

        // Re-login with temp password gets password_change_only scope (403 on business endpoints)
        const cTemp = await apiLogin('cashier1', 'TempResetPassword!9', 'POS-1');
        assert.equal(cTemp.res.status, 200);
        assert.equal(cTemp.body.mustChangePassword, true);
        const blocked = await fetch(`${BASE}/api/data`, {
            headers: { Authorization: `Bearer ${cTemp.body.token}` },
        });
        assert.equal(blocked.status, 403);
        assert.equal(((await blocked.json()) as { code?: string }).code, 'PASSWORD_CHANGE_REQUIRED');

        // Rotate cashier password to full scope, then deactivate account via PATCH /api/users/:id
        const rotated = await fetch(`${BASE}/api/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cTemp.body.token}`,
            },
            body: JSON.stringify({ currentPassword: 'TempResetPassword!9', newPassword: 'CashierFinalPassword!2' }),
        });
        assert.equal(rotated.status, 200);
        const { token: activeToken } = await rotated.json() as { token: string };
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${activeToken}` } })).status, 200);

        const deactivateRes = await fetch(`${BASE}/api/users/${cashier.id}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${admin.body.token}`,
            },
            body: JSON.stringify({ isActive: false }),
        });
        assert.equal(deactivateRes.status, 200);

        // Session is immediately revoked
        assert.equal((await fetch(`${BASE}/api/data`, { headers: { Authorization: `Bearer ${activeToken}` } })).status, 401);
        const db = new Database(DB_FILE, { readonly: true });
        const row = db.prepare('SELECT revoked_at FROM sessions WHERE token_hash = ?').get(sha256(activeToken)) as { revoked_at: string | null };
        db.close();
        assert.ok(row.revoked_at !== null, 'deactivated user session must be marked revoked_at');
    });
});

describe('SQLite sessions: sliding idle expiry, activity throttle, and absolute cap', () => {
    it('throttles last_active_at updates to once per 60s and expires idle sessions after 30 minutes', async () => {
        const login = await apiLogin('admin', 'AdminStrongPassword!2', 'IdleTest');
        assert.equal(login.res.status, 200);
        const token = login.body.token!;
        const hash = sha256(token);

        const db = new Database(DB_FILE);

        // 1) Backdate last_active_at by 10 seconds -> should NOT write a new last_active_at (< 60s throttle)
        const tenSecAgo = new Date(Date.now() - 10_000).toISOString();
        db.prepare('UPDATE sessions SET last_active_at = ? WHERE token_hash = ?').run(tenSecAgo, hash);
        const res1 = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res1.status, 200);
        const after10s = db.prepare('SELECT last_active_at FROM sessions WHERE token_hash = ?').get(hash) as { last_active_at: string };
        assert.equal(after10s.last_active_at, tenSecAgo, 'last_active_at should not update within 60s');

        // 2) Backdate last_active_at by 90 seconds -> SHOULD update last_active_at (>= 60s)
        const ninetySecAgo = new Date(Date.now() - 90_000).toISOString();
        db.prepare('UPDATE sessions SET last_active_at = ? WHERE token_hash = ?').run(ninetySecAgo, hash);
        const res2 = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res2.status, 200);
        const after90s = db.prepare('SELECT last_active_at FROM sessions WHERE token_hash = ?').get(hash) as { last_active_at: string };
        assert.notEqual(after90s.last_active_at, ninetySecAgo, 'last_active_at should refresh after 60s');
        assert.ok(Date.parse(after90s.last_active_at) > Date.parse(ninetySecAgo));

        // 3) Backdate last_active_at by 31 minutes -> 401 and session marked revoked_at
        const thirtyOneMinAgo = new Date(Date.now() - 31 * 60_000).toISOString();
        db.prepare('UPDATE sessions SET last_active_at = ? WHERE token_hash = ?').run(thirtyOneMinAgo, hash);
        const res3 = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res3.status, 401);
        const expiredRow = db.prepare('SELECT revoked_at FROM sessions WHERE token_hash = ?').get(hash) as { revoked_at: string | null };
        assert.ok(expiredRow.revoked_at !== null, 'idle-expired session must be marked revoked_at immediately');

        db.close();
    });

    it('enforces 7-day absolute lifetime even when recently active', async () => {
        const login = await apiLogin('admin', 'AdminStrongPassword!2', 'AbsoluteCapTest');
        assert.equal(login.res.status, 200);
        const token = login.body.token!;
        const hash = sha256(token);

        const db = new Database(DB_FILE);
        const pastExpiry = new Date(Date.now() - 1000).toISOString();
        db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(pastExpiry, hash);

        const res = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res.status, 401);
        const row = db.prepare('SELECT revoked_at FROM sessions WHERE token_hash = ?').get(hash) as { revoked_at: string | null };
        assert.ok(row.revoked_at !== null);
        db.close();
    });
});

describe('SQLite sessions: pruning expired and revoked rows older than 7 days', () => {
    it('deletes only expired/revoked rows older than 7 days while preserving recent and active sessions', async () => {
        const pruneDbPath = path.join(TMP_ROOT, 'prune-unit.sqlite');
        process.env.DATABASE_PATH = pruneDbPath;
        const dbMod = await import('../server/db.ts');
        dbMod.initDb();
        const user = dbMod.createUser('pruner', 'PrunePass!123', 'Pruner', 'admin');

        const nowMs = Date.now();
        const DAY = 24 * 60 * 60 * 1000;

        // 1. Active session (should survive)
        dbMod.createSession({
            tokenHash: sha256('active-token'),
            userId: user.id,
            scope: 'full',
            createdAt: new Date(nowMs).toISOString(),
            lastActiveAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 7 * DAY).toISOString(),
        });

        // 2. Recently expired (2 days ago, should survive < 7d retention)
        dbMod.createSession({
            tokenHash: sha256('recent-expired'),
            userId: user.id,
            scope: 'full',
            createdAt: new Date(nowMs - 9 * DAY).toISOString(),
            lastActiveAt: new Date(nowMs - 9 * DAY).toISOString(),
            expiresAt: new Date(nowMs - 2 * DAY).toISOString(),
        });

        // 3. Old expired (8 days ago, MUST be pruned)
        dbMod.createSession({
            tokenHash: sha256('old-expired'),
            userId: user.id,
            scope: 'full',
            createdAt: new Date(nowMs - 15 * DAY).toISOString(),
            lastActiveAt: new Date(nowMs - 15 * DAY).toISOString(),
            expiresAt: new Date(nowMs - 8 * DAY).toISOString(),
        });

        // 4. Old revoked (9 days ago, MUST be pruned even if expires_at is in future)
        const oldRevoked = dbMod.createSession({
            tokenHash: sha256('old-revoked'),
            userId: user.id,
            scope: 'full',
            createdAt: new Date(nowMs - 10 * DAY).toISOString(),
            lastActiveAt: new Date(nowMs - 10 * DAY).toISOString(),
            expiresAt: new Date(nowMs + 5 * DAY).toISOString(),
        });
        dbMod.revokeSessionById(oldRevoked.id, new Date(nowMs - 9 * DAY).toISOString());

        // 5. Recently revoked (1 day ago, should survive < 7d retention)
        const recentRevoked = dbMod.createSession({
            tokenHash: sha256('recent-revoked'),
            userId: user.id,
            scope: 'full',
            createdAt: new Date(nowMs - 2 * DAY).toISOString(),
            lastActiveAt: new Date(nowMs - 2 * DAY).toISOString(),
            expiresAt: new Date(nowMs + 5 * DAY).toISOString(),
        });
        dbMod.revokeSessionById(recentRevoked.id, new Date(nowMs - 1 * DAY).toISOString());

        const deleted = dbMod.pruneExpiredSessions(nowMs);
        assert.equal(deleted, 2);

        assert.ok(dbMod.getSessionByTokenHash(sha256('active-token')), 'active session must remain');
        assert.ok(dbMod.getSessionByTokenHash(sha256('recent-expired')), 'recent expired session must remain');
        assert.ok(dbMod.getSessionByTokenHash(sha256('recent-revoked')), 'recent revoked session must remain');
        assert.equal(dbMod.getSessionByTokenHash(sha256('old-expired')), undefined, 'old expired session must be pruned');
        assert.equal(dbMod.getSessionByTokenHash(sha256('old-revoked')), undefined, 'old revoked session must be pruned');

        dbMod.closeDb();
    });
});
