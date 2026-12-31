import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AiActionContext, AiBusinessSnapshot, AiChatMessage } from '../types.ts';
import {
    buildActionContextRagChunk,
    buildChatHistoryMessages,
    buildChatRagChunks,
    buildInsightsRagChunks,
    buildSnapshotRagChunks,
    classifyChatIntent,
} from '../server/services/ai/ragChunks.ts';
import { semanticLayerQuery } from '../server/services/ai/semanticLayerClient.ts';
import { CircuitBreakerRegistry, createAiRouter } from '../server/services/ai/index.ts';
import type { ResolvedAiSettings } from '../server/services/ai/types.ts';

const SAMPLE_SNAPSHOT: AiBusinessSnapshot = {
    period: 'Last 30 Days',
    periodStartDate: '2026-11-29',
    periodEndDate: '2026-12-29',
    asOfDate: '2026-12-29',
    currency: 'INR',
    sales: {
        revenueExTax: 500000,
        returnsValue: 15000,
        cogs: 350000,
        grossProfit: 150000,
        operatingExpenses: 40000,
        netProfit: 110000,
        grossMarginPct: 30,
        netMarginPct: 22,
        transactionCount: 48,
    },
    momGrowth: { month: '2026-12', growthPercent: 8.5 },
    salesTrend: [
        { month: '2026-11', grossRevenue: 540000, transactionCount: 44 },
        { month: '2026-12', grossRevenue: 585000, transactionCount: 48 },
    ],
    topProducts: [{ name: 'Exide IT500', quantitySold: 20, lineRevenueExTax: 240000 }],
    inventory: { lowStockProductCount: 3, slowMovingProductCount: 2 },
    receivables: {
        overdueInvoiceCount: 4,
        upcomingDueInvoiceCount: 2,
        agingAmountInr: { current: 40000, days31_60: 25000, days61_90: 10000, over90: 5000, total: 80000 },
    },
    payables: {
        overdueBillCount: 2,
        upcomingDueBillCount: 1,
        agingAmountInr: { current: 30000, days31_60: 15000, days61_90: 0, over90: 0, total: 45000 },
    },
};

const SAMPLE_ACTION_CONTEXT: AiActionContext = {
    allowedPages: ['Dashboard', 'Sales', 'Products', 'Reports'],
    expenseCategories: ['Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other'],
    paymentMethods: ['Cash', 'UPI', 'Card', 'Bank Transfer'],
    voucherMethods: ['Cash', 'UPI', 'Card', 'Bank Transfer'],
    parties: [
        { type: 'Supplier', id: 'sup-1|9876543210', name: 'Exide Distributors' },
        { type: 'Customer', id: 'cust-1|9123456789', name: 'Sharma Auto' },
    ],
    cashBalance: 25000,
    bankBalance: 180000,
    defaultFirmId: 'firm-1',
    exampleUtterances: ['Log rent 15000 via UPI', 'Open Reports'],
};

const SAMPLE_MESSAGES: AiChatMessage[] = [
    { role: 'user', content: 'Which suppliers are overdue?' },
    { role: 'assistant', content: 'There are 2 overdue supplier bills totaling INR 15,000.' },
    { role: 'user', content: 'Open Reports page for this month' },
];

describe('ragChunks structured domain and message splitting', () => {
    it('emits all 6 structured snapshot domain chunks', () => {
        const chunks = buildSnapshotRagChunks(SAMPLE_SNAPSHOT);
        assert.equal(chunks.length, 6);
        assert.deepEqual(
            chunks.map(c => c.metadata?.domain),
            ['sales-profitability', 'sales-trend', 'top-products', 'inventory', 'receivables', 'payables'],
        );
        assert.equal(buildInsightsRagChunks(SAMPLE_SNAPSHOT).length, 6);
    });

    it('emits compact always-included action metadata without UI example utterances or verbose party IDs', () => {
        const chunk = buildActionContextRagChunk(SAMPLE_ACTION_CONTEXT);
        assert.equal(chunk.id, 'action-context');
        assert.equal(chunk.metadata?.type, 'action_context');
        assert.equal(chunk.metadata?.always_include, true);
        assert.ok(!chunk.text.includes('exampleUtterances'));
        assert.ok(!chunk.text.includes('9876543210'));
        assert.ok(chunk.text.includes('Exide Distributors'));
        assert.ok(chunk.text.includes('Sharma Auto'));
    });

    it('splits ordered chat history messages separately from chat RAG chunks', () => {
        const ragChunks = buildChatRagChunks(SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(ragChunks.length, 7); // 6 snapshot domains + 1 compact action-context
        assert.ok(ragChunks.every(c => c.metadata?.type !== 'chat_history'));

        const history = buildChatHistoryMessages(SAMPLE_MESSAGES);
        assert.deepEqual(history, [
            { role: 'user', content: 'Which suppliers are overdue?' },
            { role: 'assistant', content: 'There are 2 overdue supplier bills totaling INR 15,000.' },
        ]);
    });

    it('classifies chat intents deterministically', () => {
        assert.equal(classifyChatIntent('Open Reports page'), 'chat_action');
        assert.equal(classifyChatIntent('Log rent expense 15000 via UPI'), 'chat_action');
        assert.equal(classifyChatIntent('Compare gross margin and overdue supplier aging'), 'chat_analytics');
        assert.equal(classifyChatIntent('How many batteries are low stock?'), 'chat_lookup');
    });
});

describe('semanticLayerClient and AI router intent/message propagation', () => {
    const servers: http.Server[] = [];

    afterEach(async () => {
        while (servers.length > 0) {
            const srv = servers.pop()!;
            await new Promise<void>(resolve => srv.close(() => resolve()));
        }
    });

    async function startMockServer(
        handler: (req: http.IncomingMessage, body: string) => { status?: number; json: unknown },
    ): Promise<string> {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const result = handler(req, raw);
                res.statusCode = result.status ?? 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(result.json));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        return `http://127.0.0.1:${addr.port}`;
    }

    it('forwards intent, ordered messages, and response_format to POST /v1/query', async () => {
        const capturedPayloads: Record<string, unknown>[] = [];
        const url = await startMockServer((req, body) => {
            assert.equal(req.url, '/v1/query');
            capturedPayloads.push(JSON.parse(body) as Record<string, unknown>);
            return {
                json: {
                    response: '{"reply":"ok"}',
                    cache_hit: false,
                    model_id: 'llama3.2:3b',
                    complexity_score: 0.55,
                    semantic_latency_ms: 4.2,
                    total_latency_ms: 42.0,
                    diagnostics: {},
                },
            };
        });

        await semanticLayerQuery(url, {
            query: 'Open Reports',
            intent: 'chat_action',
            messages: [{ role: 'user', content: 'Hi' }],
            response_format: 'json',
            rag_chunks: [],
        });

        const captured = capturedPayloads[0];
        assert.ok(captured);
        assert.equal(captured.intent, 'chat_action');
        assert.equal(captured.response_format, 'json');
        assert.deepEqual(captured.messages, [{ role: 'user', content: 'Hi' }]);
    });

    it('sends insights intent, all 6 snapshot chunks, and response_format json from generateInsights', async () => {
        const capturedSemanticPayloads: Record<string, unknown>[] = [];
        const semanticUrl = await startMockServer((_req, body) => {
            capturedSemanticPayloads.push(JSON.parse(body) as Record<string, unknown>);
            return {
                json: {
                    response: JSON.stringify({
                        highlights: ['Revenue reached INR 500,000'],
                        risks: ['4 overdue receivables'],
                        suggestedActions: ['Follow up on overdue invoices'],
                    }),
                    cache_hit: false,
                    model_id: 'llama3.1:8b',
                    complexity_score: 0.9,
                    semantic_latency_ms: 3.1,
                    total_latency_ms: 80.0,
                    diagnostics: {},
                },
            };
        });

        const ollamaUrl = await startMockServer((req) => {
            if (req.url === '/api/tags') {
                return { json: { models: [{ name: 'llama3.2:3b' }] } };
            }
            return { status: 500, json: { error: 'should not be called when semantic layer succeeds' } };
        });

        const settings: ResolvedAiSettings = {
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'auto',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        };

        const provider = createAiRouter(settings, { breakers: new CircuitBreakerRegistry() });
        const insights = await provider.generateInsights(SAMPLE_SNAPSHOT, 'Last 30 Days');

        assert.equal(insights.highlights.length, 1);
        const capturedSemantic = capturedSemanticPayloads[0];
        assert.ok(capturedSemantic);
        assert.equal(capturedSemantic.intent, 'insights');
        assert.equal(capturedSemantic.response_format, 'json');
        assert.equal((capturedSemantic.rag_chunks as unknown[]).length, 6);
        assert.equal((capturedSemantic.messages as unknown[]).length, 1);
    });

    it('sends explicit chat intent, ordered prior messages, compact action chunk, and falls back to direct Ollama on failure', async () => {
        const capturedSemanticPayloads: Record<string, unknown>[] = [];
        let failSemantic = false;
        const semanticUrl = await startMockServer((_req, body) => {
            capturedSemanticPayloads.push(JSON.parse(body) as Record<string, unknown>);
            if (failSemantic) {
                return { status: 503, json: { detail: 'unavailable' } };
            }
            return {
                json: {
                    response: JSON.stringify({
                        reply: 'Opening Reports page.',
                        actions: [{ type: 'navigate', page: 'Reports' }],
                    }),
                    cache_hit: false,
                    model_id: 'llama3.2:3b',
                    complexity_score: 0.55,
                    semantic_latency_ms: 3.5,
                    total_latency_ms: 55.0,
                    diagnostics: {},
                },
            };
        });

        let directOllamaCalled = false;
        const ollamaUrl = await startMockServer((req) => {
            if (req.url === '/api/tags') {
                return { json: { models: [{ name: 'llama3.2:3b' }] } };
            }
            if (req.url === '/api/chat') {
                directOllamaCalled = true;
                return {
                    json: {
                        message: { content: JSON.stringify({ reply: 'Fallback reply', actions: [] }) },
                    },
                };
            }
            return { status: 404, json: {} };
        });

        const settings: ResolvedAiSettings = {
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'auto',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        };

        const provider = createAiRouter(settings, { breakers: new CircuitBreakerRegistry() });
        const res = await provider.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(res.reply, 'Opening Reports page.');
        const capturedSemantic = capturedSemanticPayloads[0];
        assert.ok(capturedSemantic);
        assert.equal(capturedSemantic.intent, 'chat_action');
        assert.equal(capturedSemantic.response_format, 'json');
        assert.deepEqual(capturedSemantic.messages, [
            { role: 'user', content: 'Which suppliers are overdue?' },
            { role: 'assistant', content: 'There are 2 overdue supplier bills totaling INR 15,000.' },
        ]);
        assert.equal((capturedSemantic.rag_chunks as unknown[]).length, 7);
        assert.equal(directOllamaCalled, false);

        // Verify direct Ollama fallback remains intact when semantic layer fails.
        failSemantic = true;
        const fallbackRes = await provider.chat(SAMPLE_MESSAGES, SAMPLE_SNAPSHOT, SAMPLE_ACTION_CONTEXT);
        assert.equal(fallbackRes.reply, 'Fallback reply');
        assert.equal(directOllamaCalled, true);
    });
});
