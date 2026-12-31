import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

const ADMIN_ROUTES: Array<{ method: string; path: string; body?: unknown }> = [
    { method: 'GET', path: '/api/users' },
    { method: 'POST', path: '/api/users', body: {} },
    { method: 'PATCH', path: '/api/users/1', body: {} },
    { method: 'POST', path: '/api/einvoice/generate', body: {} },
    { method: 'POST', path: '/api/einvoice/ewaybill', body: {} },
    { method: 'PUT', path: '/api/data/expenses', body: { value: [{ id: 1 }] } },
    { method: 'PATCH', path: '/api/data/inventory', body: {} },
    { method: 'POST', path: '/api/commands/stock/add', body: {} },
    { method: 'POST', path: '/api/commands/purchases/add', body: {} },
    { method: 'POST', path: '/api/commands/workflows/reconcile-oem-credit', body: {} },
    { method: 'POST', path: '/api/commands/workflows/restore-snapshot', body: {} },
    { method: 'POST', path: '/api/data/import', body: {} },
    { method: 'POST', path: '/api/data/reset', body: {} },
    { method: 'GET', path: '/api/audit' },
    { method: 'GET', path: '/api/secrets' },
    { method: 'PUT', path: '/api/secrets/geminiApiKey', body: { value: '' } },
    { method: 'POST', path: '/api/backup' },
    { method: 'GET', path: '/api/backup' },
    { method: 'POST', path: '/api/ai/extract-purchase-invoice', body: {} },
    { method: 'POST', path: '/api/ai/insights', body: {} },
    { method: 'POST', path: '/api/ai/test-connection', body: { aiSettings: { enabled: false, provider: 'gemini' } } },
    { method: 'POST', path: '/api/ai/ollama-models', body: {} },
    { method: 'POST', path: '/api/ai/semantic-status', body: {} },
    { method: 'POST', path: '/api/ai/chat', body: {} },
];

const STAFF_ALLOWED_ROUTES: Array<{ method: string; path: string; body?: unknown }> = [
    { method: 'GET', path: '/api/network-info' },
    { method: 'GET', path: '/api/auth/me' },
    { method: 'GET', path: '/api/data' },
    { method: 'POST', path: '/api/audit', body: { action: 'STAFF_ACTION' } },
    { method: 'GET', path: '/api/data/inventory' },
    { method: 'GET', path: '/api/closes' },
    { method: 'GET', path: '/api/sale-queue' },
    { method: 'POST', path: '/api/checkout', body: {} },
    { method: 'POST', path: '/api/ops/customers', body: {} },
    { method: 'POST', path: '/api/commands/workflows/cancel-transaction', body: {} },
];

describe('RBAC and middleware enforcement (in-process API)', () => {
    let app: TestAppHandle;
    let adminToken: string;
    let staffToken: string;

    before(async () => {
        app = await startTestApp({
            allowedOrigins: ['https://trusted.local'],
            aiDeps: {
                clearOllamaModelCache: () => {},
                fetchOllamaModelNames: async () => ['llama3:8b'],
                resolveOllamaModels: async () => ({
                    available: ['llama3:8b'],
                    visionModel: 'llama3:8b',
                    textModel: 'llama3:8b',
                    tierSmall: 'llama3:8b',
                    tierMedium: 'llama3:8b',
                    tierLarge: 'llama3:8b',
                }),
            },
        });
        adminToken = (await app.login('admin', 'admin123')).token;
        staffToken = (await app.login('staff', 'staff123')).token;
    });

    after(async () => {
        await app.close();
    });

    it('exposes /api/health without authentication and sets security headers', async () => {
        const res = await app.request('/api/health');
        assert.equal(res.status, 200);
        assert.equal(res.json.status, 'ok');
        assert.equal(res.json.storage, 'sqlite');
        assert.equal(res.json.port, app.port);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    });

    it('enforces CORS policy for localhost, configured origins, and rejects unknown origins', async () => {
        const local = await app.request('/api/health', { headers: { Origin: 'http://localhost:5173' } });
        assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:5173');

        const allowed = await app.request('/api/health', { headers: { Origin: 'https://trusted.local' } });
        assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://trusted.local');

        const blocked = await app.request('/api/health', { headers: { Origin: 'https://evil.example.com' } });
        assert.equal(blocked.headers.get('access-control-allow-origin'), null);

        const malformed = await app.request('/api/health', { headers: { Origin: 'not-a-valid-url' } });
        assert.equal(malformed.headers.get('access-control-allow-origin'), null);
    });

    it('returns 401 for unauthenticated and invalid-token requests across every adminMiddleware route', async () => {
        for (const route of ADMIN_ROUTES) {
            const unauth = await app.request(route.path, { method: route.method, body: route.body });
            assert.equal(unauth.status, 401, `${route.method} ${route.path} should return 401 without token`);

            const badToken = await app.request(route.path, {
                method: route.method,
                token: 'not-a-valid-token',
                body: route.body,
            });
            assert.equal(badToken.status, 401, `${route.method} ${route.path} should return 401 with invalid token`);
        }
    });

    it('returns 403 for a valid staff session across every adminMiddleware route', async () => {
        for (const route of ADMIN_ROUTES) {
            const res = await app.request(route.path, {
                method: route.method,
                token: staffToken,
                body: route.body,
            });
            assert.equal(res.status, 403, `${route.method} ${route.path} must forbid staff`);
            assert.equal(res.json.error, 'Admin access required');
        }
    });

    it('allows a valid admin session past adminMiddleware on every admin route', async () => {
        for (const route of ADMIN_ROUTES) {
            const res = await app.request(route.path, {
                method: route.method,
                token: adminToken,
                body: route.body,
            });
            assert.notEqual(res.status, 401, `${route.method} ${route.path} should authenticate admin`);
            assert.notEqual(res.status, 403, `${route.method} ${route.path} should authorize admin`);
        }
    });

    it('allows staff on non-admin authenticated routes and rejects unauthenticated requests', async () => {
        for (const route of STAFF_ALLOWED_ROUTES) {
            const unauth = await app.request(route.path, { method: route.method, body: route.body });
            assert.equal(unauth.status, 401, `${route.method} ${route.path} requires auth`);

            const asStaff = await app.request(route.path, {
                method: route.method,
                token: staffToken,
                body: route.body,
            });
            assert.notEqual(asStaff.status, 401, `${route.method} ${route.path} should accept staff token`);
            assert.notEqual(asStaff.status, 403, `${route.method} ${route.path} should not require admin`);
        }
    });

    it('handles data key validation and malformed JSON cleanly', async () => {
        const badKeyGet = await app.request('/api/data/notAllowedKey', { token: staffToken });
        assert.equal(badKeyGet.status, 400);

        const missingKey = await app.request('/api/data/warrantyLogs', { token: staffToken });
        assert.equal(missingKey.status, 404);

        const badKeyPut = await app.request('/api/data/notAllowedKey', {
            method: 'PUT',
            token: adminToken,
            body: { value: [] },
        });
        assert.equal(badKeyPut.status, 400);

        const badJson = await app.request('/api/data/expenses', {
            method: 'PUT',
            token: staffToken,
            rawBody: '{invalid-json',
        });
        assert.equal(badJson.status, 400);
        assert.equal(badJson.json.error, 'Malformed request body');
    });
});
