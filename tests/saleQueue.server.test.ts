/**
 * LIVE-SERVER SALE QUEUE & SSE INTEGRATION SUITE
 *
 * Boots dist-server/index.mjs on an ephemeral port against an isolated temp DB
 * with a short claim TTL to verify:
 *  - JWT authentication on all /api/sale-queue endpoints and SSE stream
 *  - Concurrent multi-staff scanning without overwrites
 *  - Duplicate serial / inventory ID rejection (409)
 *  - Live SSE snapshots & mutation broadcasts
 *  - Atomic claim locking (concurrent claims award only ONE winner)
 *  - Release on cancel, finalize on complete, and automatic stale-claim expiry
 *  - Clean SSE connection closure on SIGTERM shutdown
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const PORT = String(4700 + Math.floor(Math.random() * 100));
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-salequeue-'));
const SERVER_LOG = `${TMP_ROOT}/server.log`;

let child: ReturnType<typeof spawn> | null = null;
let spawnError: Error | null = null;
let serverLogFd: number | null = null;
let adminToken = '';
let staffToken = '';

function apiReq(urlPath: string, token: string | null, options: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${urlPath}`, { ...options, headers });
}

interface SseMessage {
    event: string;
    data: Record<string, unknown>;
}

class SseClient {
    private controller = new AbortController();
    private queue: SseMessage[] = [];
    private waiters: ((msg: SseMessage) => void)[] = [];
    public closed = false;
    public closedPromise: Promise<void>;
    private resolveClosed!: () => void;

    constructor(token: string) {
        this.closedPromise = new Promise(resolve => { this.resolveClosed = resolve; });
        void this.start(token);
    }

    private async start(token: string) {
        try {
            const res = await fetch(`${BASE}/api/sale-queue/events`, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: 'text/event-stream',
                },
                signal: this.controller.signal,
            });
            if (!res.ok || !res.body) {
                this.closed = true;
                this.resolveClosed();
                return;
            }
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
                let sep = buffer.indexOf('\n\n');
                while (sep !== -1) {
                    const block = buffer.slice(0, sep);
                    buffer = buffer.slice(sep + 2);
                    this.handleBlock(block);
                    sep = buffer.indexOf('\n\n');
                }
            }
        } catch {
            // Aborted or closed by server
        } finally {
            this.closed = true;
            this.resolveClosed();
        }
    }

    private handleBlock(block: string) {
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length === 0) return;
        const msg: SseMessage = { event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> };
        const waiter = this.waiters.shift();
        if (waiter) waiter(msg);
        else this.queue.push(msg);
    }

    async nextEvent(predicate?: (msg: SseMessage) => boolean, timeoutMs = 5000): Promise<SseMessage> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            while (this.queue.length > 0) {
                const msg = this.queue.shift()!;
                if (!predicate || predicate(msg)) return msg;
            }
            const remaining = Math.max(10, deadline - Date.now());
            const msg = await new Promise<SseMessage | null>(resolve => {
                const timer = setTimeout(() => {
                    const idx = this.waiters.indexOf(onMsg);
                    if (idx !== -1) this.waiters.splice(idx, 1);
                    resolve(null);
                }, remaining);
                const onMsg = (m: SseMessage) => {
                    clearTimeout(timer);
                    resolve(m);
                };
                this.waiters.push(onMsg);
            });
            if (!msg) break;
            if (!predicate || predicate(msg)) return msg;
        }
        throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
    }

    close() {
        this.controller.abort();
    }
}

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child && child.exitCode !== null) {
            throw new Error(`Server exited (${child.exitCode}) before healthy — see ${SERVER_LOG}`);
        }
        try {
            const res = await fetch(`${BASE}/api/health`);
            if (res.ok) return;
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Server did not become healthy on ${PORT}`);
}

before(async () => {
    if (!fs.existsSync('dist-server/index.mjs')) {
        throw new Error('dist-server/index.mjs not found — run `npm run build:server` before tests');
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
            SALE_QUEUE_CLAIM_TTL_MS: '600',
        },
        stdio: ['ignore', logFd, logFd],
    });
    child.on('error', err => { spawnError = err; });
    await waitForHealth();

    const adminLogin = await apiReq('/api/auth/login', null, {
        method: 'POST',
        body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(adminLogin.status, 200);
    adminToken = ((await adminLogin.json()) as { token: string }).token;

    const staffLogin = await apiReq('/api/auth/login', null, {
        method: 'POST',
        body: JSON.stringify({ username: 'staff', password: 'staff123' }),
    });
    assert.equal(staffLogin.status, 200);
    staffToken = ((await staffLogin.json()) as { token: string }).token;
});

after(async () => {
    if (child && child.exitCode === null) {
        await new Promise<void>(resolve => {
            child!.once('exit', () => resolve());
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

describe('sale-queue API & live SSE stream', () => {
    it('enforces JWT authentication on all queue endpoints and SSE stream', async () => {
        const checks = [
            apiReq('/api/sale-queue', null),
            apiReq('/api/sale-queue/events', null),
            apiReq('/api/sale-queue', null, { method: 'POST', body: '{}' }),
            apiReq('/api/sale-queue', null, { method: 'DELETE' }),
            apiReq('/api/sale-queue/INV-1', null, { method: 'DELETE' }),
            apiReq('/api/sale-queue/claim', null, { method: 'POST', body: '{}' }),
            apiReq('/api/sale-queue/release', null, { method: 'POST', body: '{}' }),
            apiReq('/api/sale-queue/complete', null, { method: 'POST', body: '{}' }),
        ];
        const responses = await Promise.all(checks);
        for (const res of responses) {
            assert.equal(res.status, 401);
        }
    });

    it('streams live updates on concurrent multi-staff scans and rejects duplicates with 409', async () => {
        const sse = new SseClient(adminToken);
        try {
            const snap = await sse.nextEvent(m => m.event === 'snapshot');
            assert.equal(snap.data.pendingCount, 0);

            // Two staff members scan concurrently
            const [r1, r2] = await Promise.all([
                apiReq('/api/sale-queue', adminToken, {
                    method: 'POST',
                    body: JSON.stringify({
                        inventoryItemId: 'INV-CONC-1',
                        firmId: 'SHARED',
                        scannedCode: 'SN-CONC-1',
                        label: 'Exide 150Ah',
                        serialNumber: 'SN-CONC-1',
                    }),
                }),
                apiReq('/api/sale-queue', staffToken, {
                    method: 'POST',
                    body: JSON.stringify({
                        inventoryItemId: 'INV-CONC-2',
                        firmId: 'SHARED',
                        scannedCode: 'SN-CONC-2',
                        label: 'Amaron 120Ah',
                        serialNumber: 'SN-CONC-2',
                    }),
                }),
            ]);
            assert.equal(r1.status, 201);
            assert.equal(r2.status, 201);

            const update = await sse.nextEvent(m => m.event === 'update' && m.data.pendingCount === 2);
            const items = update.data.items as { inventoryItemId: string; scannedByUsername: string }[];
            assert.equal(items.length, 2);
            const byId = new Map(items.map(i => [i.inventoryItemId, i.scannedByUsername]));
            assert.equal(byId.get('INV-CONC-1'), 'admin');
            assert.equal(byId.get('INV-CONC-2'), 'staff');

            // Duplicate serial (case-insensitive) is rejected with 409
            const dup = await apiReq('/api/sale-queue', staffToken, {
                method: 'POST',
                body: JSON.stringify({
                    inventoryItemId: 'INV-CONC-3',
                    firmId: 'SHARED',
                    scannedCode: 'sn-conc-1',
                    label: 'Exide 150Ah',
                    serialNumber: 'sn-conc-1',
                }),
            });
            assert.equal(dup.status, 409);
        } finally {
            sse.close();
        }
    });

    it('awards concurrent claims to only ONE counter, supports cancel release and save complete', async () => {
        const sse = new SseClient(adminToken);
        try {
            await sse.nextEvent(m => m.event === 'snapshot');

            // Two counters click Continue Sale simultaneously
            const [c1Res, c2Res] = await Promise.all([
                apiReq('/api/sale-queue/claim', adminToken, { method: 'POST', body: '{}' }),
                apiReq('/api/sale-queue/claim', staffToken, { method: 'POST', body: '{}' }),
            ]);
            const c1 = (await c1Res.json()) as { claimToken: string; items: unknown[] };
            const c2 = (await c2Res.json()) as { claimToken: string; items: unknown[] };

            const winner = c1.items.length > 0 ? c1 : c2;
            const loser = c1.items.length > 0 ? c2 : c1;
            assert.equal(winner.items.length, 2);
            assert.equal(loser.items.length, 0);
            assert.equal(loser.claimToken, '');

            // SSE broadcasts pendingCount=0, claimedCount=2
            const claimedEv = await sse.nextEvent(m => m.event === 'update' && m.data.action === 'claim');
            assert.equal(claimedEv.data.pendingCount, 0);
            assert.equal(claimedEv.data.claimedCount, 2);

            // Cancel releases items back to pending
            const relRes = await apiReq('/api/sale-queue/release', adminToken, {
                method: 'POST',
                body: JSON.stringify({ claimToken: winner.claimToken }),
            });
            assert.equal(relRes.status, 200);
            const relEv = await sse.nextEvent(m => m.event === 'update' && m.data.action === 'release');
            assert.equal(relEv.data.pendingCount, 2);
            assert.equal(relEv.data.claimedCount, 0);

            // Claim again and complete sale
            const c3Res = await apiReq('/api/sale-queue/claim', adminToken, { method: 'POST', body: '{}' });
            const c3 = (await c3Res.json()) as { claimToken: string; items: unknown[] };
            assert.equal(c3.items.length, 2);

            const compRes = await apiReq('/api/sale-queue/complete', adminToken, {
                method: 'POST',
                body: JSON.stringify({ claimToken: c3.claimToken }),
            });
            assert.equal(compRes.status, 200);
            const compEv = await sse.nextEvent(m => m.event === 'update' && m.data.action === 'complete');
            assert.equal(compEv.data.pendingCount, 0);
            assert.equal(compEv.data.claimedCount, 0);
        } finally {
            sse.close();
        }
    });

    it('drops a queued battery once another counter has sold it', async () => {
        const item = {
            id: 'INV-SOLD', firmId: 'SHARED', productTypeId: 'PT-1', type: 'New', serialNumber: 'SN-SOLD',
            purchaseDate: '2026-01-01', purchasePrice: 100, mrp: 200, stock: 1,
        };
        const seeded = await apiReq('/api/data/inventory', adminToken, { method: 'PUT', body: JSON.stringify({ value: [item] }) });
        assert.equal(seeded.status, 200);
        const queued = await apiReq('/api/sale-queue', staffToken, {
            method: 'POST',
            body: JSON.stringify({ inventoryItemId: 'INV-SOLD', firmId: 'SHARED', scannedCode: 'SN-SOLD', label: 'Exide', serialNumber: 'SN-SOLD' }),
        });
        assert.equal(queued.status, 201);

        const sale = await apiReq('/api/checkout', adminToken, {
            method: 'POST',
            body: JSON.stringify({
                transaction: {
                    firmId: 'FIRM-1', type: 'Sale', date: '2026-05-01T10:00:00.000Z', customerName: 'Walk-in', customerPhone: '',
                    items: [{ id: 'INV-SOLD', name: 'Exide', quantity: 1, price: 200, serialNumbers: 'SN-SOLD', discount: { type: 'fixed', value: 0 } }],
                    subtotal: 200, discount: { type: 'fixed', value: 0 }, taxRegime: 'Regular', taxAmount: 0, total: 200,
                    payments: [{ method: 'Cash', amount: 200 }], status: 'Paid',
                },
            }),
        });
        assert.equal(sale.status, 201);
        const snapshot = (await (await apiReq('/api/sale-queue', staffToken)).json()) as { items: { inventoryItemId: string }[] };
        assert.ok(!snapshot.items.some(i => i.inventoryItemId === 'INV-SOLD'));
    });

    it('automatically expires stale claims and emits an SSE update', async () => {
        const sse = new SseClient(adminToken);
        try {
            await sse.nextEvent(m => m.event === 'snapshot');

            const addRes = await apiReq('/api/sale-queue', staffToken, {
                method: 'POST',
                body: JSON.stringify({
                    inventoryItemId: 'INV-EXPIRE-1',
                    firmId: 'SHARED',
                    scannedCode: 'SN-EXPIRE-1',
                    label: 'Luminous 150Ah',
                    serialNumber: 'SN-EXPIRE-1',
                }),
            });
            assert.equal(addRes.status, 201);

            const claimRes = await apiReq('/api/sale-queue/claim', adminToken, { method: 'POST', body: '{}' });
            assert.equal(claimRes.status, 200);

            // Wait for SALE_QUEUE_CLAIM_TTL_MS=600ms sweeper to release it
            const expiredEv = await sse.nextEvent(
                m => m.event === 'update' && m.data.action === 'claim_expired',
                4000
            );
            assert.equal(expiredEv.data.pendingCount, 1);
            assert.equal(expiredEv.data.claimedCount, 0);

            // Clean up
            const clearRes = await apiReq('/api/sale-queue', adminToken, { method: 'DELETE' });
            assert.equal(clearRes.status, 200);
        } finally {
            sse.close();
        }
    });

    it('closes open SSE connections cleanly on SIGTERM shutdown', async () => {
        const sse = new SseClient(adminToken);
        await sse.nextEvent(m => m.event === 'snapshot');

        const exitCodePromise = new Promise<number | null>(resolve => {
            child!.once('exit', code => resolve(code));
        });
        child!.kill('SIGTERM');

        await Promise.race([
            sse.closedPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream did not close on SIGTERM')), 5000)),
        ]);
        const exitCode = await Promise.race([
            exitCodePromise,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Server did not exit cleanly on SIGTERM')), 5000)),
        ]);
        assert.equal(sse.closed, true);
        assert.equal(exitCode, 0);
    });
});
