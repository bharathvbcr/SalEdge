/**
 * Server compliance ledger, pluggable GSP adapters, SSRF enforcement,
 * atomic ledger+audit writes, and 24-hour cancellation route tests.
 *
 * Uses an isolated temp SQLite file so the developer's real data/ is never touched.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'node:net';
import type { Request, Response } from 'express';
import type { GspTransportFn } from '../server/services/gsp/index.ts';

const TMP_DB = path.join(os.tmpdir(), `saledge-gsp-compliance-${process.pid}.sqlite`);
process.env.DATABASE_PATH = TMP_DB;

for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
}

const {
    initDb,
    closeDb,
    getEInvoiceRecord,
    upsertEInvoiceRecordWithAudit,
    listAuditLogs,
} = await import('../server/db.ts');

const { validateGspUrl, validateGspUrlSyntax, isPublicIp } = await import('../server/security/urlValidation.ts');
const { getGspAdapter, GspAdapterError, pinnedLookup } = await import('../server/services/gsp/index.ts');
const { createSecretsRoutes } = await import('../server/routes/secrets.ts');
const { createEInvoiceRoutes } = await import('../server/routes/einvoice.ts');
const { EncryptedFileSecretStore } = await import('../server/services/secretStore.ts');

type Lookup = () => Promise<Array<{ address: string; family: number }>>;
let resolveDns: Lookup = async () => [{ address: '93.184.216.34', family: 4 }];
let gspTransport: GspTransportFn = async () => { throw new Error('no GSP transport configured'); };

const SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-gsp-secrets-'));
const { putSecretHandler, getSecret } = createSecretsRoutes(undefined, {
    store: new EncryptedFileSecretStore({ dataDir: SECRETS_DIR, secretsKey: 'test-secrets-key' }),
    resolveDns: () => resolveDns(),
});
const {
    generateEInvoiceHandler,
    generateEWayBillHandler,
    cancelEInvoiceHandler,
    cancelEWayBillHandler,
    getEInvoiceStatusHandler,
} = createEInvoiceRoutes({ getSecret, transport: req => gspTransport(req), resolveDns: () => resolveDns() });

initDb();

after(() => {
    closeDb();
    fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(TMP_DB + suffix); } catch { /* ignore */ }
    }
});

const SAMPLE_IRN = 'a'.repeat(64);
const SAMPLE_ACK_NO = '112233445566';
const SAMPLE_EWB_NO = '123456789012';
const SECRET_API_KEY = 'super-secret-gsp-bearer-key-98765';

function makeMockReqRes(opts: {
    body?: Record<string, unknown>;
    params?: Record<string, string>;
    user?: { userId: number; username: string; role: 'admin' | 'staff'; displayName: string };
}) {
    let statusCode = 200;
    let jsonPayload: unknown = null;

    const req = {
        body: opts.body ?? {},
        params: opts.params ?? {},
        user: opts.user ?? { userId: 1, username: 'admin', role: 'admin', displayName: 'Admin' },
    } as unknown as Request;

    const res = {
        status(code: number) {
            statusCode = code;
            return this;
        },
        json(payload: unknown) {
            jsonPayload = payload;
            return this;
        },
    } as unknown as Response;

    return {
        req,
        res,
        getStatus: () => statusCode,
        getJson: () => jsonPayload as Record<string, unknown>,
    };
}

describe('SSRF validation for GSP URLs', () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }];
    const mixedLookup = async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
    ];

    it('blocks plaintext HTTP, localhost, loopback, private, and link-local URLs', async () => {
        const blocked = [
            'http://gsp.example.com/api',
            'http://127.0.0.1:8080/api',
            'https://localhost/api',
            'https://127.0.0.1/api',
            'https://[::1]/api',
            'https://[::ffff:127.0.0.1]/api',
            'https://10.0.0.1/api',
            'https://172.16.5.4/api',
            'https://192.168.1.10/api',
            'https://169.254.169.254/latest/meta-data',
            'https://metadata.google.internal/computeMetadata',
            'https://user:pass@gsp.example.com/api',
        ];

        for (const url of blocked) {
            assert.throws(() => validateGspUrlSyntax(url), /blocked|HTTPS|credentials/i, `Expected ${url} to be blocked`);
        }
    });

    it('blocks hostnames whose DNS resolves to private or link-local IPs', async () => {
        await assert.rejects(
            () => validateGspUrl('https://rebind.example.com/api', { resolveDns: privateLookup }),
            /blocked non-public address/i
        );
        await assert.rejects(
            () => validateGspUrl('https://dual.example.com/api', { resolveDns: mixedLookup }),
            /blocked non-public address/i
        );
    });

    it('accepts public HTTPS URLs and returns the pinned IP', async () => {
        const target = await validateGspUrl('https://gsp.example.com/api', { resolveDns: publicLookup });
        assert.equal(target.hostname, 'gsp.example.com');
        assert.equal(target.pinnedAddress, '93.184.216.34');
        assert.equal(target.family, 4);
        assert.equal(isPublicIp('93.184.216.34'), true);
        assert.equal(isPublicIp('127.0.0.1'), false);
        assert.equal(isPublicIp('fe80::1'), false);
    });
});

describe('DNS-pinned transport', () => {
    it('connects to the pinned address whichever lookup shape Node asks for', async () => {
        const server = net.createServer(socket => socket.end());
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as net.AddressInfo;
        try {
            for (const autoSelectFamily of [true, false]) {
                await new Promise<void>((resolve, reject) => {
                    const socket = net.connect({
                        host: 'gsp.example.com', port, autoSelectFamily, lookup: pinnedLookup('127.0.0.1', 4),
                    });
                    socket.once('connect', () => { socket.destroy(); resolve(); });
                    socket.once('error', reject);
                });
            }
        } finally {
            server.close();
        }
    });
});

describe('Pluggable GSP adapters and NIC error normalization', () => {
    const sampleTx = { id: 'TX-ADAPTER-1', total: 75000, customerGst: '27AAAAA0000A1Z5' };

    it('generic adapter parses generate, cancel, and NIC ErrorCode 3028', async () => {
        const adapter = getGspAdapter('generic');
        const gen = await adapter.generateEInvoice(
            {
                gspUrl: 'https://gsp.example.com',
                apiKey: SECRET_API_KEY,
                provider: 'generic',
                transport: async () => ({
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: { irn: SAMPLE_IRN, ackNo: SAMPLE_ACK_NO, ackDate: '2026-12-29T10:00:00.000Z' },
                }),
            },
            sampleTx
        );
        assert.equal(gen.irn, SAMPLE_IRN);
        assert.equal(gen.ackNo, SAMPLE_ACK_NO);

        await assert.rejects(
            () => adapter.generateEInvoice(
                {
                    gspUrl: 'https://gsp.example.com',
                    apiKey: SECRET_API_KEY,
                    provider: 'generic',
                    transport: async () => ({
                        status: 400,
                        headers: {},
                        bodyText: '',
                        bodyJson: { errorCode: '3028', error: 'Invalid GSTIN provided' },
                    }),
                },
                sampleTx
            ),
            (err: unknown) => {
                assert.ok(err instanceof GspAdapterError);
                assert.equal(err.normalized.code, '3028');
                assert.match(err.normalized.message, /Invalid GSTIN/i);
                return true;
            }
        );
    });

    it('nic-direct adapter parses Status/Data envelopes and NIC ErrorDetails', async () => {
        const adapter = getGspAdapter('nic-direct');
        const gen = await adapter.generateEInvoice(
            {
                gspUrl: 'https://einvoice1.gst.gov.in',
                apiKey: SECRET_API_KEY,
                provider: 'nic-direct',
                transport: async () => ({
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: {
                        Status: 1,
                        Data: { Irn: SAMPLE_IRN, AckNo: SAMPLE_ACK_NO, AckDt: '2026-12-29T10:00:00.000Z' },
                    },
                }),
            },
            sampleTx
        );
        assert.equal(gen.irn, SAMPLE_IRN);

        await assert.rejects(
            () => adapter.generateEInvoice(
                {
                    gspUrl: 'https://einvoice1.gst.gov.in',
                    apiKey: SECRET_API_KEY,
                    provider: 'nic-direct',
                    transport: async () => ({
                        status: 200,
                        headers: {},
                        bodyText: '',
                        bodyJson: {
                            Status: 0,
                            ErrorDetails: [{ ErrorCode: '3028', ErrorMessage: 'GSTIN is not active' }],
                        },
                    }),
                },
                sampleTx
            ),
            (err: unknown) => {
                assert.ok(err instanceof GspAdapterError);
                assert.equal(err.normalized.code, '3028');
                assert.equal(err.normalized.message, 'GSTIN is not active');
                return true;
            }
        );
    });

    it('cleartax adapter parses govt_response arrays and ErrorDetails', async () => {
        const adapter = getGspAdapter('cleartax');
        const gen = await adapter.generateEInvoice(
            {
                gspUrl: 'https://api.cleartax.in',
                apiKey: SECRET_API_KEY,
                provider: 'cleartax',
                transport: async () => ({
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: [
                        {
                            document_status: 'IRN_GENERATED',
                            govt_response: {
                                Success: 'Y',
                                Irn: SAMPLE_IRN,
                                AckNo: SAMPLE_ACK_NO,
                                AckDt: '2026-12-29T10:00:00.000Z',
                            },
                        },
                    ],
                }),
            },
            sampleTx
        );
        assert.equal(gen.irn, SAMPLE_IRN);

        await assert.rejects(
            () => adapter.generateEInvoice(
                {
                    gspUrl: 'https://api.cleartax.in',
                    apiKey: SECRET_API_KEY,
                    provider: 'cleartax',
                    transport: async () => ({
                        status: 200,
                        headers: {},
                        bodyText: '',
                        bodyJson: [
                            {
                                document_status: 'IRN_FAILED',
                                govt_response: {
                                    Success: 'N',
                                    ErrorDetails: [{ error_code: '3028', error_message: 'Invalid recipient GSTIN' }],
                                },
                            },
                        ],
                    }),
                },
                sampleTx
            ),
            (err: unknown) => {
                assert.ok(err instanceof GspAdapterError);
                assert.equal(err.normalized.code, '3028');
                assert.equal(err.normalized.message, 'Invalid recipient GSTIN');
                return true;
            }
        );
    });
});

describe('Atomic SQLite compliance ledger + audit_log', () => {
    it('commits einvoice_records and audit_log in one transaction and rolls back on failure', () => {
        const beforeCount = listAuditLogs(500, 0).length;
        const { record, auditId } = upsertEInvoiceRecordWithAudit(
            'TX-ATOMIC-1',
            {
                irn: SAMPLE_IRN,
                ackNo: SAMPLE_ACK_NO,
                ackDate: new Date().toISOString(),
                eInvoiceStatus: 'Generated',
                gspProvider: 'nic-direct',
            },
            {
                username: 'admin',
                role: 'admin',
                action: 'EINVOICE',
                entityType: 'Transaction',
                entityId: 'TX-ATOMIC-1',
                details: 'Atomic test write',
            }
        );

        assert.equal(record.irn, SAMPLE_IRN);
        assert.ok(auditId > 0);
        assert.equal(listAuditLogs(500, 0).length, beforeCount + 1);

        // Force a SQLite NOT NULL failure inside audit_log to prove the ledger write rolls back too.
        assert.throws(() => {
            upsertEInvoiceRecordWithAudit(
                'TX-ATOMIC-ROLLBACK',
                {
                    irn: SAMPLE_IRN,
                    eInvoiceStatus: 'Generated',
                },
                {
                    username: null as unknown as string, // violates NOT NULL on audit_log.username
                    role: 'admin',
                    action: 'EINVOICE',
                    entityType: 'Transaction',
                    entityId: 'TX-ATOMIC-ROLLBACK',
                }
            );
        });
        assert.equal(getEInvoiceRecord('TX-ATOMIC-ROLLBACK'), null);
    });
});

describe('Server compliance routes end-to-end', () => {
    beforeEach(async () => {
        resolveDns = async () => [{ address: '93.184.216.34', family: 4 }];
        // Configure valid public HTTPS GSP URL + API key
        const urlCall = makeMockReqRes({
            params: { name: 'eInvoiceGspUrl' },
            body: { value: 'https://gsp.example.com' },
        });
        await putSecretHandler(urlCall.req, urlCall.res);
        assert.equal(urlCall.getStatus(), 200);

        const keyCall = makeMockReqRes({
            params: { name: 'eInvoiceApiKey' },
            body: { value: SECRET_API_KEY },
        });
        await putSecretHandler(keyCall.req, keyCall.res);
        assert.equal(keyCall.getStatus(), 200);
    });

    it('PUT /api/secrets/eInvoiceGspUrl rejects HTTP and private/loopback addresses', async () => {
        const httpCall = makeMockReqRes({
            params: { name: 'eInvoiceGspUrl' },
            body: { value: 'http://127.0.0.1:4000' },
        });
        await putSecretHandler(httpCall.req, httpCall.res);
        assert.equal(httpCall.getStatus(), 400);
        assert.equal(httpCall.getJson().code, 'SSRF_BLOCKED');

        resolveDns = async () => [{ address: '192.168.1.50', family: 4 }];
        const privateDnsCall = makeMockReqRes({
            params: { name: 'eInvoiceGspUrl' },
            body: { value: 'https://internal.company.test' },
        });
        await putSecretHandler(privateDnsCall.req, privateDnsCall.res);
        assert.equal(privateDnsCall.getStatus(), 400);
        assert.equal(privateDnsCall.getJson().code, 'SSRF_BLOCKED');
    });

    it('live generate -> status -> cancel persists atomically and never leaks eInvoiceApiKey', async () => {
        const nowIso = new Date().toISOString();
        gspTransport = async req => {
            if (req.url.endsWith('/einvoice/generate')) {
                return {
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: { irn: SAMPLE_IRN, ackNo: SAMPLE_ACK_NO, ackDate: nowIso },
                };
            }
            if (req.url.endsWith('/einvoice/cancel')) {
                return {
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: { irn: SAMPLE_IRN, cancelDate: new Date().toISOString() },
                };
            }
            throw new Error(`Unexpected URL: ${req.url}`);
        };

        const txId = 'TX-LIVE-FLOW-1';
        const gen = makeMockReqRes({
            body: {
                provider: 'generic',
                transaction: { id: txId, total: 60000, customerGst: '27AAAAA0000A1Z5' },
            },
        });
        await generateEInvoiceHandler(gen.req, gen.res);
        assert.equal(gen.getStatus(), 200);
        assert.equal(gen.getJson().irn, SAMPLE_IRN);
        assert.ok(!JSON.stringify(gen.getJson()).includes(SECRET_API_KEY));

        // Status endpoint returns authoritative ledger even without any app_data write
        const statusCall = makeMockReqRes({ params: { transactionId: txId } });
        getEInvoiceStatusHandler(statusCall.req, statusCall.res);
        assert.equal(statusCall.getStatus(), 200);
        assert.equal(statusCall.getJson().found, true);
        const rec = statusCall.getJson().record as Record<string, unknown>;
        assert.equal(rec.irn, SAMPLE_IRN);
        assert.equal(rec.eInvoiceStatus, 'Generated');
        assert.ok(!JSON.stringify(rec).includes(SECRET_API_KEY));

        // Cancel within 24h
        const cancelCall = makeMockReqRes({
            body: {
                transactionId: txId,
                reasonCode: '2',
                remarks: 'Wrong GSTIN on buyer record',
            },
        });
        await cancelEInvoiceHandler(cancelCall.req, cancelCall.res);
        assert.equal(cancelCall.getStatus(), 200);
        assert.equal(cancelCall.getJson().status, 'Cancelled');

        const afterCancel = getEInvoiceRecord(txId)!;
        assert.equal(afterCancel.e_invoice_status, 'Cancelled');
        assert.equal(afterCancel.cancel_reason_code, '2');
        assert.equal(afterCancel.cancel_remarks, 'Wrong GSTIN on buyer record');

        const audits = listAuditLogs(20, 0).filter(a => a.entity_id === txId);
        assert.equal(audits.length, 2);
        assert.ok(!JSON.stringify(audits).includes(SECRET_API_KEY));

        // A rejected retry must not flip the filed-and-cancelled document to Failed.
        gspTransport = async () => { throw new Error('ECONNRESET'); };
        const retry = makeMockReqRes({ body: { transaction: { id: txId, customerGst: '27AAAAA0000A1Z5' } } });
        await generateEInvoiceHandler(retry.req, retry.res);
        assert.equal(retry.getStatus(), 502);
        assert.equal(getEInvoiceRecord(txId)!.e_invoice_status, 'Cancelled');
    });

    it('NIC rejection returns structured ErrorCode 3028 and persists error_history + audit_log', async () => {
        gspTransport = async () => ({
            status: 400,
            headers: {},
            bodyText: '',
            bodyJson: {
                Status: 0,
                ErrorDetails: [{ ErrorCode: '3028', ErrorMessage: 'Invalid GSTIN' }],
            },
        });

        const txId = 'TX-REJECT-3028';
        const gen = makeMockReqRes({
            body: {
                provider: 'nic-direct',
                transaction: { id: txId, total: 55000, customerGst: 'INVALID' },
            },
        });
        await generateEInvoiceHandler(gen.req, gen.res);
        assert.equal(gen.getStatus(), 422);
        assert.equal(gen.getJson().errorCode, '3028');
        assert.equal(gen.getJson().error, 'Invalid GSTIN');

        const statusCall = makeMockReqRes({ params: { transactionId: txId } });
        getEInvoiceStatusHandler(statusCall.req, statusCall.res);
        const rec = statusCall.getJson().record as { lastError: { code: string; message: string }; errorHistory: unknown[] };
        assert.equal(rec.lastError.code, '3028');
        assert.equal(rec.lastError.message, 'Invalid GSTIN');
        assert.equal(rec.errorHistory.length, 1);

        const audits = listAuditLogs(20, 0).filter(a => a.entity_id === txId);
        assert.equal(audits.length, 1);
        assert.match(String(audits[0]!.details), /3028/);
    });

    it('rejects IRN cancellation after 24 hours and supports E-Way Bill generate + cancel', async () => {
        const expiredDate = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        upsertEInvoiceRecordWithAudit(
            'TX-EXPIRED-IRN',
            {
                irn: SAMPLE_IRN,
                ackNo: SAMPLE_ACK_NO,
                ackDate: expiredDate,
                eInvoiceStatus: 'Generated',
                gspProvider: 'generic',
            },
            {
                username: 'admin',
                role: 'admin',
                action: 'EINVOICE',
                entityType: 'Transaction',
                entityId: 'TX-EXPIRED-IRN',
                details: 'Seed expired IRN',
            }
        );

        const expiredCancel = makeMockReqRes({
            body: {
                transactionId: 'TX-EXPIRED-IRN',
                reasonCode: '1',
                remarks: 'Too late',
            },
        });
        await cancelEInvoiceHandler(expiredCancel.req, expiredCancel.res);
        assert.equal(expiredCancel.getStatus(), 400);
        assert.equal(expiredCancel.getJson().errorCode, 'CANCEL_WINDOW_EXPIRED');

        // E-Way Bill generate + cancel
        const nowIso = new Date().toISOString();
        gspTransport = async req => {
            if (req.url.endsWith('/ewaybill/generate')) {
                return {
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: { eWayBillNo: SAMPLE_EWB_NO, eWayBillDate: nowIso },
                };
            }
            if (req.url.endsWith('/ewaybill/cancel')) {
                return {
                    status: 200,
                    headers: {},
                    bodyText: '',
                    bodyJson: { eWayBillNo: SAMPLE_EWB_NO, cancelDate: new Date().toISOString() },
                };
            }
            throw new Error(`Unexpected URL: ${req.url}`);
        };

        const ewbTxId = 'TX-EWB-FLOW-1';
        const genEwb = makeMockReqRes({
            body: { transaction: { id: ewbTxId, total: 80000 } },
        });
        await generateEWayBillHandler(genEwb.req, genEwb.res);
        assert.equal(genEwb.getStatus(), 200);
        assert.equal(genEwb.getJson().eWayBillNo, SAMPLE_EWB_NO);

        const cancelEwb = makeMockReqRes({
            body: {
                transactionId: ewbTxId,
                reasonCode: '3',
                remarks: 'Vehicle number typo',
            },
        });
        await cancelEWayBillHandler(cancelEwb.req, cancelEwb.res);
        assert.equal(cancelEwb.getStatus(), 200);
        assert.equal(cancelEwb.getJson().status, 'Cancelled');
        assert.equal(getEInvoiceRecord(ewbTxId)!.e_way_bill_status, 'Cancelled');
    });
});
