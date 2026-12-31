import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

const B2B_GSTIN = '27AAAAA0000A1Z5';
const VALID_IRN = 'a'.repeat(64);
const VALID_ACK_NO = '123456789012';
const VALID_EWAY_NO = '123456789012';

describe('e-invoice and e-way-bill GSP proxy (in-process API)', () => {
    let app: TestAppHandle;
    let adminToken: string;
    let staffToken: string;
    let nextFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

    before(async () => {
        nextFetchHandler = async () => new Response(JSON.stringify({}), { status: 200 });
        app = await startTestApp({
            fetchImpl: (input, init) => nextFetchHandler(String(input), init),
        });
        adminToken = (await app.login('admin', 'admin123')).token;
        staffToken = (await app.login('staff', 'staff123')).token;
    });

    after(async () => {
        await app.close();
    });

    it('returns 400 when GSP URL or API key secrets are not configured', async () => {
        const res = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-1', customerGst: B2B_GSTIN } },
        });
        assert.equal(res.status, 400);
        assert.match(res.json.error, /not configured/i);
    });

    it('validates secret management endpoints and masks secret previews', async () => {
        const badName = await app.request('/api/secrets/unknownSecret', {
            method: 'PUT',
            token: adminToken,
            body: { value: 'abc' },
        });
        assert.equal(badName.status, 400);

        const badVal = await app.request('/api/secrets/eInvoiceApiKey', {
            method: 'PUT',
            token: adminToken,
            body: { value: 12345 },
        });
        assert.equal(badVal.status, 400);

        // Short secret (<= 6 chars) masks completely
        await app.request('/api/secrets/eInvoiceApiKey', {
            method: 'PUT',
            token: adminToken,
            body: { value: 'short' },
        });
        const listedShort = await app.request('/api/secrets', { token: adminToken });
        assert.equal(listedShort.json.configured.eInvoiceApiKey.set, true);
        assert.equal(listedShort.json.configured.eInvoiceApiKey.preview, '••••••');

        // Configure full GSP secrets
        await app.request('/api/secrets/eInvoiceApiKey', {
            method: 'PUT',
            token: adminToken,
            body: { value: 'gsp-secret-token-999' },
        });
        await app.request('/api/secrets/eInvoiceGspUrl', {
            method: 'PUT',
            token: adminToken,
            body: { value: 'https://gsp.stub.example/' },
        });

        const listed = await app.request('/api/secrets', { token: adminToken });
        assert.equal(listed.json.configured.eInvoiceApiKey.preview, 'gsp••••999');
        assert.equal(listed.json.configured.eInvoiceGspUrl.set, true);
    });

    it('returns 400 when transaction object is missing', async () => {
        const res = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: {},
        });
        assert.equal(res.status, 400);
        assert.match(res.json.error, /transaction/i);
    });

    it('refuses an IRN for a B2C sale', async () => {
        const res = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-B2C', total: 5000 } },
        });
        assert.equal(res.status, 400);
        assert.match(res.json.error, /not applicable/i);
    });

    it('returns 502 when upstream GSP responds with an HTTP error or network error', async () => {
        nextFetchHandler = async () => new Response('upstream bad gateway', { status: 503 });
        const httpErr = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-2', customerGst: B2B_GSTIN } },
        });
        assert.equal(httpErr.status, 502);
        assert.match(httpErr.json.error, /503/);

        nextFetchHandler = async () => {
            throw new Error('ECONNREFUSED');
        };
        const netErr = await app.request('/api/einvoice/ewaybill', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-3' } },
        });
        assert.equal(netErr.status, 502);
        assert.match(netErr.json.error, /Could not reach/i);
    });

    it('rejects invalid IRN, Ack No, and E-Way Bill payloads with 502', async () => {
        nextFetchHandler = async () => new Response(JSON.stringify({ irn: 'short-irn', ackNo: VALID_ACK_NO }), { status: 200 });
        const badIrn = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-4', customerGst: B2B_GSTIN } },
        });
        assert.equal(badIrn.status, 502);
        assert.match(badIrn.json.error, /invalid IRN format/);

        nextFetchHandler = async () => new Response(JSON.stringify({ irn: VALID_IRN, ackNo: 'ABC-NOT-DIGITS' }), { status: 200 });
        const badAck = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-5', customerGst: B2B_GSTIN } },
        });
        assert.equal(badAck.status, 502);
        assert.match(badAck.json.error, /invalid Ack No format/);

        nextFetchHandler = async () => new Response(JSON.stringify({ eWayBillNo: '12345' }), { status: 200 });
        const badEwb = await app.request('/api/einvoice/ewaybill', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-6' } },
        });
        assert.equal(badEwb.status, 502);
        assert.match(badEwb.json.error, /invalid E-Way Bill number/);
    });

    it('proxies valid e-invoice and e-way-bill responses with Bearer auth and returns 200', async () => {
        const calls: Array<{ url: string; auth: string | undefined }> = [];
        nextFetchHandler = async (url, init) => {
            const headers = init?.headers as Record<string, string>;
            calls.push({ url, auth: headers.Authorization });
            if (url.endsWith('/einvoice/generate')) {
                return new Response(JSON.stringify({ irn: VALID_IRN, ackNo: VALID_ACK_NO, status: 'ACT' }), { status: 200 });
            }
            return new Response(JSON.stringify({ eWayBillNo: VALID_EWAY_NO, validUpto: '2026-12-31' }), { status: 200 });
        };

        const einv = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-7', customerGst: B2B_GSTIN, total: 1180 } },
        });
        assert.equal(einv.status, 200);
        assert.equal(einv.json.irn, VALID_IRN);
        assert.equal(einv.json.ackNo, VALID_ACK_NO);

        const ewb = await app.request('/api/einvoice/ewaybill', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-7', total: 55000 } },
        });
        assert.equal(ewb.status, 200);
        assert.equal(ewb.json.eWayBillNo, VALID_EWAY_NO);

        assert.deepEqual(calls, [
            { url: 'https://gsp.stub.example/einvoice/generate', auth: 'Bearer gsp-secret-token-999' },
            { url: 'https://gsp.stub.example/ewaybill/generate', auth: 'Bearer gsp-secret-token-999' },
        ]);

        const entries = app.db.listAuditLogs(50, 0);
        const actions = new Set(entries.map(e => e.action));
        assert.ok(actions.has('EINVOICE_GENERATED') && actions.has('EWAYBILL_GENERATED'));
        assert.ok(entries.every(e => e.source === 'server'));
        assert.ok(!JSON.stringify(entries).includes('gsp-secret-token-999'), 'must never log secret API key');

        // Clearing a secret disables e-invoice again
        await app.request('/api/secrets/eInvoiceApiKey', {
            method: 'PUT',
            token: adminToken,
            body: { value: '   ' },
        });
        const afterClear = await app.request('/api/einvoice/generate', {
            method: 'POST',
            token: staffToken,
            body: { transaction: { id: 'INV-8', customerGst: B2B_GSTIN } },
        });
        assert.equal(afterClear.status, 400);
    });
});
