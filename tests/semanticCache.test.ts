import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AiActionContext, AiBusinessSnapshot } from '../types.ts';
import { mapDataKeysToCacheDomains, buildChatRagChunks } from '../server/services/ai/ragChunks.ts';
import { extractIntentTemplate, hydrateTemplate, type IntentTemplate } from '../server/services/ai/templateCache.ts';
import { CircuitBreakerRegistry, createAiRouter } from '../server/services/ai/index.ts';
import { initDb, closeDb, clearAllData } from '../server/db.ts';
import {
    createDataRoutes,
    setSemanticInvalidateHook,
} from '../server/routes/data.ts';
import type { SemanticInvalidateRequest } from '../server/services/ai/semanticLayerClient.ts';

function makeSnapshot(overrides: Partial<AiBusinessSnapshot> = {}): AiBusinessSnapshot {
    return {
        period: 'Last 30 Days',
        periodStartDate: '2026-11-29',
        periodEndDate: '2026-12-29',
        asOfDate: '2026-12-29',
        currency: 'INR',
        sales: {
            revenueExTax: 125000,
            returnsValue: 4000,
            cogs: 80000,
            grossProfit: 45000,
            operatingExpenses: 15000,
            netProfit: 30000,
            grossMarginPct: 36,
            netMarginPct: 24,
            transactionCount: 14,
            ...(overrides.sales ?? {}),
        },
        momGrowth: overrides.momGrowth !== undefined ? overrides.momGrowth : { month: '2026-12', growthPercent: 12.5 },
        salesTrend: overrides.salesTrend ?? [{ month: '2026-12', grossRevenue: 147500, transactionCount: 14 }],
        topProducts: overrides.topProducts ?? [{ name: 'Exide 150Ah', quantitySold: 6, lineRevenueExTax: 60000 }],
        inventory: {
            lowStockProductCount: 3,
            slowMovingProductCount: 2,
            ...(overrides.inventory ?? {}),
        },
        receivables: {
            overdueInvoiceCount: 4,
            upcomingDueInvoiceCount: 2,
            agingAmountInr: { current: 18000, days31_60: 7000, days61_90: 3000, over90: 2000, total: 30000 },
            ...(overrides.receivables ?? {}),
        },
        payables: {
            overdueBillCount: 1,
            upcomingDueBillCount: 3,
            agingAmountInr: { current: 22000, days31_60: 5000, days61_90: 0, over90: 0, total: 27000 },
            ...(overrides.payables ?? {}),
        },
        ...overrides,
    };
}

function makeActionContext(overrides: Partial<AiActionContext> = {}): AiActionContext {
    return {
        allowedPages: ['Dashboard', 'Sales', 'Purchases', 'Reports', 'Products'],
        expenseCategories: ['Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other'],
        paymentMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
        voucherMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
        parties: [
            { type: 'Customer', id: 'cust-1', name: 'Ravi Motors' },
            { type: 'Supplier', id: 'sup-1', name: 'Exide Distributors' },
        ],
        cashBalance: 18500,
        bankBalance: 94200,
        defaultFirmId: 'firm-1',
        exampleUtterances: [],
        ...overrides,
    };
}

describe('domain mapping & RAG chunk tagging', () => {
    it('maps transactions and inventory writes to their distinct semantic cache domains', () => {
        assert.deepEqual(mapDataKeysToCacheDomains(['transactions']), ['actions', 'receivables', 'sales']);
        assert.deepEqual(mapDataKeysToCacheDomains(['inventory']), ['inventory']);
        assert.deepEqual(mapDataKeysToCacheDomains(['purchases']), ['actions', 'inventory', 'payables']);
        assert.deepEqual(mapDataKeysToCacheDomains(['appNotifications']), []);
    });

    it('tags snapshot and action chunks with canonical cache_domain metadata', () => {
        const chunks = buildChatRagChunks(makeSnapshot(), makeActionContext());
        const byId = new Map(chunks.map(c => [c.id, c.metadata?.cache_domain]));
        assert.equal(byId.get('snapshot-sales-profitability'), 'sales');
        assert.equal(byId.get('snapshot-sales-trend'), 'sales');
        assert.equal(byId.get('snapshot-top-products'), 'sales');
        assert.equal(byId.get('snapshot-inventory'), 'inventory');
        assert.equal(byId.get('snapshot-receivables'), 'receivables');
        assert.equal(byId.get('snapshot-payables'), 'payables');
        assert.equal(byId.get('action-context'), 'actions');
    });
});

describe('Tier 2 intent template extraction, guards, and slot hydration', () => {
    it('extracts a repeatable KPI template and hydrates updated live revenue after a new sale', () => {
        const snapshot1 = makeSnapshot();
        const actionCtx = makeActionContext();
        const initialReply = 'Your total revenue for Last 30 Days is ₹1,25,000 across 14 completed sales.';

        const template = extractIntentTemplate(
            'What is my total revenue?',
            { reply: initialReply },
            snapshot1,
            actionCtx,
        );
        assert.ok(template, 'expected a metric template to be extracted');
        assert.equal(template.kind, 'metric');
        assert.ok(template.replyTemplate.includes('{{sales.revenueExTax:inr}}'));
        assert.ok(template.requiredSlots.includes('sales.revenueExTax'));

        // Simulate a new sale updating revenueExTax and transactionCount
        const snapshot2 = makeSnapshot({
            sales: {
                ...snapshot1.sales,
                revenueExTax: 245000,
                transactionCount: 19,
            },
        });

        const hydrated = hydrateTemplate(template, snapshot2, actionCtx);
        assert.equal(hydrated.ok, true);
        if (hydrated.ok === true) {
            assert.ok(hydrated.result.reply.includes('₹2,45,000'));
            assert.ok(hydrated.result.reply.includes('19'));
            assert.ok(!hydrated.result.reply.includes('{{'));
        }
    });

    it('fails polarity guard when momGrowth.growthPercent flips from positive to negative', () => {
        const positiveSnapshot = makeSnapshot({ momGrowth: { month: '2026-12', growthPercent: 12.5 } });
        const actionCtx = makeActionContext();

        const template = extractIntentTemplate(
            'How is my month-over-month growth?',
            { reply: 'Revenue grew by 12.5% month-over-month.' },
            positiveSnapshot,
            actionCtx,
        );
        assert.ok(template);
        assert.ok(
            template.guards.some(g => g.slot === 'momGrowth.growthPercent' && g.op === 'gt' && g.value === 0),
            'expected positive polarity guard on momGrowth.growthPercent',
        );

        const negativeSnapshot = makeSnapshot({ momGrowth: { month: '2026-12', growthPercent: -4.2 } });
        const hydrated = hydrateTemplate(template, negativeSnapshot, actionCtx);
        assert.equal(hydrated.ok, false);
        if (hydrated.ok === false) {
            assert.equal(hydrated.reason, 'guard_failed');
        }
    });

    it('skips hydration when a required snapshot field is missing or null', () => {
        const template: IntentTemplate = {
            version: 1,
            kind: 'metric',
            replyTemplate: 'Net margin is {{sales.netMarginPct:pct}} for {{period:text}}.',
            requiredSlots: ['sales.netMarginPct', 'period'],
            guards: [],
            domains: ['sales'],
        };

        const missingMargin = makeSnapshot({
            sales: { ...makeSnapshot().sales, netMarginPct: null },
        });
        const hydrated = hydrateTemplate(template, missingMargin, makeActionContext());
        assert.equal(hydrated.ok, false);
        if (hydrated.ok === false) {
            assert.equal(hydrated.reason, 'missing_slot');
        }
    });

    it('rejects templates with unknown party names or customer PII', () => {
        const unsafeTemplate: IntentTemplate = {
            version: 1,
            kind: 'navigation',
            replyTemplate: 'Opening voucher for Phantom Corp.',
            actionsTemplate: [
                {
                    type: 'open_voucher_form',
                    voucherType: 'Receipt',
                    partyType: 'Customer',
                    partyName: 'Phantom Corp',
                },
            ],
            requiredSlots: [],
            guards: [],
            domains: ['actions'],
        };

        const hydrated = hydrateTemplate(unsafeTemplate, makeSnapshot(), makeActionContext());
        assert.equal(hydrated.ok, false);
        if (hydrated.ok === false) {
            assert.equal(hydrated.reason, 'unsafe_action');
        }
    });

    it('extracts and hydrates pure navigation templates safely', () => {
        const template = extractIntentTemplate(
            'Open reports page',
            { reply: 'Opening Reports.', actions: [{ type: 'navigate', page: 'Reports' }] },
            makeSnapshot(),
            makeActionContext(),
        );
        assert.ok(template);
        assert.equal(template.kind, 'navigation');

        const hydrated = hydrateTemplate(template, makeSnapshot(), makeActionContext());
        assert.equal(hydrated.ok, true);
        if (hydrated.ok === true) {
            assert.equal(hydrated.result.actions?.[0]?.type, 'navigate');
        }
    });
});

describe('Tier 2 templates never carry figures or claims that hydration cannot refresh', () => {
    const unsafeReplies = [
        ['an unparameterized amount', 'Total revenue is ₹1,25,000 and Exide brought in ₹60,000.'],
        ['a product ranking', 'Total revenue is ₹1,25,000, led by Exide 150Ah.'],
        ['a trend without a growth slot', 'Total revenue is ₹1,25,000, up from the previous month.'],
        ['a zero claim without a count slot', 'Total revenue is ₹1,25,000 with no overdue invoices.'],
        ['a spelled-out number', 'Total revenue is ₹1,25,000 from two big orders.'],
    ] as const;
    for (const [label, reply] of unsafeReplies) {
        it(`refuses to template ${label}`, () => {
            assert.equal(
                extractIntentTemplate('What is my total revenue?', { reply }, makeSnapshot(), makeActionContext()),
                null,
            );
        });
    }

    it('does not answer a payables question with a receivables template', () => {
        const template = extractIntentTemplate(
            'What are my total receivables?',
            { reply: 'Total outstanding is ₹30,000.' },
            makeSnapshot({ sales: { ...makeSnapshot().sales, netProfit: 31000 } }),
            makeActionContext(),
        );
        assert.ok(template);
        const same = hydrateTemplate(template, makeSnapshot(), makeActionContext(), 'Show me the total receivables');
        assert.equal(same.ok, true);
        const other = hydrateTemplate(template, makeSnapshot(), makeActionContext(), 'What are my total payables?');
        assert.equal(other.ok, false);
        if (other.ok === false) assert.equal(other.reason, 'query_mismatch');
    });
});

describe('cached actions pass the same server validation as fresh ones', () => {
    it('rejects a template whose page the current role may not open', () => {
        const template: IntentTemplate = {
            version: 1,
            kind: 'navigation',
            replyTemplate: 'Opening Reports.',
            actionsTemplate: [{ type: 'navigate', page: 'Reports' }],
            requiredSlots: [],
            guards: [],
            domains: ['actions'],
        };
        assert.equal(hydrateTemplate(template, makeSnapshot(), makeActionContext()).ok, true);
        for (const allowedPages of [['Sales'], []] as AiActionContext['allowedPages'][]) {
            const denied = hydrateTemplate(template, makeSnapshot(), makeActionContext({ allowedPages }));
            assert.equal(denied.ok, false);
            if (denied.ok === false) assert.equal(denied.reason, 'unsafe_action');
        }
    });

    it('never templates a reply whose action was rejected', () => {
        assert.equal(
            extractIntentTemplate(
                'Total revenue',
                { reply: 'Total revenue is ₹1,25,000.', rejectedActions: [{ type: 'navigate', reason: 'not allowed' }] },
                makeSnapshot(),
                makeActionContext(),
            ),
            null,
        );
    });
});

describe('server/routes/data.ts write invalidation hooks', () => {
    let tmpDir: string;
    const calls: SemanticInvalidateRequest[] = [];

    function mockRes() {
        let statusCode = 200;
        let jsonBody: unknown;
        return {
            status(code: number) { statusCode = code; return this; },
            json(body: unknown) { jsonBody = body; return this; },
            getStatus: () => statusCode,
            getBody: () => jsonBody,
        };
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-cache-test-'));
        process.env.DATABASE_PATH = path.join(tmpDir, 'test.sqlite');
        initDb();
        clearAllData();
        calls.length = 0;
        setSemanticInvalidateHook(async (req) => {
            calls.push(req);
        });
    });

    afterEach(() => {
        setSemanticInvalidateHook(null);
        clearAllData();
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('invalidates only mapped domains on putDataHandler for transactions vs inventory', () => {
        const { putDataHandler } = createDataRoutes();
        const res1 = mockRes();
        putDataHandler(
            { params: { key: 'transactions' }, body: { value: [{ id: 't1' }], version: 0 } } as never,
            res1 as never,
        );
        assert.equal(res1.getStatus(), 200);
        assert.deepEqual(calls[0], { domains: ['actions', 'receivables', 'sales'] });

        const res2 = mockRes();
        putDataHandler(
            { params: { key: 'inventory' }, body: { value: [{ id: 'i1' }], version: 0 } } as never,
            res2 as never,
        );
        assert.equal(res2.getStatus(), 200);
        assert.deepEqual(calls[1], { domains: ['inventory'] });
    });

    it('invalidates union of domains on bulkImportHandler and all domains on resetDataHandler', () => {
        const { bulkImportHandler, resetDataHandler } = createDataRoutes();
        const resImport = mockRes();
        bulkImportHandler(
            { body: { inventory: [], purchases: [], expectedVersions: { inventory: 0, purchases: 0 } }, user: { username: 'admin', role: 'admin' } } as never,
            resImport as never,
        );
        assert.equal(resImport.getStatus(), 200);
        assert.deepEqual(calls[0], { domains: ['actions', 'inventory', 'payables'] });

        const resReset = mockRes();
        resetDataHandler(
            { body: { confirmText: 'RESET' }, user: { username: 'admin', role: 'admin' } } as never,
            resReset as never,
        );
        assert.equal(resReset.getStatus(), 200);
        assert.deepEqual(calls[1], { all: true });
    });

    it('never blocks or fails ERP writes when semantic layer invalidation rejects', () => {
        setSemanticInvalidateHook(async () => {
            throw new Error('semantic layer offline');
        });
        const { putDataHandler } = createDataRoutes();
        const res = mockRes();
        putDataHandler(
            { params: { key: 'inventory' }, body: { value: [{ id: 'i2' }], version: 0 } } as never,
            res as never,
        );
        assert.equal(res.getStatus(), 200);
        assert.equal((res.getBody() as { ok: boolean }).ok, true);
    });
});

describe('AI router integration with semantic layer (clean queries, Tier 2 hydration, fallback, feedback)', () => {
    let semanticServer: http.Server;
    let ollamaServer: http.Server;
    let semanticUrl: string;
    let ollamaUrl: string;

    const queryPayloads: Record<string, unknown>[] = [];
    const feedbackPayloads: Record<string, unknown>[] = [];
    const storedTemplates: Record<string, unknown>[] = [];
    let nextQueryHandler: (body: Record<string, unknown>) => Record<string, unknown>;

    beforeEach(async () => {
        queryPayloads.length = 0;
        feedbackPayloads.length = 0;
        storedTemplates.length = 0;

        ollamaServer = http.createServer((req, res) => {
            if (req.url === '/api/tags') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ models: [{ name: 'llama3.2:3b' }] }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>(resolve => ollamaServer.listen(0, '127.0.0.1', resolve));
        const oAddr = ollamaServer.address() as { port: number };
        ollamaUrl = `http://127.0.0.1:${oAddr.port}`;

        semanticServer = http.createServer((req, res) => {
            let raw = '';
            req.on('data', chunk => { raw += chunk; });
            req.on('end', () => {
                const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (req.url === '/v1/query') {
                    queryPayloads.push(body);
                    res.end(JSON.stringify(nextQueryHandler(body)));
                } else if (req.url === '/v1/cache/feedback') {
                    feedbackPayloads.push(body);
                    res.end(JSON.stringify({ status: 'ok' }));
                } else if (req.url === '/v1/cache/templates') {
                    storedTemplates.push(body);
                    res.end(JSON.stringify({ status: 'ok', entry_id: 'tpl-1' }));
                } else {
                    res.end(JSON.stringify({ status: 'ok' }));
                }
            });
        });
        await new Promise<void>(resolve => semanticServer.listen(0, '127.0.0.1', resolve));
        const sAddr = semanticServer.address() as { port: number };
        semanticUrl = `http://127.0.0.1:${sAddr.port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => semanticServer.close(() => resolve()));
        await new Promise<void>(resolve => ollamaServer.close(() => resolve()));
    });

    it('sends clean query without JSON suffix, hydrates Tier 2 template on hit, and sends feedback', async () => {
        const provider = createAiRouter({
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'llama3.2-vision',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        }, { breakers: new CircuitBreakerRegistry() });

        // 1. Cache miss -> returns inference response and stores extracted template
        nextQueryHandler = () => ({
            response: JSON.stringify({
                reply: 'Total revenue for Last 30 Days is ₹1,25,000 across 14 completed sales.',
            }),
            cache_hit: false,
            model_id: 'llama3.2:3b',
            complexity_score: 0.2,
            semantic_latency_ms: 4,
            total_latency_ms: 120,
            diagnostics: {},
        });

        const snap1 = makeSnapshot();
        const res1 = await provider.chat([{ role: 'user', content: 'What is my total revenue?' }], snap1, makeActionContext());
        assert.ok(res1.reply.includes('₹1,25,000'));
        assert.equal(queryPayloads[0]?.query, 'What is my total revenue?');
        assert.equal(queryPayloads[0]?.allow_template_cache, true);

        // Allow fire-and-forget template store to arrive
        await new Promise(r => setTimeout(r, 30));
        assert.equal(storedTemplates.length, 1);

        // 2. Subsequent single-turn query after new sale -> hits Tier 2 template and hydrates updated revenue
        const savedTemplate = storedTemplates[0]!.template as Record<string, unknown>;
        nextQueryHandler = () => ({
            response: '',
            cache_hit: true,
            cache_tier: 'template',
            entry_id: 'tpl-entry-42',
            template: savedTemplate,
            model_id: 'template-cache',
            complexity_score: 0,
            semantic_latency_ms: 2,
            total_latency_ms: 2,
            diagnostics: { cache_similarity: 0.97 },
        });

        const snap2 = makeSnapshot({
            sales: { ...snap1.sales, revenueExTax: 310000, transactionCount: 22 },
        });
        const res2 = await provider.chat([{ role: 'user', content: 'Show total revenue' }], snap2, makeActionContext());
        assert.ok(res2.reply.includes('₹3,10,000'));
        assert.ok(res2.reply.includes('22'));

        await new Promise(r => setTimeout(r, 30));
        assert.equal(feedbackPayloads.length, 1);
        assert.equal(feedbackPayloads[0]?.entry_id, 'tpl-entry-42');
        assert.equal(feedbackPayloads[0]?.was_valid, true);
        assert.equal(feedbackPayloads[0]?.similarity, 0.97);
    });

    it('skips Tier 2 template and runs normal inference when polarity guard fails', async () => {
        const provider = createAiRouter({
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'llama3.2-vision',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        }, { breakers: new CircuitBreakerRegistry() });

        const guardedTemplate: IntentTemplate = {
            version: 1,
            kind: 'metric',
            replyTemplate: 'Revenue grew by {{momGrowth.growthPercent:pct}} this month.',
            requiredSlots: ['momGrowth.growthPercent'],
            guards: [{ slot: 'momGrowth.growthPercent', op: 'gt', value: 0 }],
            domains: ['sales'],
        };

        nextQueryHandler = (body) => {
            if (body.skip_cache) {
                return {
                    response: JSON.stringify({ reply: 'Revenue declined by -4.2% this month.' }),
                    cache_hit: false,
                    model_id: 'llama3.2:3b',
                    complexity_score: 0.3,
                    semantic_latency_ms: 3,
                    total_latency_ms: 95,
                    diagnostics: {},
                };
            }
            return {
                response: '',
                cache_hit: true,
                cache_tier: 'template',
                entry_id: 'tpl-growth-1',
                template: guardedTemplate as unknown as Record<string, unknown>,
                model_id: 'template-cache',
                complexity_score: 0,
                semantic_latency_ms: 2,
                total_latency_ms: 2,
                diagnostics: { cache_similarity: 0.95 },
            };
        };

        const negativeSnap = makeSnapshot({ momGrowth: { month: '2026-12', growthPercent: -4.2 } });
        const result = await provider.chat([{ role: 'user', content: 'How is revenue growth?' }], negativeSnap, makeActionContext());

        assert.equal(result.reply, 'Revenue declined by -4.2% this month.');
        assert.equal(queryPayloads.length, 2);
        assert.equal(queryPayloads[1]?.skip_cache, true);
        assert.equal(queryPayloads[1]?.allow_template_cache, false);
    });

    it('restricts multi-turn chat to Tier 1 with session_id isolation', async () => {
        const provider = createAiRouter({
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'llama3.2-vision',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        }, { breakers: new CircuitBreakerRegistry() });

        nextQueryHandler = () => ({
            response: JSON.stringify({ reply: 'Follow-up answer.' }),
            cache_hit: false,
            model_id: 'llama3.2:3b',
            complexity_score: 0.4,
            semantic_latency_ms: 3,
            total_latency_ms: 80,
            diagnostics: {},
        });

        await provider.chat(
            [
                { role: 'user', content: 'What is my revenue?' },
                { role: 'assistant', content: '₹1,25,000.' },
                { role: 'user', content: 'Compare that to last month' },
            ],
            makeSnapshot(),
            makeActionContext(),
            { sessionId: 'sess-abc' },
        );

        assert.equal(queryPayloads[0]?.allow_template_cache, false);
        assert.equal(queryPayloads[0]?.session_id, 'sess-abc');
    });

    it('scopes cached entries to the exact date window and re-infers cached money-writing actions', async () => {
        const provider = createAiRouter({
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'llama3.2-vision',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        }, { breakers: new CircuitBreakerRegistry() });
        const expense = (amount: number) => JSON.stringify({
            reply: 'Expense ready to confirm.',
            actions: [{ type: 'add_expense', category: 'Rent', amount, description: 'Shop rent', paymentMethod: 'Cash' }],
        });
        nextQueryHandler = (body) => ({
            response: body.skip_cache ? expense(5000) : expense(500),
            cache_hit: !body.skip_cache,
            cache_tier: body.skip_cache ? undefined : 'exact',
            entry_id: 'exact-1',
            model_id: 'm',
            complexity_score: 0,
            semantic_latency_ms: 1,
            total_latency_ms: 1,
            diagnostics: {},
        });

        const ask = [{ role: 'user' as const, content: 'Log rent 5000 cash' }];
        const result = await provider.chat(ask, makeSnapshot(), makeActionContext());
        const action = result.actions?.[0];
        assert.equal(action?.type === 'add_expense' ? action.amount : undefined, 5000);
        assert.equal(result.meta?.cacheHit, false);

        await provider.chat(ask, makeSnapshot({ periodStartDate: '2026-11-30', periodEndDate: '2026-12-30' }), makeActionContext());
        assert.notEqual(queryPayloads[0]?.cache_scope, queryPayloads[2]?.cache_scope);
        assert.equal(storedTemplates.length, 0);
    });

    it('applies the current role to a Tier 1 hit', async () => {
        const provider = createAiRouter({
            enabled: true,
            provider: 'ollama',
            geminiModel: 'gemini-2.0-flash',
            ollamaBaseUrl: ollamaUrl,
            ollamaVisionModel: 'llama3.2-vision',
            ollamaTextModel: 'llama3.2:3b',
            semanticLayerEnabled: true,
            semanticLayerUrl: semanticUrl,
            allowCloudFallback: false,
        }, { breakers: new CircuitBreakerRegistry() });
        nextQueryHandler = () => ({
            response: JSON.stringify({ reply: 'Opening Reports.', actions: [{ type: 'navigate', page: 'Reports' }] }),
            cache_hit: true,
            cache_tier: 'exact',
            entry_id: 'exact-2',
            model_id: 'cache',
            complexity_score: 0,
            semantic_latency_ms: 1,
            total_latency_ms: 1,
            diagnostics: {},
        });
        const result = await provider.chat(
            [{ role: 'user', content: 'Open reports page' }],
            makeSnapshot(),
            makeActionContext({ allowedPages: ['Sales'] }),
        );
        assert.equal(result.actions, undefined);
        assert.equal(result.rejectedActions?.[0]?.type, 'navigate');
    });
});
