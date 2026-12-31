/**
 * Security tests for:
 * 1. Secret isolation out of SQLite (migration of legacy `_secrets` + zero rows in DB & backups)
 * 2. EncryptedFileSecretStore (`DATA_DIR/secrets.enc`, AES-256-GCM, 0o600) & KeychainSecretStore bridge + fallback
 * 3. Directory (`0o700`) and file (`0o600`) permissions on DATA_DIR, BACKUP_DIR, bsms.sqlite, and backups
 * 4. Backup endpoint returning filename only (no absolute path leak)
 * 5. SSRF allowlist & redirect protections for GSP, Semantic Layer, and Ollama URLs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';

import {
    isPrivateOrReservedIp,
    isLoopbackHost,
    validateGspUrl,
    validateOllamaBaseUrl,
    UrlValidationError,
} from '../server/security/urlValidation.ts';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-sec-'));
const UNIT_DATA_DIR = path.join(TMP_DIR, 'unit-data');
const UNIT_DB_PATH = path.join(UNIT_DATA_DIR, 'bsms.sqlite');

process.env.BSMS_DATA_DIR = UNIT_DATA_DIR;
process.env.DATABASE_PATH = UNIT_DB_PATH;
process.env.BSMS_SECRETS_KEY = 'a'.repeat(64);

const { initDb, setData, createDb, backupDatabase, BACKUP_DIR, closeDb } = await import('../server/db.ts');
const {
    EncryptedFileSecretStore,
    KeychainSecretStore,
    initSecretStore,
    migrateLegacySecretsFromDb,
    setSecretStoreForTesting,
} = await import('../server/services/secretStore.ts');

after(() => {
    try { closeDb(); } catch { /* ignore */ }
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('SSRF URL validation', () => {
    it('classifies private, loopback, link-local, and public IPs accurately', () => {
        for (const priv of [
            '127.0.0.1',
            '10.0.0.1',
            '172.16.0.1',
            '172.31.255.254',
            '192.168.1.10',
            '169.254.169.254',
            '100.64.0.1',
            '0.0.0.0',
            '224.0.0.1',
            '::1',
            'fc00::1',
            'fd12:3456::1',
            'fe80::1',
            '::ffff:127.0.0.1',
            '::ffff:169.254.169.254',
            '::ffff:7f00:1',
        ]) {
            assert.equal(isPrivateOrReservedIp(priv), true, `expected ${priv} to be private/reserved`);
        }

        for (const pub of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
            assert.equal(isPrivateOrReservedIp(pub), false, `expected ${pub} to be public`);
        }
    });

    it('detects loopback hostnames', () => {
        assert.equal(isLoopbackHost('localhost'), true);
        assert.equal(isLoopbackHost('127.0.0.1'), true);
        assert.equal(isLoopbackHost('127.0.0.42'), true);
        assert.equal(isLoopbackHost('::1'), true);
        assert.equal(isLoopbackHost('[::1]'), true);
        assert.equal(isLoopbackHost('192.168.1.1'), false);
        assert.equal(isLoopbackHost('169.254.169.254'), false);
        assert.equal(isLoopbackHost('example.com'), false);
    });

    it('validateGspUrl enforces HTTPS, allowlist, and public IP DNS resolution', async () => {
        const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
        const privateDns = async () => [{ address: '169.254.169.254', family: 4 }];

        // Valid HTTPS + allowlisted + public IP
        const ok = await validateGspUrl('https://gsp.example.com/v1', {
            allowedHosts: ['gsp.example.com'],
            resolveDns: publicDns,
        });
        assert.equal(ok.url.origin, 'https://gsp.example.com');

        // Reject HTTP
        await assert.rejects(
            () => validateGspUrl('http://gsp.example.com/v1', { allowedHosts: ['gsp.example.com'], resolveDns: publicDns }),
            UrlValidationError,
        );

        // Reject host outside allowlist
        await assert.rejects(
            () => validateGspUrl('https://evil.example.com/v1', { allowedHosts: ['gsp.example.com'], resolveDns: publicDns }),
            UrlValidationError,
        );

        // Reject empty allowlist
        await assert.rejects(
            () => validateGspUrl('https://gsp.example.com/v1', { allowedHosts: [], resolveDns: publicDns }),
            UrlValidationError,
        );

        // Reject DNS resolving to private/link-local IP
        await assert.rejects(
            () => validateGspUrl('https://gsp.example.com/v1', { allowedHosts: ['gsp.example.com'], resolveDns: privateDns }),
            UrlValidationError,
        );

        // Reject embedded credentials
        await assert.rejects(
            () => validateGspUrl('https://user:pass@gsp.example.com/v1', { allowedHosts: ['gsp.example.com'], resolveDns: publicDns }),
            UrlValidationError,
        );
    });

    it('validateOllamaBaseUrl restricts to loopback or OLLAMA_ALLOWED_HOSTS', async () => {
        assert.equal(await validateOllamaBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
        assert.equal(await validateOllamaBaseUrl('http://localhost:11434'), 'http://localhost:11434');
        assert.equal(await validateOllamaBaseUrl('http://[::1]:11434'), 'http://[::1]:11434');

        // Non-loopback rejected when not allowlisted
        await assert.rejects(
            () => validateOllamaBaseUrl('http://169.254.169.254/latest/meta-data', { allowedHosts: [] }),
            UrlValidationError,
        );
        await assert.rejects(
            () => validateOllamaBaseUrl('http://192.168.1.50:11434', { allowedHosts: [] }),
            UrlValidationError,
        );
        await assert.rejects(
            () => validateOllamaBaseUrl('https://evil.example.com:11434', { allowedHosts: [] }),
            UrlValidationError,
        );

        // Explicitly allowlisted origin or host passes
        assert.equal(
            await validateOllamaBaseUrl('http://192.168.1.50:11434', { allowedHosts: ['http://192.168.1.50:11434'] }),
            'http://192.168.1.50:11434',
        );
    });
});

describe('SecretStore backends, permissions, and legacy migration', () => {
    it('enforces 0o700 on DATA_DIR/BACKUP_DIR and 0o600 on bsms.sqlite, backups, and secrets.enc', async () => {
        initDb();

        // Seed a legacy `_secrets` row into SQLite `app_data`
        setData('_secrets', {
            geminiApiKey: 'legacy-gemini-secret-xyz',
            eInvoiceApiKey: 'legacy-gsp-key-999',
        });

        const store = new EncryptedFileSecretStore({
            dataDir: UNIT_DATA_DIR,
            secretsKey: 'a'.repeat(64),
        });
        const migrated = await migrateLegacySecretsFromDb(store);
        assert.equal(migrated, true);

        // Migrated secrets are readable via SecretStore
        assert.equal(await store.get('geminiApiKey'), 'legacy-gemini-secret-xyz');
        assert.equal(await store.get('eInvoiceApiKey'), 'legacy-gsp-key-999');

        // Plaintext secret does NOT appear in secrets.enc
        const encContents = fs.readFileSync(store.getFilePath(), 'utf8');
        assert.ok(!encContents.includes('legacy-gemini-secret-xyz'), 'secrets.enc must be encrypted');
        assert.ok(!encContents.includes('legacy-gsp-key-999'), 'secrets.enc must be encrypted');

        // SQLite `app_data` has ZERO `_secrets` rows
        const rawDb = new Database(UNIT_DB_PATH, { readonly: true });
        const dbRows = rawDb.prepare("SELECT key FROM app_data WHERE key = '_secrets'").all();
        rawDb.close();
        assert.equal(dbRows.length, 0, 'bsms.sqlite must contain zero _secrets rows after migration');

        // Backup file also has ZERO `_secrets` rows and mode 0o600
        const backupPath = await backupDatabase('sec-test');
        const backupDb = new Database(backupPath, { readonly: true });
        const backupRows = backupDb.prepare("SELECT key FROM app_data WHERE key = '_secrets'").all();
        backupDb.close();
        assert.equal(backupRows.length, 0, 'backup file must contain zero _secrets rows');

        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(UNIT_DATA_DIR).mode & 0o777, 0o700, 'DATA_DIR mode must be 0o700');
            assert.equal(fs.statSync(BACKUP_DIR).mode & 0o777, 0o700, 'BACKUP_DIR mode must be 0o700');
            assert.equal(fs.statSync(UNIT_DB_PATH).mode & 0o777, 0o600, 'bsms.sqlite mode must be 0o600');
            assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600, 'backup file mode must be 0o600');
            assert.equal(fs.statSync(store.getFilePath()).mode & 0o777, 0o600, 'secrets.enc mode must be 0o600');
        }

        // secrets.enc is outside BACKUP_DIR
        assert.equal(fs.existsSync(path.join(BACKUP_DIR, 'secrets.enc')), false);
    });

    it('leaves no trace of any credential or login session in backups, even without migration', async () => {
        const dir = path.join(TMP_DIR, 'scrub');
        const db = createDb({ dataDir: dir });
        db.init();
        db.seedUsersIfEmpty();
        const config = { firms: [], preferences: { aiSettings: { provider: 'gemini', geminiApiKey: 'leak-config-key' } } };
        db.setData('_secrets', { eInvoiceApiKey: 'leak-gsp-key' });
        db.setData('config', config);
        db.setData('_snapshot_2025-01-01T00:00:00.000Z_abcd', { reason: 'old', data: { config } });
        const nowIso = new Date().toISOString();
        db.createSession({
            tokenHash: 'leak-session-hash', userId: db.listUsers()[0]!.id, scope: 'full',
            createdAt: nowIso, lastActiveAt: nowIso, expiresAt: '2999-01-01T00:00:00.000Z',
        });

        const bytes = fs.readFileSync(await db.backupDatabase('scrub')).toString('latin1');
        for (const leak of ['leak-gsp-key', 'leak-config-key', 'leak-session-hash']) {
            assert.ok(!bytes.includes(leak), `${leak} must not survive in the backup file`);
        }
        assert.ok(db.getSessionByTokenHash('leak-session-hash'), 'the live database keeps its sessions');

        // Migration moves the config key to the store and erases it from the live file.
        const store = new EncryptedFileSecretStore({ dataDir: dir, secretsKey: 'k' });
        assert.equal(await migrateLegacySecretsFromDb(store, db), true);
        assert.equal(await store.get('geminiApiKey'), 'leak-config-key');
        assert.equal(await store.get('eInvoiceApiKey'), 'leak-gsp-key');
        assert.equal(await migrateLegacySecretsFromDb(store, db), false);
        const live = fs.readFileSync(db.dbPath).toString('latin1');
        assert.ok(!live.includes('leak-config-key') && !live.includes('leak-gsp-key'));
        db.close();
    });

    it('desktop fallback encrypts with a random per-installation key', async () => {
        const prevKey = process.env.BSMS_SECRETS_KEY;
        delete process.env.BSMS_SECRETS_KEY;
        try {
            const [a, b] = ['desk-a', 'desk-b'].map(name =>
                new EncryptedFileSecretStore({ dataDir: path.join(TMP_DIR, name), desktopFallback: true }));
            await a!.set('geminiApiKey', 'desktop-secret');
            await b!.set('geminiApiKey', 'other');
            assert.equal(await a!.get('geminiApiKey'), 'desktop-secret');
            fs.copyFileSync(a!.getFilePath(), b!.getFilePath());
            await assert.rejects(() => b!.get('geminiApiKey'));
        } finally {
            process.env.BSMS_SECRETS_KEY = prevKey;
        }
    });

    it('KeychainSecretStore round-trips via authenticated loopback bridge without writing secrets.enc', async () => {
        const mem = new Map<string, string>();
        const token = 'test-bridge-token-0123456789abcdef';

        const server = http.createServer((req, res) => {
            if (req.headers.authorization !== `Bearer ${token}`) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }
            if (req.method === 'GET' && req.url === '/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            if (req.method === 'GET' && req.url === '/secrets') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ secrets: Object.fromEntries(mem) }));
                return;
            }
            if (req.url?.startsWith('/secrets/')) {
                const name = decodeURIComponent(req.url.slice('/secrets/'.length));
                if (req.method === 'GET') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ value: mem.get(name) ?? null }));
                    return;
                }
                if (req.method === 'PUT') {
                    let body = '';
                    req.on('data', chunk => { body += chunk; });
                    req.on('end', () => {
                        const parsed = JSON.parse(body) as { value: string };
                        mem.set(name, parsed.value);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                    });
                    return;
                }
                if (req.method === 'DELETE') {
                    mem.delete(name);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address() as { port: number };
        const bridgeUrl = `http://127.0.0.1:${addr.port}`;

        try {
            const store = new KeychainSecretStore(bridgeUrl, token);
            assert.equal(await store.isHealthy(), true);
            await store.set('geminiApiKey', 'kc-gemini-key');
            await store.set('eInvoiceApiKey', 'kc-gsp-key');
            await store.set('eInvoiceGspUrl', 'https://gsp.example.com');

            assert.equal(await store.get('geminiApiKey'), 'kc-gemini-key');
            assert.equal(await store.get('eInvoiceApiKey'), 'kc-gsp-key');
            assert.equal(await store.get('eInvoiceGspUrl'), 'https://gsp.example.com');
            assert.deepEqual(await store.getAll(), {
                geminiApiKey: 'kc-gemini-key',
                eInvoiceApiKey: 'kc-gsp-key',
                eInvoiceGspUrl: 'https://gsp.example.com',
            });

            await store.delete('eInvoiceApiKey');
            assert.equal(await store.get('eInvoiceApiKey'), undefined);
        } finally {
            server.close();
        }
    });

    it('falls back cleanly to encrypted-file store in desktop mode when OS keychain is unavailable', async () => {
        const prevDesktop = process.env.BSMS_DESKTOP_MANAGED;
        const prevUrl = process.env.BSMS_KEYCHAIN_URL;
        const prevToken = process.env.BSMS_KEYCHAIN_TOKEN;
        try {
            process.env.BSMS_DESKTOP_MANAGED = 'true';
            delete process.env.BSMS_KEYCHAIN_URL;
            delete process.env.BSMS_KEYCHAIN_TOKEN;

            const store = await initSecretStore();
            assert.equal(store.backend, 'encrypted-file');
        } finally {
            setSecretStoreForTesting(null);
            if (prevDesktop === undefined) delete process.env.BSMS_DESKTOP_MANAGED;
            else process.env.BSMS_DESKTOP_MANAGED = prevDesktop;
            if (prevUrl === undefined) delete process.env.BSMS_KEYCHAIN_URL;
            else process.env.BSMS_KEYCHAIN_URL = prevUrl;
            if (prevToken === undefined) delete process.env.BSMS_KEYCHAIN_TOKEN;
            else process.env.BSMS_KEYCHAIN_TOKEN = prevToken;
        }
    });
});

describe('live server security endpoints', () => {
    const LIVE_PORT = String(5300 + Math.floor(Math.random() * 80));
    const LIVE_BASE = `http://127.0.0.1:${LIVE_PORT}`;
    const LIVE_DIR = path.join(TMP_DIR, 'live-server');
    const LIVE_DB = path.join(LIVE_DIR, 'bsms.sqlite');
    let child: ReturnType<typeof spawn> | null = null;
    let adminToken = '';

    before(async () => {
        if (!fs.existsSync('dist-server/index.cjs')) {
            throw new Error('dist-server/index.cjs not found — run `bun run build:server` before tests');
        }
        fs.mkdirSync(LIVE_DIR, { recursive: true });

        // Pre-seed a legacy SQLite DB with a `_secrets` row containing a disallowed GSP URL
        const seedDb = new Database(LIVE_DB);
        seedDb.exec(`
            CREATE TABLE IF NOT EXISTS app_data (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL
            );
        `);
        seedDb.prepare(`INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, 1, ?)`)
            .run('_secrets', JSON.stringify({
                eInvoiceApiKey: 'test-gsp-key-12345',
                eInvoiceGspUrl: 'http://169.254.169.254/steal',
            }), new Date().toISOString());
        seedDb.close();

        child = spawn(process.execPath, ['dist-server/index.cjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT: LIVE_PORT,
                DATABASE_PATH: LIVE_DB,
                BSMS_DATA_DIR: LIVE_DIR,
                BSMS_SECRETS_KEY: 'b'.repeat(64),
                EINVOICE_GSP_ALLOWED_HOSTS: 'gsp.approved.example',
                OLLAMA_ALLOWED_HOSTS: '',
                BSMS_HTTPS: 'false',
                BSMS_DEV: 'true',
                SEMANTIC_LAYER_AUTO_START: 'false',
                SEMANTIC_LAYER_URL: 'http://127.0.0.1:18999',
            },
            stdio: 'ignore',
        });

        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(`${LIVE_BASE}/api/health`);
                if (res.ok) break;
            } catch { /* waiting */ }
            await new Promise(r => setTimeout(r, 200));
        }

        const login = await fetch(`${LIVE_BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(login.status, 200);
        const rotated = await fetch(`${LIVE_BASE}/api/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${((await login.json()) as { token: string }).token}`,
            },
            body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'SecretsPassword!1' }),
        });
        assert.equal(rotated.status, 200);
        adminToken = ((await rotated.json()) as { token: string }).token;
    });

    after(async () => {
        if (child) {
            await new Promise<void>(resolve => {
                child!.once('exit', resolve);
                child!.kill('SIGTERM');
                setTimeout(() => { try { child!.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 4000);
            });
        }
    });

    function apiFetch(route: string, options: RequestInit = {}): Promise<Response> {
        return fetch(`${LIVE_BASE}${route}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${adminToken}`,
                ...(options.headers as Record<string, string> | undefined),
            },
        });
    }

    it('migrated legacy _secrets out of bsms.sqlite on startup and POST /api/backup returns filename only', async () => {
        const db = new Database(LIVE_DB, { readonly: true });
        const rows = db.prepare("SELECT key FROM app_data WHERE key = '_secrets'").all();
        db.close();
        assert.equal(rows.length, 0);

        const res = await apiFetch('/api/backup', { method: 'POST' });
        assert.equal(res.status, 201);
        const body = (await res.json()) as { ok: boolean; file: string };
        assert.equal(body.ok, true);
        assert.ok(!body.file.includes('/'), `backup file must not leak path: ${body.file}`);
        assert.ok(!body.file.includes('\\'), `backup file must not leak path: ${body.file}`);
        assert.match(body.file, /^bsms-.*\.sqlite$/);

        const backupFull = path.join(LIVE_DIR, 'backups', body.file);
        assert.equal(fs.existsSync(backupFull), true);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(backupFull).mode & 0o777, 0o600);
        }
    });

    it('PUT /api/secrets/eInvoiceGspUrl rejects non-HTTPS and non-allowlisted hosts with HTTP 400', async () => {
        const httpRes = await apiFetch('/api/secrets/eInvoiceGspUrl', {
            method: 'PUT',
            body: JSON.stringify({ value: 'http://gsp.approved.example/api' }),
        });
        assert.equal(httpRes.status, 400);

        const unallowedRes = await apiFetch('/api/secrets/eInvoiceGspUrl', {
            method: 'PUT',
            body: JSON.stringify({ value: 'https://attacker.example.com/api' }),
        });
        assert.equal(unallowedRes.status, 400);
    });

    it('POST /api/einvoice/generate rejects migrated/stored disallowed GSP URL with HTTP 400', async () => {
        const res = await apiFetch('/api/einvoice/generate', {
            method: 'POST',
            body: JSON.stringify({ transaction: { id: 'T1' } }),
        });
        assert.equal(res.status, 400);
    });

    it('POST /api/ai/semantic-status ignores client-supplied semanticLayerUrl', async () => {
        const res = await apiFetch('/api/ai/semantic-status', {
            method: 'POST',
            body: JSON.stringify({
                aiSettings: {
                    enabled: true,
                    provider: 'ollama',
                    semanticLayerEnabled: true,
                    semanticLayerUrl: 'http://169.254.169.254/latest/meta-data',
                },
            }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as { url: string };
        assert.equal(body.url, 'http://127.0.0.1:18999');
    });

    it('POST /api/ai/ollama-models rejects non-loopback unallowlisted ollamaBaseUrl with HTTP 400', async () => {
        const res = await apiFetch('/api/ai/ollama-models', {
            method: 'POST',
            body: JSON.stringify({
                aiSettings: {
                    enabled: true,
                    provider: 'ollama',
                    ollamaBaseUrl: 'http://169.254.169.254:11434',
                },
            }),
        });
        assert.equal(res.status, 400);
    });
});
