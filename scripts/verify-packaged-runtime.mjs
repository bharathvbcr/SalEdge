#!/usr/bin/env node
/**
 * Verifies the packaged desktop server runtime in an isolated temp directory
 * (completely outside the repository so Node cannot fall back to root
 * node_modules).
 *
 * Usage:
 *   node scripts/verify-packaged-runtime.mjs
 *   node scripts/verify-packaged-runtime.mjs --target x86_64-unknown-linux-gnu
 *   node scripts/verify-packaged-runtime.mjs --node /path/to/saledge-node
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
    let nodeExe = process.execPath;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--node' && argv[i + 1]) {
            nodeExe = path.resolve(argv[++i]);
        } else if (argv[i] === '--target' && argv[i + 1]) {
            const target = argv[++i];
            const isWindows = target.includes('windows');
            nodeExe = path.join(
                repoRoot,
                'src-tauri',
                'binaries',
                `saledge-node-${target}${isWindows ? '.exe' : ''}`
            );
        }
    }
    return { nodeExe };
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

async function waitForHealth(baseUrl, child, logPath, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            const logs = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
            throw new Error(`Packaged server exited early (code ${child.exitCode}):\n${logs}`);
        }
        try {
            const res = await fetch(`${baseUrl}/api/health`);
            if (res.ok) return await res.json();
        } catch {
            // Server still starting
        }
        await new Promise(r => setTimeout(r, 200));
    }
    const logs = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    throw new Error(`Packaged server did not become healthy within ${timeoutMs}ms:\n${logs}`);
}

const { nodeExe } = parseArgs(process.argv.slice(2));
const serverBundle = path.join(repoRoot, 'dist-server', 'index.cjs');
const stagedNodeModules = path.join(repoRoot, 'dist-tauri-runtime', 'node_modules');
const distDir = path.join(repoRoot, 'dist');

assert.ok(fs.existsSync(nodeExe), `Node runtime not found: ${nodeExe}`);
assert.ok(fs.existsSync(serverBundle), `Server bundle not found: ${serverBundle}`);
assert.ok(fs.existsSync(stagedNodeModules), `Staged node_modules not found: ${stagedNodeModules}`);

const stagedPackages = fs.readdirSync(stagedNodeModules).sort();
assert.deepEqual(
    stagedPackages,
    ['better-sqlite3', 'bindings', 'file-uri-to-path'],
    `Expected only better-sqlite3 runtime packages in staged node_modules, got: ${stagedPackages.join(', ')}`
);
assert.ok(
    fs.existsSync(path.join(stagedNodeModules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')),
    'Missing compiled better_sqlite3.node in staged node_modules'
);

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-packaged-verify-'));
const appDir = path.join(sandboxRoot, 'app');
const dataDir = path.join(sandboxRoot, 'data');
const logPath = path.join(sandboxRoot, 'server.log');
fs.mkdirSync(path.join(appDir, 'dist-server'), { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

fs.copyFileSync(serverBundle, path.join(appDir, 'dist-server', 'index.cjs'));
fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(appDir, 'package.json'));
fs.cpSync(stagedNodeModules, path.join(appDir, 'node_modules'), { recursive: true });
if (fs.existsSync(distDir)) {
    fs.cpSync(distDir, path.join(appDir, 'dist'), { recursive: true });
}

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const logFd = fs.openSync(logPath, 'a');
let child = null;

try {
    child = spawn(nodeExe, [path.join('dist-server', 'index.cjs')], {
        cwd: appDir,
        env: {
            ...process.env,
            PORT: String(port),
            BSMS_HTTPS: 'false',
            BSMS_DESKTOP_MANAGED: 'true',
            BSMS_DATA_DIR: dataDir,
            DATABASE_PATH: path.join(dataDir, 'bsms.sqlite'),
            SEMANTIC_LAYER_AUTO_START: 'false',
        },
        // The desktop-managed server shuts down when stdin closes, so hold it open.
        stdio: ['pipe', logFd, logFd],
    });

    const health = await waitForHealth(baseUrl, child, logPath);
    assert.equal(health.status, 'ok');
    assert.equal(health.storage, 'sqlite');

    if (fs.existsSync(path.join(appDir, 'dist', 'index.html'))) {
        const rootRes = await fetch(`${baseUrl}/`);
        assert.equal(rootRes.status, 200, 'Built frontend index.html must be served');
        const html = await rootRes.text();
        assert.ok(html.toLowerCase().includes('<!doctype html'), 'Root route should return HTML');
    }

    // Exercise bcryptjs + jsonwebtoken + SQLite user table using the local sandbox's seeded account
    const seededUser = process.env.SALEDGE_VERIFY_USER ?? 'admin';
    const seededPass = process.env.SALEDGE_VERIFY_PASS ?? `${seededUser}123`;
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: seededUser, password: seededPass }),
    });
    assert.equal(loginRes.status, 200, 'Seeded admin login must succeed');
    const { token } = await loginRes.json();
    assert.ok(typeof token === 'string' && token.length > 20, 'Login must return a JWT');

    // Exercise JWT verification
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200, 'JWT verification on /api/auth/me must succeed');
    const me = await meRes.json();
    assert.equal(me.user?.username, 'admin');

    // The seeded password must be replaced before the server accepts any business request
    const changeRes = await fetch(`${baseUrl}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword: seededPass, newPassword: randomBytes(18).toString('base64url') }),
    });
    assert.equal(changeRes.status, 200, 'First-login password change must succeed');
    const { token: sessionToken } = await changeRes.json();

    // Exercise SQLite read/write round-trip
    const payload = { ok: true, checkedAt: new Date().toISOString() };
    const putRes = await fetch(`${baseUrl}/api/data/config`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ value: payload, version: 0 }),
    });
    assert.equal(putRes.status, 200, 'SQLite PUT /api/data/config must succeed');

    const getRes = await fetch(`${baseUrl}/api/data/config`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(getRes.status, 200, 'SQLite GET /api/data/config must succeed');
    const stored = await getRes.json();
    assert.deepEqual(stored.data, payload);

    console.log(
        `Verified packaged runtime with ${path.basename(nodeExe)}: ` +
        'health=sqlite, login+JWT=ok, sqlite read/write=ok'
    );
} finally {
    if (child && child.exitCode === null) {
        await new Promise(resolve => {
            child.once('exit', resolve);
            child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
            setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* already exited */ }
                resolve();
            }, 5000);
        });
    }
    try { fs.closeSync(logFd); } catch { /* already closed */ }
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
}
