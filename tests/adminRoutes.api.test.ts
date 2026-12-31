/** Admin endpoints in process: audit trail, backups and e-invoice cancellation rules. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALLOWED_CLIENT_ACTIONS } from '../server/routes/audit.ts';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

let app: TestAppHandle;
let token = '';

before(async () => {
    app = await startTestApp({
        gspTransport: async () => { throw new Error('no GSP call expected'); },
    });
    token = (await app.login('admin', 'admin123')).token;
});
after(async () => { await app.close(); });

const post = (route: string, body: unknown = {}) => app.request(route, { method: 'POST', token, body });
const get = (route: string) => app.request(route, { token });

describe('audit trail routes', () => {
    it('accepts every audit action the client sends', () => {
        const sources = ['components', 'context', 'hooks', 'utils'].flatMap(dir =>
            fs.readdirSync(dir).filter(f => /\.tsx?$/.test(f)).map(f => fs.readFileSync(path.join(dir, f), 'utf8')));
        const actions = sources.flatMap(src =>
            [...src.matchAll(/(?:addAuditLog|postAuditLog)\(\{([\s\S]*?)\}\)/g)]
                .flatMap(call => [...call[1].matchAll(/action:\s*'(\w+)'/g)].map(m => m[1])));
        assert.ok(actions.length > 0);
        for (const action of actions) assert.ok(ALLOWED_CLIENT_ACTIONS.has(action), `${action} would be rejected and lost`);
    });

    it('validates entries, stamps the session identity and marks sandbox entries', async () => {
        assert.equal((await post('/api/audit', [])).status, 400);
        assert.equal((await post('/api/audit', { action: 'BACKUP_CREATED' })).status, 400);
        assert.equal((await post('/api/audit', { action: 'DELETE', entityId: 5 })).status, 400);

        const entry = { action: 'DELETE', entityType: 'Expense', entityId: 'E1', details: '=SUM(1), "x"', snapshot: '{}', username: 'forged' };
        assert.equal((await post('/api/audit', entry)).status, 201);
        await post('/api/workspace/mode', { mode: 'demo' });
        assert.equal((await post('/api/audit', { ...entry, entityId: 'E2' })).status, 201);
        assert.equal((await post('/api/audit', { action: 'CREATE' })).status, 201);
        await post('/api/workspace/mode', { mode: 'live' });

        const { json } = await get('/api/audit?action=DELETE&source=client&username=admin&search=E&limit=5&offset=0');
        assert.equal(json.total, 2);
        assert.deepEqual(json.entries.map((e: { details: string }) => e.details), [`[Demo Sandbox] ${entry.details}`, entry.details]);
        assert.equal(json.entries[0].username, 'admin');
    });

    it('exports CSV without live formulas, and JSONL with the hash chain', async () => {
        assert.equal((await get('/api/audit/export?format=xml')).status, 400);
        const csv = await get('/api/audit/export?format=csv&action=DELETE');
        assert.match(csv.text, /"'=SUM\(1\), ""x"""/);
        const rows = (await get('/api/audit/export')).text.trim().split('\n').map(line => JSON.parse(line));
        for (let i = 1; i < rows.length; i++) assert.equal(rows[i].prevHash, rows[i - 1].entryHash);
        assert.equal((await get('/api/audit/verify')).json.valid, true);
    });
});

describe('backup routes', () => {
    it('creates, lists, downloads and stages a backup, and refuses unknown files', async () => {
        const created = await post('/api/backup');
        assert.equal(created.status, 201);
        const name = created.json.file;
        assert.equal(name, path.basename(name), 'server paths must not leak');
        assert.ok((await get('/api/backup')).json.backups.some((b: { name: string }) => b.name === name));

        const res = await fetch(`${app.baseUrl}/api/backup/${name}`, { headers: { Authorization: `Bearer ${token}` } });
        const bytes = Buffer.from(await res.arrayBuffer());
        assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), res.headers.get('x-backup-sha256'));

        assert.equal((await get('/api/backup/manifest.json')).status, 400);
        assert.equal((await get('/api/backup/bsms-2020-01-01T00-00-00-000Z-manual.sqlite')).status, 404);
        assert.equal((await post('/api/backup/manifest.json/stage-restore')).status, 400);
        const staged = await post(`/api/backup/${name}/stage-restore`);
        assert.equal(staged.json.pendingRestore.backupName, name);
    });

    it('lists snapshots and refuses unknown or malformed keys', async () => {
        assert.deepEqual((await get('/api/data/snapshots')).json.snapshots, []);
        assert.equal((await post('/api/data/snapshots/config/restore')).status, 400);
        assert.equal((await post('/api/data/snapshots/_snapshot_live_missing/restore')).status, 404);
    });
});

describe('e-invoice cancellation rules', () => {
    const IRN = 'a'.repeat(64);
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

    it('refuses requests that NIC would reject, before contacting the GSP', async () => {
        const valid = { transactionId: 'T1', reasonCode: '1', remarks: 'Duplicate' };
        assert.equal((await post('/api/einvoice/cancel', valid)).status, 400, 'not configured');
        for (const [name, value] of [['eInvoiceApiKey', 'k'], ['eInvoiceGspUrl', 'https://gsp.example.com']]) {
            const saved = await app.request(`/api/secrets/${name}`, { method: 'PUT', token, body: { value } });
            assert.equal(saved.status, 200);
        }

        for (const [route, doc, expired] of [
            ['/api/einvoice/cancel', { irn: IRN }, { ackDate: yesterday }],
            ['/api/einvoice/ewaybill/cancel', { eWayBillNo: '123456789012' }, { eWayBillDate: yesterday }],
        ] as const) {
            for (const body of [
                { ...valid, ...doc, transactionId: '' },
                { ...valid, ...doc, reasonCode: '9' },
                { ...valid, ...doc, remarks: '' },
                { ...valid, ...doc, remarks: 'x'.repeat(101) },
                valid,
                { ...valid, ...doc, ...expired },
            ]) {
                assert.equal((await post(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
            }
        }
        assert.equal(app.db.getEInvoiceRecord('T1'), null);
    });
});

describe('data import rules', () => {
    const importData = (body: unknown) => post('/api/data/import', body);

    it('rejects unusable, unversioned and stale imports without touching the books', async () => {
        app.db.setData('expenses', ['kept']);
        const { version } = app.db.getData('expenses')!;
        assert.equal((await importData([])).status, 400);
        assert.equal((await importData({ unknownKey: 1 })).status, 400);
        assert.equal((await importData({ __workspace: 'demo', expenses: [] })).status, 400);

        const unversioned = await importData({ expenses: [] });
        assert.equal(unversioned.status, 409);
        assert.equal(unversioned.json.versions.expenses, version);
        const stale = await importData({ expenses: [], suppliers: [], expectedVersions: { expenses: version + 1 } });
        assert.equal(stale.status, 409);
        assert.deepEqual(stale.json.conflicts.map((c: { key: string }) => c.key), ['expenses', 'suppliers']);
        assert.deepEqual(app.db.getData('expenses')?.value, ['kept']);
    });

    it('imports a configured shop, drops its Gemini key and skips the setup wizard', async () => {
        const config = {
            firms: [{ id: 'FIRM001', shopDetails: { name: 'Imported' } }],
            preferences: { aiSettings: { provider: 'gemini', geminiApiKey: 'leak' } },
        };
        assert.equal(app.db.getWorkspaceMeta().provisioned, false);
        const res = await importData({ config, expectedVersions: { config: 0 } });
        assert.equal(res.status, 200);
        assert.equal(app.db.getWorkspaceMeta().provisioned, true);
        assert.ok(!JSON.stringify((await get('/api/data')).json).includes('leak'));
        assert.equal((await get('/api/data/unknownKey')).status, 400);
        assert.equal((await get('/api/data/suppliers')).status, 404);
    });
});
