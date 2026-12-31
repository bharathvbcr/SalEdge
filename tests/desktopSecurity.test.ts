import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getLanAddresses } from '../server/networkInfo.ts';

interface StartedServer {
    port: number;
    baseUrl: string;
    child: ChildProcess;
    tmpDir: string;
    logFd: number;
    logPath: string;
}

function getFreeLoopbackPort(): Promise<number> {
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

async function waitForHealth(baseUrl: string, child: ChildProcess, logPath: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            const logs = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
            throw new Error(`Server exited with code ${child.exitCode} before becoming healthy:\n${logs}`);
        }
        try {
            const res = await fetch(`${baseUrl}/api/health`);
            if (res.ok) return;
        } catch {
            // Still starting up
        }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

async function startTestServer(extraEnv: Record<string, string | undefined>): Promise<StartedServer> {
    if (!fs.existsSync('dist-server/index.cjs')) {
        throw new Error('dist-server/index.cjs not found — run `bun run build:server` before tests');
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-desktop-sec-'));
    const logPath = path.join(tmpDir, 'server.log');
    const logFd = fs.openSync(logPath, 'a');
    const port = await getFreeLoopbackPort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const env: Record<string, string | undefined> = {
        ...process.env,
        PORT: String(port),
        DATABASE_PATH: path.join(tmpDir, 'bsms.sqlite'),
        BSMS_DATA_DIR: tmpDir,
        SEMANTIC_LAYER_AUTO_START: 'false',
        ...extraEnv,
    };
    for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
    }

    const child = spawn(process.execPath, ['dist-server/index.cjs'], {
        cwd: process.cwd(),
        env: env as NodeJS.ProcessEnv,
        // Desktop-managed servers shut down when stdin closes, so keep it open.
        stdio: ['pipe', logFd, logFd],
    });

    await waitForHealth(baseUrl, child, logPath);
    return { port, baseUrl, child, tmpDir, logFd, logPath };
}

async function stopTestServer(srv: StartedServer | null): Promise<void> {
    if (!srv) return;
    await new Promise<void>(resolve => {
        if (srv.child.exitCode !== null) {
            resolve();
            return;
        }
        srv.child.once('exit', () => resolve());
        srv.child.kill('SIGTERM');
        setTimeout(() => {
            try { srv.child.kill('SIGKILL'); } catch { /* already gone */ }
            resolve();
        }, 5000);
    });
    try { fs.closeSync(srv.logFd); } catch { /* already closed */ }
    try { fs.rmSync(srv.tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function canConnectTcp(host: string, port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = net.createConnection({ host, port });
        socket.setTimeout(1000);
        socket.once('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.once('error', () => {
            socket.destroy();
            resolve(false);
        });
        socket.once('timeout', () => {
            socket.destroy();
            resolve(false);
        });
    });
}

describe('desktop security: loopback binding, health token, and CSP', () => {
    const expectedToken = 'desktop-launch-token-9f8e7d6c5b4a';
    let desktopServer: StartedServer | null = null;
    let devServer: StartedServer | null = null;

    before(async () => {
        desktopServer = await startTestServer({
            BSMS_HOST: '127.0.0.1',
            BSMS_HTTPS: 'false',
            BSMS_DESKTOP_MANAGED: 'true',
            BSMS_INSTANCE_TOKEN: expectedToken,
            BSMS_DEV: undefined,
        });

        devServer = await startTestServer({
            BSMS_HOST: undefined,
            BSMS_HTTPS: 'false',
            BSMS_DESKTOP_MANAGED: undefined,
            BSMS_INSTANCE_TOKEN: undefined,
            BSMS_DEV: 'true',
        });
    });

    after(async () => {
        await stopTestServer(desktopServer);
        await stopTestServer(devServer);
    });

    it('returns configured BSMS_INSTANCE_TOKEN from /api/health', async () => {
        const res = await fetch(`${desktopServer!.baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const body = await res.json() as Record<string, unknown>;
        assert.equal(body.status, 'ok');
        assert.equal(body.storage, 'sqlite');
        assert.equal(body.port, desktopServer!.port);
        assert.equal(body.instanceToken, expectedToken);
    });

    it('omits instanceToken from /api/health when BSMS_INSTANCE_TOKEN is unset', async () => {
        const res = await fetch(`${devServer!.baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const body = await res.json() as Record<string, unknown>;
        assert.deepEqual(body, {
            status: 'ok',
            storage: 'sqlite',
            port: devServer!.port,
        });
        assert.equal('instanceToken' in body, false);
    });

    it('binds only to loopback when BSMS_HOST=127.0.0.1 and omits LAN URLs in /api/network-info and logs', async () => {
        assert.equal(await canConnectTcp('127.0.0.1', desktopServer!.port), true);

        const lanIps = getLanAddresses();
        for (const lanIp of lanIps) {
            assert.equal(
                await canConnectTcp(lanIp, desktopServer!.port),
                false,
                `desktop plain HTTP server must not accept connections on LAN IP ${lanIp}`,
            );
        }

        const login = await fetch(`${desktopServer!.baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(login.status, 200);
        const { token: seededToken } = await login.json() as { token: string };
        // Seeded credentials must be rotated before any other endpoint answers.
        const change = await fetch(`${desktopServer!.baseUrl}/api/auth/change-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${seededToken}` },
            body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'admin123-Rotated!1' }),
        });
        assert.equal(change.status, 200);
        const { token } = await change.json() as { token: string };

        const netRes = await fetch(`${desktopServer!.baseUrl}/api/network-info`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(netRes.status, 200);
        const netInfo = await netRes.json() as { lanHosts: string[]; protocol: string; httpsAvailable: boolean };
        assert.deepEqual(netInfo.lanHosts, []);
        assert.equal(netInfo.protocol, 'http');
        assert.equal(netInfo.httpsAvailable, false);

        const logs = fs.readFileSync(desktopServer!.logPath, 'utf8');
        assert.ok(logs.includes(`http://127.0.0.1:${desktopServer!.port}`), 'startup log should show loopback URL');
        assert.ok(!logs.includes('Mobile companion'), 'loopback startup should omit LAN mobile companion banner');
    });

    it('sets Content-Security-Policy without unsafe-inline in script-src while keeping it in style-src', async () => {
        const res = await fetch(`${desktopServer!.baseUrl}/api/health`);
        const csp = res.headers.get('content-security-policy');
        assert.ok(csp, 'Content-Security-Policy header must be present');

        const directives = csp.split(';').map(d => d.trim());
        const scriptSrc = directives.find(d => d.startsWith('script-src '));
        const styleSrc = directives.find(d => d.startsWith('style-src '));

        assert.equal(scriptSrc, "script-src 'self'");
        assert.ok(styleSrc?.includes("'unsafe-inline'"), 'style-src must keep unsafe-inline for existing styles');
    });

    it('hardens Tauri CSP and drops unused aistudiocdn.com importmap from index.html', () => {
        const tauriConf = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8')) as {
            app: { security: { csp: string } };
        };
        const tauriCsp = tauriConf.app.security.csp;
        const directives = tauriCsp.split(';').map(d => d.trim());
        const scriptSrc = directives.find(d => d.startsWith('script-src '));
        const styleSrc = directives.find(d => d.startsWith('style-src '));

        assert.equal(scriptSrc, "script-src 'self'");
        assert.ok(styleSrc?.includes("'unsafe-inline'"), 'Tauri style-src must keep unsafe-inline');
        assert.ok(!tauriCsp.includes('aistudiocdn.com'), 'Tauri CSP must not reference aistudiocdn.com');

        const indexHtml = fs.readFileSync('index.html', 'utf8');
        assert.ok(!indexHtml.includes('importmap'), 'index.html must not contain inline importmap');
        assert.ok(!indexHtml.includes('aistudiocdn.com'), 'index.html must not reference aistudiocdn.com');
    });
});
