import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
    AiActionContext,
    AiBusinessSnapshot,
    AiChatMessage,
    AiChatResult,
    AiInsightsResult,
    PurchaseExtractionResult,
} from '../types.ts';
import {
    CircuitBreaker,
    CircuitBreakerRegistry,
    RequestBudget,
    clearOllamaModelCache,
    createAiRouter,
    resolveAiSettings,
} from '../server/services/ai/index.ts';
import {
    OLLAMA_DEFAULT_NUM_PREDICT,
    OLLAMA_DEFAULT_TEMPERATURE,
    OllamaNoVisionModelError,
    ollamaChat,
} from '../server/services/ai/ollamaProvider.ts';
import { checkSemanticLayerHealth } from '../server/services/ai/semanticLayerClient.ts';
import { computeRestartDelayMs } from '../server/services/ai/semanticLayerProcess.ts';
import type { AiProvider, ResolvedAiSettings } from '../server/services/ai/types.ts';

const SAMPLE_SNAPSHOT: AiBusinessSnapshot = {
    period: 'Last 30 Days',
    periodStartDate: '2026-11-29',
    periodEndDate: '2026-12-29',
    asOfDate: '2026-12-29',
    currency: 'INR',
    sales: {
        revenueExTax: 100_000,
        returnsExTax: 0,
        netRevenueExTax: 100_000,
        cogs: 70_000,
        grossProfit: 30_000,
        grossMarginPct: 30,
        operatingExpenses: 10_000,
        netProfit: 20_000,
        netMarginPct: 20,
        invoiceCount: 12,
        avgTicketExTax: 8333,
        topProducts: [],
        revenueByCategory: [],
    },
    inventory: {
        inStockUnits: 40,
        inStockValueInr: 200_000,
        lowStockProductCount: 2,
        slowMovingProductCount: 1,
    },
    receivables: {
        overdueInvoiceCount: 1,
        upcomingDueInvoiceCount: 1,
        agingAmountInr: { current: 5000, days31_60: 2000, days61_90: 0, over90: 0, total: 7000 },
    },
    payables: {
        overdueBillCount: 0,
        upcomingDueBillCount: 1,
        agingAmountInr: { current: 10_000, days31_60: 0, days61_90: 0, over90: 0, total: 10_000 },
    },
};

const SAMPLE_ACTION_CONTEXT: AiActionContext = {
    allowedPages: ['dashboard', 'sales'],
    expenseCategories: ['Rent'],
    paymentMethods: ['Cash'],
    voucherMethods: ['Cash'],
    parties: [],
    cashBalance: 50_000,
    bankBalance: 100_000,
    defaultFirmId: 'firm-1',
    exampleUtterances: [],
};

const SAMPLE_MESSAGES: AiChatMessage[] = [{ role: 'user', content: 'How are sales this month?' }];

function baseOllamaSettings(overrides: Partial<ResolvedAiSettings> = {}): ResolvedAiSettings {
    return {
        enabled: true,
        provider: 'ollama',
        geminiApiKey: 'test-server-gemini-key',
        geminiModel: 'gemini-2.0-flash',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        ollamaVisionModel: 'auto',
        ollamaTextModel: 'auto',
        semanticLayerEnabled: true,
        semanticLayerUrl: 'http://127.0.0.1:8090',
        allowCloudFallback: false,
        ...overrides,
    };
}

function makeMockProvider(overrides: Partial<AiProvider> = {}): AiProvider {
    return {
        testConnection: async () => ({ ok: true, message: 'ok' }),
        extractPurchaseInvoice: async (): Promise<PurchaseExtractionResult> => ({
            supplierName: 'Exide',
            supplierInvoiceNumber: 'INV-1',
            date: '2026-12-29',
            items: [{ description: 'Battery 150Ah', quantity: 1, unitPrice: 5000 }],
            confidence: 'high',
            warnings: [],
        }),
        generateInsights: async (): Promise<AiInsightsResult> => ({
            highlights: ['Strong margin'],
            risks: ['2 low stock SKUs'],
            suggestedActions: ['Reorder top battery'],
        }),
        chat: async (): Promise<AiChatResult> => ({
            reply: 'Sales are ₹1,00,000 this month.',
            actions: [],
        }),
        ...overrides,
    };
}

async function withMockServer(
    handler: http.RequestListener,
    fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
    const server = http.createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

describe('resolveAiSettings opt-in cloud fallback', () => {
    it('defaults allowCloudFallback to false so local data never leaks to cloud', () => {
        const resolved = resolveAiSettings({ enabled: true, provider: 'ollama' });
        assert.equal(resolved.allowCloudFallback, false);
    });

    it('enables allowCloudFallback only when explicitly opted in', () => {
        const resolved = resolveAiSettings({
            enabled: true,
            provider: 'ollama',
            allowCloudFallback: true,
        });
        assert.equal(resolved.allowCloudFallback, true);
    });

    it('respects explicit semanticLayerEnabled: false', () => {
        const resolved = resolveAiSettings({
            enabled: true,
            provider: 'ollama',
            semanticLayerEnabled: false,
        });
        assert.equal(resolved.semanticLayerEnabled, false);
    });
});

describe('CircuitBreaker & RequestBudget', () => {
    it('opens after threshold failures and recovers after cooldown probe succeeds', () => {
        let now = 1000;
        const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 5000, now: () => now });

        assert.equal(breaker.canRequest(), true);
        breaker.recordFailure('timeout 1');
        assert.equal(breaker.getSnapshot().state, 'closed');

        assert.equal(breaker.canRequest(), true);
        breaker.recordFailure('timeout 2');
        assert.equal(breaker.getSnapshot().state, 'open');
        assert.equal(breaker.canRequest(), false);

        // Advance past cooldown -> half-open probe allowed (single concurrent probe)
        now += 5000;
        assert.equal(breaker.canRequest(), true);
        assert.equal(breaker.canRequest(), false); // probe already in flight

        breaker.recordSuccess();
        assert.equal(breaker.getSnapshot().state, 'closed');
        assert.equal(breaker.getSnapshot().consecutiveFailures, 0);
        assert.equal(breaker.canRequest(), true);
    });

    it('re-opens immediately if a half-open probe fails', () => {
        let now = 1000;
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5000, now: () => now });
        breaker.recordFailure('err');
        assert.equal(breaker.canRequest(), false);

        now += 5000;
        assert.equal(breaker.canRequest(), true);
        breaker.recordFailure('probe failed');
        assert.equal(breaker.getSnapshot().state, 'open');
        assert.equal(breaker.canRequest(), false);
    });

    it('reserves downstream budget when fallback hops exist and grants full remaining when last hop', () => {
        let now = 10_000;
        const budget = new RequestBudget(10_000, () => now);

        const hop1 = budget.allocateHopMs({ hasFallback: true, share: 0.4 });
        assert.equal(hop1, 4000);

        now += 3500;
        const hop2 = budget.allocateHopMs({ hasFallback: true, share: 0.55 });
        assert.equal(hop2, Math.floor(6500 * 0.55));

        now += 2000;
        const finalHop = budget.allocateHopMs({ hasFallback: false });
        assert.equal(finalHop, 4500);
    });
});

describe('Unified AI Router failover, budgets, and metadata', () => {
    let breakers: CircuitBreakerRegistry;
    let clock: number;

    beforeEach(() => {
        clock = 100_000;
        breakers = new CircuitBreakerRegistry({
            failureThreshold: 2,
            cooldownMs: 30_000,
            now: () => clock,
        });
    });

    it('fails over from semantic -> Ollama -> Gemini for chat, insights, and invoice extraction when opted in', async () => {
        const receivedTimeouts: number[] = [];
        const settings = baseOllamaSettings({ allowCloudFallback: true });

        const router = createAiRouter(settings, {
            breakers,
            now: () => clock,
            textBudgetMs: 10_000,
            visionBudgetMs: 15_000,
            semanticQuery: async (_url, _body, timeoutMs) => {
                receivedTimeouts.push(timeoutMs ?? -1);
                throw new Error('semantic sidecar down');
            },
            createOllama: () => makeMockProvider({
                chat: async (_m, _s, _a, opts) => {
                    receivedTimeouts.push(opts?.timeoutMs ?? -1);
                    throw new Error('ollama ECONNREFUSED');
                },
                generateInsights: async (_s, _p, opts) => {
                    receivedTimeouts.push(opts?.timeoutMs ?? -1);
                    throw new Error('ollama ECONNREFUSED');
                },
                extractPurchaseInvoice: async (_i, _m, _c, opts) => {
                    receivedTimeouts.push(opts?.timeoutMs ?? -1);
                    throw new Error('ollama ECONNREFUSED');
                },
            }),
            createGemini: () => makeMockProvider({
                chat: async (_m, _s, _a, opts) => {
                    receivedTimeouts.push(opts?.timeoutMs ?? -1);
                    return { reply: 'Served by Gemini failover.' };
                },
                generateInsights: async () => ({
                    highlights: ['Gemini insight'],
                    risks: [],
                    suggestedActions: [],
                }),
                extractPurchaseInvoice: async () => ({
                    supplierName: 'Amaron',
                    supplierInvoiceNumber: 'AMR-42',
                    date: '2026-12-29',
                    items: [{ description: 'Amaron 150Ah', quantity: 2, unitPrice: 6000 }],
                    confidence: 'high',
                    warnings: [],
                }),
            }),
        });

        const chatRes = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(chatRes.reply, 'Served by Gemini failover.');
        assert.equal(chatRes.meta?.provider, 'gemini');
        assert.equal(chatRes.meta?.fallback, true);
        assert.match(chatRes.meta?.fallbackReason ?? '', /semantic failed.*ollama failed/);
        assert.deepEqual(chatRes.meta?.attemptedProviders, ['semantic', 'ollama', 'gemini']);
        // Every hop stayed strictly within the single 10_000ms budget
        assert.ok(receivedTimeouts.every(t => t > 0 && t <= 10_000));

        const insightsRes = await router.generateInsights(SAMPLE_SNAPSHOT, 'Last 30 Days');
        assert.deepEqual(insightsRes.highlights, ['Gemini insight']);
        assert.equal(insightsRes.meta?.provider, 'gemini');
        assert.equal(insightsRes.meta?.fallback, true);

        const ocrRes = await router.extractPurchaseInvoice('aGVsbG8=', 'image/png');
        assert.equal(ocrRes.supplierName, 'Amaron');
        assert.equal(ocrRes.meta?.provider, 'gemini');
        assert.equal(ocrRes.meta?.fallback, true);
    });

    it('never calls Gemini when allowCloudFallback is false, even with a server-side Gemini key', async () => {
        let geminiCalled = false;
        const settings = baseOllamaSettings({
            allowCloudFallback: false,
            geminiApiKey: 'secret-key-present',
        });

        const router = createAiRouter(settings, {
            breakers,
            now: () => clock,
            textBudgetMs: 5_000,
            semanticQuery: async () => { throw new Error('semantic down'); },
            createOllama: () => makeMockProvider({
                chat: async () => { throw new Error('ollama down'); },
            }),
            createGemini: () => {
                geminiCalled = true;
                return makeMockProvider();
            },
        });

        await assert.rejects(
            () => router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT),
            /AI chat failed.*semantic failed.*ollama failed/,
        );
        assert.equal(geminiCalled, false);
    });

    it('opens semantic and Ollama circuit breakers independently and skips open hops immediately', async () => {
        let semanticCalls = 0;
        let ollamaCalls = 0;
        let geminiCalls = 0;
        let semanticHealthy = false;

        const settings = baseOllamaSettings({ allowCloudFallback: true });
        const router = createAiRouter(settings, {
            breakers,
            now: () => clock,
            semanticQuery: async () => {
                semanticCalls += 1;
                if (!semanticHealthy) throw new Error('semantic crashed');
                return {
                    response: JSON.stringify({ reply: 'Recovered semantic reply', actions: [] }),
                    cache_hit: true,
                    model_id: 'cache',
                    complexity_score: 0,
                    semantic_latency_ms: 4,
                    total_latency_ms: 5,
                    diagnostics: {},
                };
            },
            createOllama: () => makeMockProvider({
                chat: async () => {
                    ollamaCalls += 1;
                    return { reply: 'Direct Ollama reply', meta: { provider: 'ollama', model: 'llama3.2:3b', fallback: false } };
                },
            }),
            createGemini: () => makeMockProvider({
                chat: async () => {
                    geminiCalls += 1;
                    return { reply: 'Gemini reply' };
                },
            }),
        });

        // 2 consecutive semantic failures open the semantic breaker (threshold = 2)
        const r1 = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        const r2 = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(r1.meta?.provider, 'ollama');
        assert.equal(r1.meta?.fallback, true);
        assert.equal(r2.meta?.provider, 'ollama');
        assert.equal(semanticCalls, 2);
        assert.equal(ollamaCalls, 2);
        assert.equal(geminiCalls, 0);

        // 3rd call skips semantic immediately (breaker is open)
        const r3 = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(semanticCalls, 2); // NOT incremented!
        assert.equal(ollamaCalls, 3);
        assert.equal(r3.meta?.provider, 'ollama');
        assert.match(r3.meta?.fallbackReason ?? '', /semantic circuit open/);

        // Advance past cooldown & recover semantic sidecar -> probe succeeds and closes breaker
        clock += 30_000;
        semanticHealthy = true;
        const r4 = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(semanticCalls, 3);
        assert.equal(ollamaCalls, 3); // Ollama not needed!
        assert.equal(r4.meta?.provider, 'semantic');
        assert.equal(r4.meta?.cacheHit, true);
        assert.equal(r4.meta?.fallback, false);
    });

    it('does not trip Ollama circuit breaker on OllamaNoVisionModelError while still failing over to Gemini', async () => {
        const settings = baseOllamaSettings({ allowCloudFallback: true });
        const router = createAiRouter(settings, {
            breakers,
            now: () => clock,
            createOllama: () => makeMockProvider({
                extractPurchaseInvoice: async () => {
                    throw new OllamaNoVisionModelError('llama3.2:3b');
                },
            }),
            createGemini: () => makeMockProvider({
                extractPurchaseInvoice: async () => ({
                    supplierName: 'Luminous',
                    supplierInvoiceNumber: 'LUM-9',
                    date: '2026-12-29',
                    items: [{ description: 'Inverter Battery', quantity: 1, unitPrice: 9000 }],
                    confidence: 'high',
                    warnings: [],
                }),
            }),
        });

        const res = await router.extractPurchaseInvoice('aGVsbG8=', 'image/png');
        assert.equal(res.meta?.provider, 'gemini');
        assert.equal(res.meta?.fallback, true);
        assert.equal(breakers.get('ollama').getSnapshot().consecutiveFailures, 0);
        assert.equal(breakers.get('ollama').getSnapshot().state, 'closed');
    });
});

describe('Deferred Ollama model discovery & bounded generation options', () => {
    it('does not call Ollama /api/tags on semantic cache hit', async () => {
        let tagsCalled = 0;

        await withMockServer((req, res) => {
            if (req.url === '/api/tags') {
                tagsCalled += 1;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ models: [{ name: 'llama3.2:3b' }] }));
                return;
            }
            res.writeHead(404);
            res.end();
        }, async (ollamaUrl) => {
            clearOllamaModelCache(ollamaUrl);
            const settings = baseOllamaSettings({ ollamaBaseUrl: ollamaUrl });
            const breakers = new CircuitBreakerRegistry();

            const router = createAiRouter(settings, {
                breakers,
                semanticQuery: async () => ({
                    response: JSON.stringify({ reply: 'Cached answer', actions: [] }),
                    cache_hit: true,
                    model_id: 'cache',
                    complexity_score: 0,
                    semantic_latency_ms: 3,
                    total_latency_ms: 4,
                    diagnostics: {},
                }),
            });

            const res = await router.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
            assert.equal(res.reply, 'Cached answer');
            assert.equal(res.meta?.provider, 'semantic');
            assert.equal(res.meta?.cacheHit, true);
            assert.equal(tagsCalled, 0);
        });
    });

    it('passes explicit temperature and num_predict options in ollamaChat', async () => {
        let capturedBody: Record<string, unknown> | null = null;

        await withMockServer((req, res) => {
            if (req.url === '/api/chat' && req.method === 'POST') {
                let raw = '';
                req.on('data', chunk => { raw += chunk; });
                req.on('end', () => {
                    capturedBody = JSON.parse(raw) as Record<string, unknown>;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: { content: '{"reply":"ok"}' } }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        }, async (ollamaUrl) => {
            const content = await ollamaChat(ollamaUrl, 'llama3.2:3b', [
                { role: 'user', content: 'hi' },
            ], { jsonFormat: true });
            assert.equal(content, '{"reply":"ok"}');
            const opts = (capturedBody as { options?: { temperature?: number; num_predict?: number } } | null)?.options;
            assert.equal(opts?.temperature, OLLAMA_DEFAULT_TEMPERATURE);
            assert.equal(opts?.num_predict, OLLAMA_DEFAULT_NUM_PREDICT);
        });
    });
});

describe('Semantic sidecar supervisor hardening', () => {
    it('rejects stale or missing instance tokens when expectInstance is required', async () => {
        let healthPayload: Record<string, unknown> = { status: 'ok', instance: 'stale-orphan-token' };

        await withMockServer((req, res) => {
            if (req.url === '/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(healthPayload));
                return;
            }
            res.writeHead(404);
            res.end();
        }, async (baseUrl) => {
            // Mismatched token rejected
            const stale = await checkSemanticLayerHealth(baseUrl, 1000, { expectInstance: 'current-token' });
            assert.equal(stale.available, false);

            // Missing token rejected
            healthPayload = { status: 'ok' };
            const missing = await checkSemanticLayerHealth(baseUrl, 1000, { expectInstance: 'current-token' });
            assert.equal(missing.available, false);

            // Matching token accepted
            healthPayload = { status: 'ok', instance: 'current-token' };
            const valid = await checkSemanticLayerHealth(baseUrl, 1000, { expectInstance: 'current-token' });
            assert.equal(valid.available, true);
        });
    });

    it('computes bounded exponential restart backoff delays', () => {
        assert.equal(computeRestartDelayMs(1), 2000);
        assert.equal(computeRestartDelayMs(2), 4000);
        assert.equal(computeRestartDelayMs(3), 8000);
        assert.equal(computeRestartDelayMs(4), 16000);
        assert.equal(computeRestartDelayMs(5), 30000);
        assert.equal(computeRestartDelayMs(10), 30000);
    });
});
