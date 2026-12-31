import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AiProvider } from '../server/services/ai/types.ts';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

const SAMPLE_SNAPSHOT = {
    period: '2026-12',
    revenue: 120000,
    profit: 25000,
    transactionsCount: 40,
};

const SAMPLE_ACTION_CONTEXT = {
    suppliers: ['Exide'],
    productTypes: ['12V 150Ah'],
};

describe('backups and AI routes (in-process API)', () => {
    let app: TestAppHandle;
    let adminToken: string;

    let extractCalls = 0;
    let shouldFailProvider = false;
    let shouldFailSemantic = false;
    let shouldFailOllamaModels = false;
    let semanticAvailable = true;

    before(async () => {
        const mockProvider: AiProvider = {
            async testConnection() {
                if (shouldFailProvider) throw new Error('Mock connection failure');
                return { ok: true, message: 'Mock AI connected.' };
            },
            async extractPurchaseInvoice() {
                extractCalls += 1;
                if (shouldFailProvider) throw new Error('Mock extraction failure');
                return {
                    supplierName: 'Exide Distributors',
                    invoiceNumber: 'EX-1001',
                    invoiceDate: '2026-12-01',
                    items: [],
                    warnings: [],
                } as any;
            },
            async generateInsights(_snapshot, periodLabel) {
                if (shouldFailProvider) throw new Error('Mock insights failure');
                return {
                    summary: `Strong month for ${periodLabel}`,
                    highlights: ['Revenue up 12%'],
                    recommendations: ['Restock 150Ah batteries'],
                } as any;
            },
            async chat(messages) {
                if (shouldFailProvider) throw new Error('Mock chat failure');
                return {
                    reply: `Echo: ${messages[messages.length - 1]?.content}`,
                    actions: [],
                } as any;
            },
        };

        app = await startTestApp({
            aiDeps: {
                createAiProvider: () => mockProvider,
                checkSemanticLayerHealth: async (url: string) => {
                    if (shouldFailSemantic) throw new Error('Semantic boom');
                    return {
                        available: semanticAvailable,
                        url,
                        message: semanticAvailable ? 'Healthy' : 'Unreachable',
                        latencyMs: 12,
                    };
                },
                clearOllamaModelCache: () => {},
                fetchOllamaModelNames: async () => {
                    if (shouldFailOllamaModels) throw new Error('Ollama offline');
                    return ['llama3.2-vision:11b', 'qwen2.5:7b'];
                },
                resolveOllamaModels: async () => ({
                    available: ['llama3.2-vision:11b', 'qwen2.5:7b'],
                    visionModel: 'llama3.2-vision:11b',
                    textModel: 'qwen2.5:7b',
                    tierSmall: 'qwen2.5:7b',
                    tierMedium: 'qwen2.5:7b',
                    tierLarge: 'llama3.2-vision:11b',
                }),
            },
        });
        adminToken = (await app.login('admin', 'admin123')).token;
    });

    after(async () => {
        await app.close();
    });

    describe('GET /api/backup and POST /api/backup', () => {
        it('lists empty backups initially, creates a backup, and returns it in GET /api/backup', async () => {
            const empty = await app.request('/api/backup', { token: adminToken });
            assert.equal(empty.status, 200);
            assert.deepEqual(empty.json.backups, []);

            const created = await app.request('/api/backup', { method: 'POST', token: adminToken });
            assert.equal(created.status, 201);
            assert.equal(created.json.ok, true);
            assert.match(created.json.file, /\.sqlite$/);

            const listed = await app.request('/api/backup', { token: adminToken });
            assert.equal(listed.status, 200);
            assert.equal(listed.json.backups.length, 1);
            assert.match(listed.json.backups[0].name, /^bsms-.*\.sqlite$/);
            assert.ok(listed.json.backups[0].sizeBytes > 0);
            assert.equal(typeof listed.json.backups[0].createdAt, 'string');
        });
    });

    describe('AI route guards, caching, and mocked providers', () => {
        it('enforces disabled settings and missing server-side Gemini key on extract-purchase-invoice, insights, test-connection, and chat', async () => {
            const disabledSettings = { enabled: false, provider: 'gemini' };
            const geminiNoKeySettings = { enabled: true, provider: 'gemini', geminiApiKey: 'client-supplied-ignored' };

            const extMissingImg = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: disabledSettings },
            });
            assert.equal(extMissingImg.status, 400);

            const extDisabled = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { image: 'iVBORw0KGgo=', aiSettings: disabledSettings },
            });
            assert.equal(extDisabled.status, 400);
            assert.match(extDisabled.json.error, /disabled/i);

            // Client-supplied geminiApiKey must be ignored when server secret is absent
            const extNoKey = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { image: 'iVBORw0KGgo=', aiSettings: geminiNoKeySettings },
            });
            assert.equal(extNoKey.status, 400);
            assert.match(extNoKey.json.error, /Gemini API key/i);

            const tcDisabled = await app.request('/api/ai/test-connection', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: disabledSettings },
            });
            assert.equal(tcDisabled.status, 200);
            assert.equal(tcDisabled.json.ok, false);
            assert.match(tcDisabled.json.message, /disabled/i);

            const tcNoKey = await app.request('/api/ai/test-connection', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: geminiNoKeySettings },
            });
            assert.equal(tcNoKey.status, 200);
            assert.equal(tcNoKey.json.ok, false);
            assert.match(tcNoKey.json.message, /Gemini API key/i);
        });

        it('extracts purchase invoices and serves repeat uploads from extraction cache', async () => {
            await app.request('/api/secrets/geminiApiKey', {
                method: 'PUT',
                token: adminToken,
                body: { value: 'server-gemini-secret-key' },
            });

            const enabledGemini = { enabled: true, provider: 'gemini' };
            const imgBase64 = Buffer.from('fake-invoice-image-bytes').toString('base64');

            extractCalls = 0;
            const first = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { image: imgBase64, aiSettings: enabledGemini },
            });
            assert.equal(first.status, 200);
            assert.equal(first.json.supplierName, 'Exide Distributors');
            assert.equal(extractCalls, 1);

            // Second identical upload hits cache without invoking provider again
            const second = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { image: imgBase64, aiSettings: enabledGemini },
            });
            assert.equal(second.status, 200);
            assert.equal(extractCalls, 1);
            assert.ok(second.json.warnings.some((w: string) => /extraction cache/i.test(w)));

            // Provider error path returns 500
            shouldFailProvider = true;
            const failed = await app.request('/api/ai/extract-purchase-invoice', {
                method: 'POST',
                token: adminToken,
                body: { image: Buffer.from('different-image').toString('base64'), aiSettings: enabledGemini },
            });
            shouldFailProvider = false;
            assert.equal(failed.status, 500);
        });

        it('covers /api/ai/insights and /api/ai/test-connection success and error paths', async () => {
            const enabledGemini = { enabled: true, provider: 'gemini' };

            const missingSnap = await app.request('/api/ai/insights', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini },
            });
            assert.equal(missingSnap.status, 400);

            const insights = await app.request('/api/ai/insights', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini, period: 'Q4 2026', businessSnapshot: SAMPLE_SNAPSHOT },
            });
            assert.equal(insights.status, 200);
            assert.match(insights.json.summary, /Q4 2026/);
            assert.equal(typeof insights.json.generatedAt, 'string');

            const tcOk = await app.request('/api/ai/test-connection', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini },
            });
            assert.equal(tcOk.status, 200);
            assert.equal(tcOk.json.ok, true);

            shouldFailProvider = true;
            const tcFail = await app.request('/api/ai/test-connection', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini },
            });
            assert.equal(tcFail.status, 200);
            assert.equal(tcFail.json.ok, false);
            assert.match(tcFail.json.message, /Mock connection failure/);

            const insightsFail = await app.request('/api/ai/insights', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini, businessSnapshot: SAMPLE_SNAPSHOT },
            });
            shouldFailProvider = false;
            assert.equal(insightsFail.status, 500);
        });

        it('covers /api/ai/semantic-status and /api/ai/ollama-models', async () => {
            const disabledSemantic = await app.request('/api/ai/semantic-status', {
                method: 'POST',
                token: adminToken,
                body: {},
            });
            assert.equal(disabledSemantic.status, 200);
            assert.equal(disabledSemantic.json.enabled, false);
            assert.equal(disabledSemantic.json.available, false);

            semanticAvailable = true;
            const healthySemantic = await app.request('/api/ai/semantic-status', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: { enabled: true, provider: 'ollama', semanticLayerUrl: 'http://127.0.0.1:18100' } },
            });
            assert.equal(healthySemantic.status, 200);
            assert.equal(healthySemantic.json.enabled, true);
            assert.equal(healthySemantic.json.available, true);

            shouldFailSemantic = true;
            const errSemantic = await app.request('/api/ai/semantic-status', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: { enabled: true, provider: 'ollama', semanticLayerUrl: 'http://127.0.0.1:18100' } },
            });
            shouldFailSemantic = false;
            assert.equal(errSemantic.status, 500);

            const ollamaOk = await app.request('/api/ai/ollama-models', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: { enabled: true, provider: 'ollama', ollamaBaseUrl: 'http://127.0.0.1:11434' } },
            });
            assert.equal(ollamaOk.status, 200);
            assert.deepEqual(ollamaOk.json.available, ['llama3.2-vision:11b', 'qwen2.5:7b']);
            assert.equal(ollamaOk.json.selected.visionModel, 'llama3.2-vision:11b');

            shouldFailOllamaModels = true;
            const ollamaFail = await app.request('/api/ai/ollama-models', {
                method: 'POST',
                token: adminToken,
                body: {},
            });
            shouldFailOllamaModels = false;
            assert.equal(ollamaFail.status, 502);
            assert.deepEqual(ollamaFail.json.available, []);
        });

        it('covers /api/ai/chat validation, success, and error handling', async () => {
            const enabledGemini = { enabled: true, provider: 'gemini' };

            const noSnap = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini },
            });
            assert.equal(noSnap.status, 400);

            const noCtx = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini, businessSnapshot: SAMPLE_SNAPSHOT },
            });
            assert.equal(noCtx.status, 400);

            const noMsgs = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: { aiSettings: enabledGemini, businessSnapshot: SAMPLE_SNAPSHOT, actionContext: SAMPLE_ACTION_CONTEXT, messages: [] },
            });
            assert.equal(noMsgs.status, 400);

            const wrongRole = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: {
                    aiSettings: enabledGemini,
                    businessSnapshot: SAMPLE_SNAPSHOT,
                    actionContext: SAMPLE_ACTION_CONTEXT,
                    messages: [{ role: 'assistant', content: 'hi' }],
                },
            });
            assert.equal(wrongRole.status, 400);

            const ok = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: {
                    aiSettings: enabledGemini,
                    businessSnapshot: SAMPLE_SNAPSHOT,
                    actionContext: SAMPLE_ACTION_CONTEXT,
                    messages: [{ role: 'user', content: 'How were sales?' }],
                },
            });
            assert.equal(ok.status, 200);
            assert.equal(ok.json.reply, 'Echo: How were sales?');

            shouldFailProvider = true;
            const err = await app.request('/api/ai/chat', {
                method: 'POST',
                token: adminToken,
                body: {
                    aiSettings: enabledGemini,
                    businessSnapshot: SAMPLE_SNAPSHOT,
                    actionContext: SAMPLE_ACTION_CONTEXT,
                    messages: [{ role: 'user', content: 'Fail please' }],
                },
            });
            shouldFailProvider = false;
            assert.equal(err.status, 500);
        });
    });
});
