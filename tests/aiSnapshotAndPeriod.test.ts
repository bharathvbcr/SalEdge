/**
 * Unit and integration tests for:
 * - Local-date formatting in buildAiBusinessSnapshot (IST / timezone-safe via toDateKey)
 * - Server-side snapshot parity with SQLite app_data
 * - Deterministic chat period inference (inferReportPeriodFromMessage)
 * - RAG chunk generation compatibility for Ollama semantic caching
 * - /api/ai/chat and /api/ai/insights route handlers (server snapshots + legacy fallback)
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';
import type {
    AiActionContext,
    Expense,
    InventoryItem,
    ProductType,
    Purchase,
    Supplier,
    Transaction,
} from '../types.ts';
import { buildAiBusinessSnapshot } from '../utils/aiBusinessSnapshot.ts';
import { toDateKey } from '../utils/reportPeriods.ts';
import {
    inferReportPeriodFromMessage,
    isValidReportPeriod,
    parseReferenceDateKey,
} from '../server/services/ai/periodParser.ts';
import { buildSnapshotRagChunks } from '../server/services/ai/ragChunks.ts';

const TMP_DB = path.join(os.tmpdir(), `saledge-ai-snapshot-test-${process.pid}.sqlite`);
process.env.DATABASE_PATH = TMP_DB;

for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
}

const { initDb, setData, closeDb } = await import('../server/db.ts');
const { buildServerAiBusinessSnapshot } = await import('../server/services/ai/serverSnapshot.ts');
const { createAiRoutes } = await import('../server/routes/ai.ts');

initDb();
const { chatHandler, insightsHandler } = createAiRoutes();

const SAMPLE_PRODUCT_TYPES: ProductType[] = [
    {
        id: 'pt-1',
        brandName: 'Exide',
        name: 'InvaMaster 150Ah',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V' },
        lowStockThreshold: 5,
    },
];

const SAMPLE_SUPPLIERS: Supplier[] = [
    {
        id: 'sup-1',
        name: 'Exide Distributors',
        contactPerson: 'Raj',
        phone: '9999999999',
    },
];

const SAMPLE_INVENTORY: InventoryItem[] = [
    {
        id: 'inv-1',
        firmId: 'shared',
        productTypeId: 'pt-1',
        supplierId: 'sup-1',
        type: 'New',
        serialNumber: 'EX1001',
        purchaseDate: '2026-04-01',
        purchasePrice: 9000,
        mrp: 14000,
        stock: 3, // <= lowStockThreshold (5)
    },
];

const SAMPLE_TRANSACTIONS: Transaction[] = [
    {
        id: 'tx-may',
        firmId: 'firm-1',
        type: 'Sale',
        date: '2026-05-10T10:30:00',
        customerName: 'Asha Motors',
        items: [
            {
                id: 'inv-1',
                name: 'Exide InvaMaster 150Ah',
                quantity: 2,
                price: 12000,
                purchasePrice: 9000,
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 24000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 4320,
        total: 28320,
        payments: [{ method: 'UPI', amount: 28320 }],
        status: 'Paid',
    },
    {
        id: 'tx-apr',
        firmId: 'firm-1',
        type: 'Sale',
        date: '2026-04-12T11:00:00',
        customerName: 'Bala Auto',
        items: [
            {
                id: 'inv-1',
                name: 'Exide InvaMaster 150Ah',
                quantity: 1,
                price: 12000,
                purchasePrice: 9000,
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 12000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2160,
        total: 14160,
        payments: [{ method: 'Cash', amount: 4160 }],
        status: 'Due',
        paymentDueDate: '2026-04-20',
    },
];

const SAMPLE_EXPENSES: Expense[] = [
    {
        id: 'exp-may',
        date: '2026-05-05',
        category: 'Rent',
        description: 'May shop rent',
        amount: 5000,
        method: 'Cash',
    },
    {
        id: 'exp-apr',
        date: '2026-04-05',
        category: 'Rent',
        description: 'April shop rent',
        amount: 4500,
        method: 'Cash',
    },
];

const SAMPLE_PURCHASES: Purchase[] = [
    {
        id: 'pur-1',
        firmId: 'firm-1',
        supplierId: 'sup-1',
        supplierInvoiceNumber: 'SUP-INV-1',
        date: '2026-04-10',
        entryDate: '2026-04-10',
        items: [],
        subtotal: 9000,
        totalTax: 1620,
        totalAmount: 10620,
        status: 'Received',
        paymentStatus: 'Due',
        paidAmount: 0,
        paymentDueDate: '2026-05-01',
    },
];

const SAMPLE_ACTION_CONTEXT: AiActionContext = {
    allowedPages: ['Dashboard', 'Sales', 'Reports', 'Expenses'],
    expenseCategories: ['Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other'],
    paymentMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
    voucherMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
    parties: [{ type: 'Supplier', id: 'sup-1', name: 'Exide Distributors' }],
    cashBalance: 15000,
    bankBalance: 50000,
    defaultFirmId: 'firm-1',
    exampleUtterances: [],
};

setData('transactions', SAMPLE_TRANSACTIONS);
setData('expenses', SAMPLE_EXPENSES);
setData('purchases', SAMPLE_PURCHASES);
setData('inventory', SAMPLE_INVENTORY);
setData('productTypes', SAMPLE_PRODUCT_TYPES);
setData('suppliers', SAMPLE_SUPPLIERS);

function createMockResponse() {
    let statusCode = 200;
    let body: unknown;
    const res = {
        status(code: number) {
            statusCode = code;
            return res;
        },
        json(payload: unknown) {
            body = payload;
            return res;
        },
    } as unknown as Response;
    return {
        res,
        getStatus: () => statusCode,
        getBody: <T = Record<string, unknown>>() => body as T,
    };
}

describe('buildAiBusinessSnapshot local calendar dates & server parity', () => {
    it('formats periodStartDate, periodEndDate, and asOfDate via toDateKey (no UTC shift)', () => {
        // Local midnight on 2026-05-15 — in positive UTC offsets (like IST UTC+5:30),
        // toISOString().split('T')[0] would shift this to 2026-05-14.
        const refDate = new Date(2026, 4, 15, 0, 15, 0, 0);
        const snap = buildAiBusinessSnapshot(
            'month',
            SAMPLE_TRANSACTIONS,
            SAMPLE_EXPENSES,
            SAMPLE_PURCHASES,
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCT_TYPES,
            SAMPLE_SUPPLIERS,
            refDate,
        );

        assert.equal(snap.period, 'This Month');
        assert.equal(snap.periodStartDate, '2026-05-01');
        assert.equal(snap.periodEndDate, '2026-05-15');
        assert.equal(snap.asOfDate, toDateKey(refDate));
        assert.equal(snap.sales.revenueExTax, 24000);
        assert.equal(snap.sales.operatingExpenses, 5000);
        assert.equal(snap.sales.transactionCount, 1);
    });

    it('produces identical figures when built on the server from SQLite app_data', () => {
        const refDateKey = '2026-05-15';
        const refDate = parseReferenceDateKey(refDateKey);

        const clientSnap = buildAiBusinessSnapshot(
            'prev_month',
            SAMPLE_TRANSACTIONS,
            SAMPLE_EXPENSES,
            SAMPLE_PURCHASES,
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCT_TYPES,
            SAMPLE_SUPPLIERS,
            refDate,
        );
        const serverSnap = buildServerAiBusinessSnapshot('prev_month', refDateKey);

        assert.deepEqual(serverSnap, clientSnap);
        assert.equal(serverSnap.period, 'Last Month');
        assert.equal(serverSnap.periodStartDate, '2026-04-01');
        assert.equal(serverSnap.periodEndDate, '2026-04-30');
        assert.equal(serverSnap.sales.revenueExTax, 12000);
        assert.equal(serverSnap.sales.operatingExpenses, 4500);
    });

    it('keeps buildSnapshotRagChunks compatible with server-built snapshots', () => {
        const serverSnap = buildServerAiBusinessSnapshot('month', '2026-05-15');
        const chunks = buildSnapshotRagChunks(serverSnap);

        assert.equal(chunks.length, 6);
        assert.ok(chunks.every(c => c.metadata?.period === 'This Month'));
        const salesChunk = chunks.find(c => c.id === 'snapshot-sales-profitability');
        assert.ok(salesChunk);
        assert.match(salesChunk.text, /"periodStartDate": "2026-05-01"/);
        assert.match(salesChunk.text, /"periodEndDate": "2026-05-15"/);
    });
});

describe('inferReportPeriodFromMessage & validation helpers', () => {
    it('maps explicit period phrases to matching ReportPeriod keys', () => {
        assert.equal(inferReportPeriodFromMessage('How are sales today?', 'last30'), 'today');
        assert.equal(inferReportPeriodFromMessage("Show today's revenue", 'last30'), 'today');
        assert.equal(inferReportPeriodFromMessage('Sales for the last 7 days', 'last30'), 'last7');
        assert.equal(inferReportPeriodFromMessage('Past 30 days profit', 'today'), 'last30');
        assert.equal(inferReportPeriodFromMessage('How did we do this week?', 'last30'), 'this_week');
        assert.equal(inferReportPeriodFromMessage('Show last week expenses', 'last30'), 'prev_week');
        assert.equal(inferReportPeriodFromMessage('How are sales this month?', 'last30'), 'month');
        assert.equal(inferReportPeriodFromMessage('What is our MTD margin?', 'last30'), 'month');
        assert.equal(inferReportPeriodFromMessage('Compare last month revenue', 'last30'), 'prev_month');
        assert.equal(inferReportPeriodFromMessage('Previous month sales', 'last30'), 'prev_month');
        assert.equal(inferReportPeriodFromMessage('How are sales this year?', 'last30'), 'this_year');
        assert.equal(inferReportPeriodFromMessage('YTD net profit', 'last30'), 'this_year');
        assert.equal(inferReportPeriodFromMessage('Last year turnover', 'last30'), 'prev_year');
    });

    it('picks the earliest explicit period when multiple periods are mentioned', () => {
        assert.equal(
            inferReportPeriodFromMessage('How are sales this month compared to last month?', 'last30'),
            'month',
        );
        assert.equal(
            inferReportPeriodFromMessage('Show last month vs this month', 'last30'),
            'prev_month',
        );
    });

    it('falls back to the supplied default period when no phrase matches', () => {
        assert.equal(inferReportPeriodFromMessage('What are my top products?', 'last30'), 'last30');
        assert.equal(inferReportPeriodFromMessage('What are my top products?', 'prev_month'), 'prev_month');
        assert.equal(inferReportPeriodFromMessage('', 'this_week'), 'this_week');
    });

    it('validates ReportPeriod keys and YYYY-MM-DD reference dates strictly', () => {
        assert.equal(isValidReportPeriod('month'), true);
        assert.equal(isValidReportPeriod('prev_month'), true);
        assert.equal(isValidReportPeriod('30 Days'), false);
        assert.equal(isValidReportPeriod(''), false);

        const parsed = parseReferenceDateKey('2026-05-15');
        assert.equal(toDateKey(parsed), '2026-05-15');
    });
});

describe('/api/ai/chat and /api/ai/insights routes with server-side snapshots', () => {
    let ollamaServer: http.Server;
    let ollamaBaseUrl = '';
    const capturedPrompts: string[] = [];

    before(async () => {
        process.env.SEMANTIC_LAYER_ENABLED = 'false';
        ollamaServer = http.createServer((req, res) => {
            if (req.url === '/api/tags') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
                return;
            }
            if (req.url === '/api/chat') {
                let raw = '';
                req.on('data', chunk => { raw += chunk; });
                req.on('end', () => {
                    const parsed = JSON.parse(raw) as { messages: Array<{ content: string }> };
                    const prompt = parsed.messages?.[0]?.content ?? '';
                    capturedPrompts.push(prompt);

                    const isInsights = prompt.includes('"highlights"');
                    const content = isInsights
                        ? JSON.stringify({
                            highlights: ['Revenue on track'],
                            risks: ['1 overdue invoice'],
                            suggestedActions: ['Follow up on overdue balance'],
                        })
                        : JSON.stringify({
                            reply: 'Sales look strong for the requested window.',
                            actions: [],
                        });

                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: { content } }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise<void>(resolve => {
            ollamaServer.listen(0, '127.0.0.1', () => {
                const addr = ollamaServer.address();
                if (addr && typeof addr === 'object') {
                    ollamaBaseUrl = `http://127.0.0.1:${addr.port}`;
                }
                resolve();
            });
        });
    });

    after(async () => {
        await new Promise<void>(resolve => ollamaServer.close(() => resolve()));
        closeDb();
        for (const suffix of ['', '-wal', '-shm']) {
            try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
        }
    });

    it('/api/ai/chat infers "this month" from prompt, builds server snapshot, and returns resolved period metadata', async () => {
        capturedPrompts.length = 0;
        const { res, getStatus, getBody } = createMockResponse();

        await chatHandler(
            {
                body: {
                    aiSettings: {
                        enabled: true,
                        provider: 'ollama',
                        ollamaBaseUrl,
                        ollamaTextModel: 'llama3.2:latest',
                        semanticLayerEnabled: false,
                    },
                    period: 'last30',
                    referenceDate: '2026-05-15',
                    messages: [{ role: 'user', content: 'How are sales this month?' }],
                    actionContext: SAMPLE_ACTION_CONTEXT,
                },
            } as unknown as Request,
            res,
        );

        assert.equal(getStatus(), 200);
        const body = getBody();
        assert.equal(body.period, 'This Month');
        assert.equal(body.periodKey, 'month');
        assert.equal(body.periodStartDate, '2026-05-01');
        assert.equal(body.periodEndDate, '2026-05-15');
        assert.equal(typeof body.reply, 'string');
        assert.equal(capturedPrompts.length, 1);
        assert.match(capturedPrompts[0]!, /"period": "This Month"/);
        assert.match(capturedPrompts[0]!, /"revenueExTax": 24000/);
    });

    it('/api/ai/chat falls back to client default period when prompt does not mention a period', async () => {
        capturedPrompts.length = 0;
        const { res, getStatus, getBody } = createMockResponse();

        await chatHandler(
            {
                body: {
                    aiSettings: {
                        enabled: true,
                        provider: 'ollama',
                        ollamaBaseUrl,
                        ollamaTextModel: 'llama3.2:latest',
                        semanticLayerEnabled: false,
                    },
                    period: 'prev_month',
                    referenceDate: '2026-05-15',
                    messages: [{ role: 'user', content: 'What are my top products?' }],
                    actionContext: SAMPLE_ACTION_CONTEXT,
                },
            } as unknown as Request,
            res,
        );

        assert.equal(getStatus(), 200);
        const body = getBody();
        assert.equal(body.period, 'Last Month');
        assert.equal(body.periodKey, 'prev_month');
        assert.equal(body.periodStartDate, '2026-04-01');
        assert.equal(body.periodEndDate, '2026-04-30');
        assert.match(capturedPrompts[0]!, /"revenueExTax": 12000/);
    });

    it('/api/ai/insights builds server snapshot by period key and returns period metadata', async () => {
        capturedPrompts.length = 0;
        const { res, getStatus, getBody } = createMockResponse();

        await insightsHandler(
            {
                body: {
                    aiSettings: {
                        enabled: true,
                        provider: 'ollama',
                        ollamaBaseUrl,
                        ollamaTextModel: 'llama3.2:latest',
                        semanticLayerEnabled: false,
                    },
                    period: 'prev_month',
                    referenceDate: '2026-05-15',
                },
            } as unknown as Request,
            res,
        );

        assert.equal(getStatus(), 200);
        const body = getBody();
        assert.equal(body.period, 'Last Month');
        assert.equal(body.periodKey, 'prev_month');
        assert.equal(body.periodStartDate, '2026-04-01');
        assert.equal(body.periodEndDate, '2026-04-30');
        assert.ok(Array.isArray(body.highlights));
        assert.match(capturedPrompts[0]!, /"period": "Last Month"/);
        assert.match(capturedPrompts[0]!, /"periodStartDate": "2026-04-01"/);
    });

    it('preserves backward compatibility when legacy clients send businessSnapshot without a ReportPeriod key', async () => {
        const legacySnapshot = buildAiBusinessSnapshot(
            'last7',
            SAMPLE_TRANSACTIONS,
            SAMPLE_EXPENSES,
            SAMPLE_PURCHASES,
            SAMPLE_INVENTORY,
            SAMPLE_PRODUCT_TYPES,
            SAMPLE_SUPPLIERS,
            parseReferenceDateKey('2026-05-15'),
        );

        const chatMock = createMockResponse();
        await chatHandler(
            {
                body: {
                    aiSettings: {
                        enabled: true,
                        provider: 'ollama',
                        ollamaBaseUrl,
                        ollamaTextModel: 'llama3.2:latest',
                        semanticLayerEnabled: false,
                    },
                    businessSnapshot: legacySnapshot,
                    messages: [{ role: 'user', content: 'Summary please' }],
                    actionContext: SAMPLE_ACTION_CONTEXT,
                },
            } as unknown as Request,
            chatMock.res,
        );
        assert.equal(chatMock.getStatus(), 200);
        assert.equal(chatMock.getBody().period, '7 Days');

        const insightsMock = createMockResponse();
        await insightsHandler(
            {
                body: {
                    aiSettings: {
                        enabled: true,
                        provider: 'ollama',
                        ollamaBaseUrl,
                        ollamaTextModel: 'llama3.2:latest',
                        semanticLayerEnabled: false,
                    },
                    period: legacySnapshot.period, // legacy label "7 Days"
                    businessSnapshot: legacySnapshot,
                },
            } as unknown as Request,
            insightsMock.res,
        );
        assert.equal(insightsMock.getStatus(), 200);
        assert.equal(insightsMock.getBody().period, '7 Days');
    });
});
