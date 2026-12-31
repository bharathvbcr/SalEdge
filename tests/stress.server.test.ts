/**
 * LIVE-SERVER STRESS SUITE
 *
 * Boots the REAL built server (dist-server/index.cjs) on an ephemeral port
 * against an isolated temp database and attacks it: concurrent optimistic-
 * concurrency writes, malformed/oversized bodies, unicode round-trips,
 * prototype-pollution attempts, audit floods, backups under write load,
 * and rate-limit saturation. The server must stay healthy throughout.
 *
 * Run order matters: the single admin login happens BEFORE the rate-limit
 * scenario, which deliberately saturates the limiter LAST.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

let PORT = '';
let BASE = '';

function reserveEphemeralPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(err => (err ? reject(err) : resolve(port)));
        });
    });
}

// Unique per-run scratch dir under the OS temp root. A hardcoded absolute
// macOS path here made CI fail on Linux runners with EACCES.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-stress-'));
const SERVER_LOG = `${TMP_ROOT}/server.log`;

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;
let adminToken = '';

function req(path: string, options: RequestInit & { rawBody?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    return fetch(`${BASE}${path}`, {
        ...options,
        headers,
        body: options.rawBody ?? (options.body as string | undefined),
    } as RequestInit);
}

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child && child.exitCode !== null) {
            throw new Error(
                `Server exited (code ${child.exitCode}) before becoming healthy — see ${SERVER_LOG}`
            );
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

before(async () => {
    // Fresh bundle is built by bun run build:server before tests. Fail fast
    // with the real cause instead of a 20s timeout when it is missing.
    if (!fs.existsSync('dist-server/index.cjs')) {
        throw new Error('dist-server/index.cjs not found — run `bun run build:server` before tests');
    }
    PORT = String(await reserveEphemeralPort());
    BASE = `http://127.0.0.1:${PORT}`;
    const logFd = fs.openSync(SERVER_LOG, 'a');
    serverLogFd = logFd;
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
            GEMINI_API_KEY: '',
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
    assert.equal(login.status, 200, 'seeded admin login must work');
    const loginBody = (await login.json()) as { token: string; mustChangePassword: boolean };
    assert.equal(loginBody.mustChangePassword, true, 'seeded admin must rotate password first');

    const rotated = await fetch(`${BASE}/api/auth/change-password`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${loginBody.token}`,
        },
        body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'AdminStressPassword!1' }),
    });
    assert.equal(rotated.status, 200, 'password rotation must grant full session');
    adminToken = ((await rotated.json()) as { token: string }).token;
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
            if (entry === 'server.log') continue; // keep for failure diagnosis
            fs.rmSync(`${TMP_ROOT}/${entry}`, { recursive: true, force: true });
        }
    } catch { /* best effort */ }
});

describe('stress: auth surface', () => {
    it('rejects unauthenticated data access', async () => {
        const saved = adminToken;
        adminToken = '';
        const res = await req('/api/data/inventory');
        adminToken = saved;
        assert.equal(res.status, 401);
    });
});

describe('stress: optimistic concurrency race', () => {
    it('versionless PUT is rejected with 409 even for an absent key', async () => {
        const res = await req('/api/data/expenses', {
            method: 'PUT',
            body: JSON.stringify({ value: [] }),
        });
        assert.equal(res.status, 409);
        const body = await res.json() as { version: number };
        assert.equal(body.version, 0);
    });

    it('16 parallel same-version PUTs → exactly ONE winner, rest 409, version +1', async () => {
        const createRes = await req('/api/data/expenses', { method: 'PUT', body: JSON.stringify({ value: [], version: 0 }) });
        assert.equal(createRes.status, 200);

        // Everyone reads version 1, everyone writes at once.
        const attempts = await Promise.all(Array.from({ length: 16 }, (_, i) =>
            req('/api/data/expenses', { method: 'PUT', body: JSON.stringify({ value: [{ i }], version: 1 }) })
                .then(r => r.status)
        ));

        assert.equal(attempts.filter(s => s === 200).length, 1, 'exactly one writer wins');
        assert.equal(attempts.filter(s => s === 409).length, 15, 'losers get clean conflicts');

        const final = await req('/api/data/expenses').then(r => r.json());
        assert.equal(final.version, 2, 'version advanced exactly once');
    });

    it('sequential rapid saves keep versions monotonic (40 rounds)', async () => {
        let version = 2;
        for (let i = 0; i < 40; i++) {
            const res = await req('/api/data/expenses', {
                method: 'PUT',
                body: JSON.stringify({ value: [{ round: i }], version }),
            });
            assert.equal(res.status, 200);
            version = ((await res.json()) as { version: number }).version;
            assert.equal(version, i + 3);
        }
    });
});

describe('stress: adversarial payloads', () => {
    it('malformed JSON → clean 400, server stays healthy', async () => {
        const res = await req('/api/data/expenses', { method: 'PUT', rawBody: '{"value": [broken' });
        assert.equal(res.status, 400);
        const health = await fetch(`${BASE}/api/health`);
        assert.equal(health.status, 200);
    });

    it('oversized body (>10MB limit) → rejected without crashing', async () => {
        const huge = JSON.stringify({ value: 'x'.repeat(11 * 1024 * 1024) });
        let status = 0;
        try {
            const res = await req('/api/data/expenses', { method: 'PUT', rawBody: huge });
            status = res.status;
        } catch (err) {
            // Undici may abort oversized bodies client-side; that also counts.
            status = -1;
        }
        assert.notEqual(status, 200, 'must not accept');
        const health = await fetch(`${BASE}/api/health`);
        assert.equal(health.status, 200);
    });

    it('unicode / control chars / quotes round-trip byte-exact', async () => {
        const nasty = ['🚀 battery ₹₹₹', 'line\r\nbreaks', 'quotes "and \'apostrophes', 'back\\slash', '\u0000-ish\u0001ctrl', '中文 العربية'];
        const putRes = await req('/api/data/suppliers', { method: 'PUT', body: JSON.stringify({ value: nasty, version: 0 }) });
        assert.equal(putRes.status, 200);
        const back = await req('/api/data/suppliers').then(r => r.json());
        assert.deepEqual(back.data, nasty);
    });

    it('bulk import rejects missing or stale expectedVersions with 409 and no partial writes', async () => {
        const missingRes = await req('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({ expenses: [{ overwritten: true }] }),
        });
        assert.equal(missingRes.status, 409);

        const currentExpenses = await req('/api/data/expenses').then(r => r.json()) as { version: number; data: unknown };
        const staleRes = await req('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({
                expenses: [{ overwritten: true }],
                inventory: [{ shouldNotExist: true }],
                expectedVersions: { expenses: currentExpenses.version - 1, inventory: 0 },
            }),
        });
        assert.equal(staleRes.status, 409);
        const staleBody = await staleRes.json() as { conflicts: { key: string; expected: number; actual: number }[] };
        assert.deepEqual(staleBody.conflicts, [{ key: 'expenses', expected: currentExpenses.version - 1, actual: currentExpenses.version }]);

        // Verify zero partial writes: inventory still absent, expenses unchanged
        const invRes = await req('/api/data/inventory');
        assert.equal(invRes.status, 404);
        const expAfter = await req('/api/data/expenses').then(r => r.json()) as { version: number };
        assert.equal(expAfter.version, currentExpenses.version);
    });

    it('prototype-pollution keys in import payload are filtered, not merged', async () => {
        const currentExpenses = await req('/api/data/expenses').then(r => r.json()) as { version: number };
        const res = await req('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({
                __proto__: { polluted: true },
                constructor: { x: 1 },
                expenses: [],
                expectedVersions: { expenses: currentExpenses.version },
            }),
        });
        assert.equal((res as Response).status, 200); // expenses imported; dangerous keys dropped
        assert.equal(({} as Record<string, unknown>).polluted, undefined);
    });

    it('wrong-type bodies are handled without 500s', async () => {
        for (const body of ['"just a string"', '[1,2,3]', 'null']) {
            const res = await req('/api/data/import', { method: 'POST', rawBody: body });
            assert.ok([400].includes(res.status), `body ${body} → 400, got ${res.status}`);
        }
    });
});

describe('stress: period-close persistence & allowlist', () => {
    const periodCloseKeys = ['dailyCloses', 'monthlyCloses', 'yearlyCloses'] as const;

    it('supports first-time 404, PUT/GET persistence, optimistic concurrency, and GET /api/data versions', async () => {
        for (const key of periodCloseKeys) {
            const initialGet = await req(`/api/data/${key}`);
            assert.equal(initialGet.status, 404, `${key} should return 404 before first write`);

            const initialPayload = [{ id: `${key}-1`, closedAt: '2026-01-01T00:00:00.000Z' }];
            const createRes = await req(`/api/data/${key}`, {
                method: 'PUT',
                body: JSON.stringify({ value: initialPayload, version: 0 }),
            });
            assert.equal(createRes.status, 200, `${key} initial version-0 PUT should succeed`);
            const created = (await createRes.json()) as { ok: boolean; version: number };
            assert.equal(created.ok, true);
            assert.equal(created.version, 1);

            const readBack = await req(`/api/data/${key}`);
            assert.equal(readBack.status, 200);
            const readJson = (await readBack.json()) as { data: unknown; version: number };
            assert.deepEqual(readJson.data, initialPayload);
            assert.equal(readJson.version, 1);

            // Versionless overwrite and stale version must both be rejected with 409.
            const versionlessConflict = await req(`/api/data/${key}`, {
                method: 'PUT',
                body: JSON.stringify({ value: [{ id: `${key}-clobber` }] }),
            });
            assert.equal(versionlessConflict.status, 409, `${key} versionless overwrite must return 409`);

            const updatedPayload = [...initialPayload, { id: `${key}-2`, closedAt: '2026-01-02T00:00:00.000Z' }];
            const updateRes = await req(`/api/data/${key}`, {
                method: 'PUT',
                body: JSON.stringify({ value: updatedPayload, version: 1 }),
            });
            assert.equal(updateRes.status, 200, `${key} matching-version PUT should succeed`);
            const updated = (await updateRes.json()) as { ok: boolean; version: number };
            assert.equal(updated.version, 2);

            const staleConflict = await req(`/api/data/${key}`, {
                method: 'PUT',
                body: JSON.stringify({ value: [{ id: `${key}-stale` }], version: 1 }),
            });
            assert.equal(staleConflict.status, 409, `${key} stale-version PUT must return 409`);
        }

        const allRes = await req('/api/data');
        assert.equal(allRes.status, 200);
        const allData = (await allRes.json()) as Record<string, unknown> & { __versions: Record<string, number> };
        for (const key of periodCloseKeys) {
            assert.ok(Array.isArray(allData[key]), `GET /api/data must include ${key}`);
            assert.equal((allData[key] as unknown[]).length, 2);
            assert.equal(allData.__versions[key], 2, `GET /api/data __versions must include ${key}`);
        }
    });

    it('imports period-close keys via POST /api/data/import and still rejects unknown keys with 400', async () => {
        const importPayload = {
            dailyCloses: [{ id: 'DC-import-1', date: '2026-03-31' }],
            monthlyCloses: [{ id: 'MC-import-1', year: 2026, month: 3 }],
            yearlyCloses: [{ id: 'YC-import-1', year: 2026 }],
            notARealKey: [{ evil: true }],
        };

        const importRes = await req('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({ ...importPayload, expectedVersions: { dailyCloses: 2, monthlyCloses: 2, yearlyCloses: 2 } }),
        });
        assert.equal(importRes.status, 200);
        const importJson = (await importRes.json()) as { ok: boolean; imported: string[] };
        assert.equal(importJson.ok, true);
        assert.deepEqual([...importJson.imported].sort(), ['dailyCloses', 'monthlyCloses', 'yearlyCloses']);

        const allRes = await req('/api/data');
        assert.equal(allRes.status, 200);
        const allData = (await allRes.json()) as Record<string, unknown> & { __versions: Record<string, number> };
        assert.deepEqual(allData.dailyCloses, importPayload.dailyCloses);
        assert.deepEqual(allData.monthlyCloses, importPayload.monthlyCloses);
        assert.deepEqual(allData.yearlyCloses, importPayload.yearlyCloses);
        assert.equal(allData.notARealKey, undefined);
        for (const key of periodCloseKeys) {
            assert.equal(allData.__versions[key], 3, `${key} version should increment after import`);
        }

        const unknownGet = await req('/api/data/notARealKey');
        assert.equal(unknownGet.status, 400);
        const unknownPut = await req('/api/data/notARealKey', {
            method: 'PUT',
            body: JSON.stringify({ value: [] }),
        });
        assert.equal(unknownPut.status, 400);
    });
});

describe('stress: audit flood', () => {
    it('rejects unallowlisted client actions with 400 and throttles bursts with 429', async () => {
        const forged = await req('/api/audit', {
            method: 'POST',
            body: JSON.stringify({ action: 'STRESS_TEST', entityType: 'Transaction', entityId: 'T-0', details: 'forged' }),
        });
        assert.equal(forged.status, 400);

        const results = await Promise.all(Array.from({ length: 45 }, (_, i) =>
            req('/api/audit', {
                method: 'POST',
                body: JSON.stringify({ action: 'DELETE', entityType: 'Transaction', entityId: `T-${i}`, details: `flood ${i}` }),
            }).then(r => r.status)
        ));
        assert.equal(results.filter(s => s === 201).length, 29, 'allows remaining slots in per-user rate limit');
        assert.equal(results.filter(s => s === 429).length, 16, 'throttles burst overflow with 429');

        const list = await req('/api/audit?limit=50&source=client').then(r => r.json());
        assert.ok(list.entries.length >= 29);
        assert.equal(list.entries[0]!.action, 'DELETE');
        assert.equal(list.entries[0]!.source, 'client');
    });
});

describe('stress: durability under concurrent load', () => {
    it('online backup succeeds WHILE 30 writers hammer distinct collections', async () => {
        // One writer PER KEY with the freshly-read version — concurrent
        // versionless writes to the SAME key are correctly rejected by our
        // OCC contract (covered by the dedicated race test above).
        const bulk = await req('/api/data').then(r => r.json());
        const versions = (bulk.__versions ?? {}) as Record<string, number>;
        const keys = [
            'inventory', 'scrapInventory', 'standbyBatteries', 'serviceJobs', 'transactions', 'warrantyLogs',
            'expenses', 'inventoryLogs', 'purchases', 'purchaseInvoiceQueue', 'paymentVouchers',
            'productTypes', 'suppliers', 'customerProfiles', 'config',
            'appNotifications', 'notificationSyncKey',
        ];
        const payload = Array.from({ length: 30 }, (_, i) => ({ gen: i, pad: 'y'.repeat(50_000) }));

        const writes = keys.map(key => {
            const version = versions[key] ?? 0;
            return req(`/api/data/${key}`, {
                method: 'PUT',
                body: JSON.stringify({ value: payload, version }),
            }).then(r => r.status);
        });
        // Churn: rewrite half the keys AFTER that key's first write resolved
        // (chained, not raced) using the fresh version from a targeted read.
        const rewrites = keys.slice(0, 14).map((key, idx) =>
            writes[idx]!.then(async () => {
                const res = await req(`/api/data/${key}`).then(r => r.json());
                const second = await req(`/api/data/${key}`, {
                    method: 'PUT',
                    body: JSON.stringify({ value: payload, version: res.version }),
                });
                return second.status;
            })
        );

        const backupPromise = req('/api/backup', { method: 'POST' });
        const [backup, ...statuses] = await Promise.all([backupPromise, ...writes, ...rewrites]);

        assert.equal(backup.status, 201);
        assert.ok(statuses.every(s => s === 200), `all writers must win: ${JSON.stringify(statuses.filter(s => s !== 200))}`);
    });

    it('secrets store + masked readback + unlocks AI routes + strips geminiApiKey from config for staff', async () => {
        const geminiSettings = { enabled: true, provider: 'gemini', geminiModel: 'gemini-2.0-flash' };

        // 1. Without a stored secret (and with GEMINI_API_KEY unset), AI routes reject Gemini requests.
        const beforeTest = await req('/api/ai/test-connection', {
            method: 'POST',
            body: JSON.stringify({ aiSettings: { ...geminiSettings, geminiApiKey: 'client-supplied-ignored' } }),
        }).then(r => r.json());
        assert.equal(beforeTest.ok, false);
        assert.equal(beforeTest.message, 'Gemini API key is not configured.');

        const beforeInsights = await req('/api/ai/insights', {
            method: 'POST',
            body: JSON.stringify({
                aiSettings: { ...geminiSettings, geminiApiKey: 'client-supplied-ignored' },
                businessSnapshot: { period: 'last7' },
            }),
        });
        assert.equal(beforeInsights.status, 400);
        const beforeInsightsBody = await beforeInsights.json();
        assert.equal(beforeInsightsBody.error, 'Gemini API key is not configured.');

        // 2. Saving geminiApiKey via PUT /api/secrets/geminiApiKey stores it server-side and returns masked previews.
        const put = await req('/api/secrets/geminiApiKey', { method: 'PUT', body: JSON.stringify({ value: 'super-secret-key-123' }) });
        assert.equal(put.status, 200);

        const list = await req('/api/secrets').then(r => r.json());
        assert.equal(list.configured.geminiApiKey.set, true);
        assert.equal(list.configured.geminiApiKey.preview, 'sup••••123');
        assert.ok(!JSON.stringify(list).includes('super-secret-key-123'), 'raw secret must never be returned');

        // 3. With the secret stored, AI routes pass the missing-key guard (unlocking Gemini routes).
        const afterTest = await req('/api/ai/test-connection', {
            method: 'POST',
            body: JSON.stringify({ aiSettings: geminiSettings }),
        }).then(r => r.json());
        assert.notEqual(
            afterTest.message,
            'Gemini API key is not configured.',
            'stored secret must unlock /api/ai/test-connection'
        );

        const afterInsights = await req('/api/ai/insights', {
            method: 'POST',
            body: JSON.stringify({
                aiSettings: geminiSettings,
                businessSnapshot: { period: 'last7' },
            }),
        });
        assert.notEqual(afterInsights.status, 400, 'stored secret must unlock /api/ai/insights past key check');

        // 4. Clearing the secret via empty value removes it and locks AI routes again.
        const clear = await req('/api/secrets/geminiApiKey', { method: 'PUT', body: JSON.stringify({ value: '' }) });
        assert.equal(clear.status, 200);
        const listAfterClear = await req('/api/secrets').then(r => r.json());
        assert.equal(listAfterClear.configured.geminiApiKey.set, false);
        assert.equal(listAfterClear.configured.geminiApiKey.preview, null);

        const clearedTest = await req('/api/ai/test-connection', {
            method: 'POST',
            body: JSON.stringify({ aiSettings: geminiSettings }),
        }).then(r => r.json());
        assert.equal(clearedTest.ok, false);
        assert.equal(clearedTest.message, 'Gemini API key is not configured.');

        // 5. Attempting to store geminiApiKey inside shared config (via PUT and import) strips it
        //    so non-admin staff cannot read plaintext keys via GET /api/data or GET /api/data/config.
        const currentConfigRes = await req('/api/data/config');
        const currentVersion = currentConfigRes.status === 200
            ? ((await currentConfigRes.json()) as { version: number }).version
            : 0;
        const configWithKey = {
            firms: [],
            preferences: {
                aiSettings: {
                    ...geminiSettings,
                    geminiApiKey: 'leaked-put-key-999',
                },
            },
        };
        const putConfig = await req('/api/data/config', {
            method: 'PUT',
            body: JSON.stringify({
                value: configWithKey,
                version: currentVersion,
            }),
        });
        assert.equal(putConfig.status, 200);

        const staffLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        assert.equal(staffLogin.status, 200, 'seeded staff login must work');
        const staffRotated = await fetch(`${BASE}/api/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${((await staffLogin.json()) as { token: string }).token}`,
            },
            body: JSON.stringify({ currentPassword: 'staff123', newPassword: 'StaffStressPassword!1' }),
        });
        assert.equal(staffRotated.status, 200);
        const staffToken = ((await staffRotated.json()) as { token: string }).token;
        const staffHeaders = { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' };

        // Staff cannot access admin-only /api/secrets.
        const staffSecrets = await fetch(`${BASE}/api/secrets`, { headers: staffHeaders });
        assert.equal(staffSecrets.status, 403);

        // Staff reads of GET /api/data/config and GET /api/data must never contain geminiApiKey.
        const staffConfig = await fetch(`${BASE}/api/data/config`, { headers: staffHeaders }).then(r => r.json());
        assert.equal(staffConfig.data.preferences.aiSettings.geminiApiKey, undefined);
        assert.ok(!JSON.stringify(staffConfig).includes('leaked-put-key-999'));

        const staffAll = await fetch(`${BASE}/api/data`, { headers: staffHeaders }).then(r => r.json());
        assert.equal(staffAll.config.preferences.aiSettings.geminiApiKey, undefined);
        assert.ok(!JSON.stringify(staffAll).includes('leaked-put-key-999'));

        // Bulk import also strips geminiApiKey from config.
        const importRes = await req('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({
                config: {
                    firms: [],
                    preferences: {
                        aiSettings: {
                            ...geminiSettings,
                            geminiApiKey: 'leaked-import-key-888',
                        },
                    },
                },
                expectedVersions: { config: ((await putConfig.json()) as { version: number }).version },
            }),
        });
        assert.equal(importRes.status, 200);

        const staffConfigAfterImport = await fetch(`${BASE}/api/data/config`, { headers: staffHeaders }).then(r => r.json());
        assert.equal(staffConfigAfterImport.data.preferences.aiSettings.geminiApiKey, undefined);
        assert.ok(!JSON.stringify(staffConfigAfterImport).includes('leaked-import-key-888'));

        const staffAllAfterImport = await fetch(`${BASE}/api/data`, { headers: staffHeaders }).then(r => r.json());
        assert.equal(staffAllAfterImport.config.preferences.aiSettings.geminiApiKey, undefined);
        assert.ok(!JSON.stringify(staffAllAfterImport).includes('leaked-import-key-888'));
    });

    it('reset requires explicit confirmation token; snapshot survives', async () => {
        const noToken = await req('/api/data/reset', { method: 'POST', body: JSON.stringify({}) });
        assert.equal(noToken.status, 400);

        const withToken = await req('/api/data/reset', { method: 'POST', body: JSON.stringify({ confirmText: 'RESET' }) });
        assert.equal(withToken.status, 200);
        const { snapshotKey } = await withToken.json();
        assert.match(snapshotKey, /^_snapshot_/);

        // Audit log survived the reset (append-only table).
        const list = await req('/api/audit?limit=1').then(r => r.json());
        assert.equal(list.entries[0]!.action, 'DATA_RESET');
    });
});

describe('stress: brute-force protection (run LAST — saturates limiter)', () => {
    it('login flood hits 429 and blocks even VALID credentials', async () => {
        const statuses: number[] = [];
        for (let i = 0; i < 25; i++) {
            const res = await fetch(`${BASE}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
            });
            statuses.push(res.status);
        }
        assert.ok(statuses.includes(429), 'limiter must engage');

        const valid = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'AdminStressPassword!1' }),
        });
        assert.equal(valid.status, 429, 'even correct creds are throttled once saturated');
    });
});
