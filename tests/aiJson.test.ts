import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeInvoiceDate,
    parseChatResponseText,
    parseJsonFromText,
    validateChatResponse,
    validatePurchaseExtraction,
} from '../server/services/ai/jsonUtils.ts';
import { scrubContactPii } from '../server/services/ai/prompts.ts';
import type { AiActionContext } from '../types.ts';

describe('parseJsonFromText robustness', () => {
    it('parses fenced JSON', () => {
        assert.deepEqual(parseJsonFromText('```json\n{"a":1}\n```'), { a: 1 });
    });

    it('tolerates an UNCLOSED fence (truncated response) — previously a raw SyntaxError', () => {
        const text = '```json\n{"supplierName":"Exide","items":[]}';
        assert.deepEqual(parseJsonFromText(text), { supplierName: 'Exide', items: [] });
    });

    it('recovers balanced JSON from trailing prose', () => {
        const text = 'Here is the extraction: {"total": 100} hope this helps!';
        assert.deepEqual(parseJsonFromText(text), { total: 100 });
    });

    it('repairs truncated nested objects instead of failing outright', () => {
        const text = '{"items":[{"description":"Battery","quantity":1';
        const parsed = parseJsonFromText(text) as { items: unknown[] };
        assert.ok(Array.isArray(parsed.items));
    });

    it('still throws a clean error when no JSON exists', () => {
        assert.throws(() => parseJsonFromText('no structured data here'), /did not contain valid JSON/);
    });
});

describe('validatePurchaseExtraction numeric bounds', () => {
    const base = { confidence: 'high', items: [{ description: 'Battery 150Ah', quantity: 2, unitPrice: 5000 }] };

    it('preserves empty-string and zero unit prices with a row-level warning for staging review', () => {
        for (const price of ['', 0, null, undefined]) {
            const result = validatePurchaseExtraction({
                ...base,
                items: [{ description: 'Bonus Acid Bottle', quantity: 1, unitPrice: price }],
            });
            assert.equal(result.items[0]!.unitPrice, 0);
            assert.ok(result.warnings.some(w => /missing or zero unit price/i.test(w)));
        }
    });

    it('rejects negative and absurdly large unit prices', () => {
        for (const price of [-100, 1e9]) {
            assert.throws(
                () => validatePurchaseExtraction({ ...base, items: [{ description: 'x', quantity: 1, unitPrice: price }] }),
                /invalid unit price/i,
            );
        }
    });

    it('normalizes capitalized confidence and falls back to low when missing or unrecognized', () => {
        const cap = validatePurchaseExtraction({
            ...base,
            confidence: 'HIGH',
            supplierName: 'Exide',
            supplierInvoiceNumber: 'INV-1',
            date: '2026-08-01',
        });
        assert.equal(cap.confidence, 'high');

        const missing = validatePurchaseExtraction({
            ...base,
            confidence: undefined,
            supplierName: 'Exide',
            supplierInvoiceNumber: 'INV-1',
            date: '2026-08-01',
        });
        assert.equal(missing.confidence, 'low');
    });

    it('keeps blank or null mrp and taxRate as undefined instead of coercing to 0', () => {
        const result = validatePurchaseExtraction({
            ...base,
            items: [{ description: 'Exide 150Ah', quantity: 1, unitPrice: 5000, mrp: '', taxRate: null }],
        });
        assert.equal(result.items[0]!.mrp, undefined);
        assert.equal(result.items[0]!.taxRate, undefined);
    });

    it('normalizes regional date formats into YYYY-MM-DD', () => {
        assert.equal(normalizeInvoiceDate('15/08/2026'), '2026-08-15');
        assert.equal(normalizeInvoiceDate('05-08-26'), '2026-08-05');
        assert.equal(normalizeInvoiceDate('15 Aug 2026'), '2026-08-15');
        assert.equal(normalizeInvoiceDate('Aug 15, 2026'), '2026-08-15');
        assert.equal(normalizeInvoiceDate('2026-08-15T10:30:00Z'), '2026-08-15');
        assert.equal(normalizeInvoiceDate('31/02/2026'), undefined);

        const extracted = validatePurchaseExtraction({
            ...base,
            confidence: 'High',
            supplierName: 'Exide',
            supplierInvoiceNumber: 'INV-99',
            date: '15/08/2026',
        });
        assert.equal(extracted.date, '2026-08-15');
        assert.equal(extracted.confidence, 'high');
    });

    it('rejects absurd quantities (LLM hallucination guard)', () => {
        assert.throws(
            () => validatePurchaseExtraction({ ...base, items: [{ description: 'x', quantity: 1e9, unitPrice: 10 }] }),
            /invalid quantity/i,
        );
    });

    it('clamps tax rate into the statutory range and MRP non-negative', () => {
        const result = validatePurchaseExtraction({
            ...base,
            items: [{ description: 'x', quantity: 1, unitPrice: 10, mrp: -5, taxRate: -18 }],
        });
        assert.equal(result.items[0]!.taxRate, 0);
        assert.equal(result.items[0]!.mrp, 0);
    });

    it('drops NaN totals instead of propagating them into purchases', () => {
        const result = validatePurchaseExtraction({ ...base, subtotal: 'abc', totalTax: NaN, totalAmount: undefined });
        assert.equal(result.subtotal, undefined);
        assert.equal(result.totalTax, undefined);
        assert.equal(result.totalAmount, undefined);
    });

    it('downgrades LLM-claimed HIGH confidence when invoice identity is missing', () => {
        const result = validatePurchaseExtraction({ ...base, supplierName: 'Exide' });
        assert.equal(result.confidence, 'medium'); // claimed high, but no invoice no./date
    });

    it('missing supplier forces LOW regardless of claim', () => {
        const result = validatePurchaseExtraction(base);
        assert.equal(result.confidence, 'low');
    });

    it('forces LOW confidence with no items or supplier', () => {
        const result = validatePurchaseExtraction({ confidence: 'high', items: [], supplierName: undefined });
        assert.equal(result.confidence, 'low');
    });

    it('keeps genuine high confidence when identity fields are present', () => {
        const result = validatePurchaseExtraction({
            ...base,
            supplierName: 'Exide',
            supplierInvoiceNumber: 'INV-1',
            date: '2026-08-01',
        });
        assert.equal(result.confidence, 'high');
    });
});

describe('validateChatResponse & parseChatResponseText action envelopes', () => {
    const actionContext: AiActionContext = {
        allowedPages: ['Dashboard', 'Sales', 'Products', 'Expenses', 'Banking', 'Reports'],
        expenseCategories: ['Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other'],
        paymentMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
        voucherMethods: ['Cash', 'Card', 'UPI', 'Bank Transfer'],
        parties: [
            { type: 'Supplier', id: 'sup-exide', name: 'Exide Distributors' },
            { type: 'Customer', id: 'Rajesh Sharma|9876543210', name: 'Rajesh Sharma' },
            { type: 'Customer', id: 'Amit|9111111111', name: 'Amit' },
            { type: 'Customer', id: 'Amit|9222222222', name: 'Amit' },
        ],
        cashBalance: 25000,
        bankBalance: 120000,
        defaultFirmId: 'firm-1',
        exampleUtterances: [],
    };

    it('normalizes enum case, whitespace, and separators', () => {
        const result = validateChatResponse(
            {
                reply: 'Prepared your actions.',
                actions: [
                    {
                        type: '  ADD_EXPENSE ',
                        category: '  rent ',
                        description: 'Monthly rent',
                        amount: 5000,
                        method: 'bank_transfer',
                    },
                    {
                        type: 'reports_filter',
                        period: 'THIS WEEK',
                    },
                    {
                        type: 'navigate',
                        page: '  banking ',
                    },
                    {
                        type: 'add_payment_voucher',
                        voucherType: ' receipt ',
                        partyType: ' CUSTOMER ',
                        partyName: 'Rajesh Sharma',
                        amount: 2000,
                        method: ' upi ',
                    },
                ],
            },
            actionContext,
        );

        assert.equal(result.rejectedActions, undefined);
        assert.equal(result.actions?.length, 4);
        assert.deepEqual(result.actions?.[0], {
            type: 'add_expense',
            date: undefined,
            category: 'Rent',
            description: 'Monthly rent',
            amount: 5000,
            method: 'Bank Transfer',
        });
        assert.deepEqual(result.actions?.[1], {
            type: 'reports_filter',
            period: 'this_week',
            firmId: undefined,
        });
        assert.deepEqual(result.actions?.[2], {
            type: 'navigate',
            page: 'Banking',
        });
        assert.equal(result.actions?.[3]?.type, 'add_payment_voucher');
        if (result.actions?.[3]?.type === 'add_payment_voucher') {
            assert.equal(result.actions[3].voucherType, 'Receipt');
            assert.equal(result.actions[3].partyType, 'Customer');
            assert.equal(result.actions[3].method, 'UPI');
            assert.equal(result.actions[3].partyId, 'Rajesh Sharma|9876543210');
        }
    });

    it('enforces actionContext.allowedPages and reports rejectedActions with reasons', () => {
        const result = validateChatResponse(
            {
                reply: 'Opening settings and logging expense.',
                actions: [
                    { type: 'navigate', page: 'Settings' },
                    { type: 'add_expense', category: 'InvalidCat', description: 'Bad', amount: 100 },
                    { type: 'add_expense', category: 'Rent', description: 'Huge', amount: 5_000_000 },
                    { type: 'navigate', page: 'Sales' },
                ],
            },
            actionContext,
        );

        assert.equal(result.actions?.length, 1);
        assert.deepEqual(result.actions?.[0], { type: 'navigate', page: 'Sales' });
        assert.equal(result.rejectedActions?.length, 3);
        assert.equal(result.rejectedActions?.[0]?.type, 'navigate');
        assert.match(result.rejectedActions?.[0]?.reason ?? '', /not allowed/i);
        assert.equal(result.rejectedActions?.[1]?.type, 'add_expense');
        assert.match(result.rejectedActions?.[1]?.reason ?? '', /expense category/i);
        assert.equal(result.rejectedActions?.[2]?.type, 'add_expense');
        assert.match(result.rejectedActions?.[2]?.reason ?? '', /one-click action limit/i);
    });

    it('binds scrubbed cloud partyIds when unambiguous and leaves ambiguous/uncapped parties for client picker', () => {
        // Unambiguous scrubbed cloud ID ("Rajesh Sharma|") binds full local partyId
        const single = validateChatResponse(
            {
                reply: 'Recording receipt.',
                actions: [
                    {
                        type: 'add_payment_voucher',
                        voucherType: 'Receipt',
                        partyType: 'Customer',
                        partyName: 'Rajesh Sharma',
                        partyId: 'Rajesh Sharma|',
                        amount: 1500,
                    },
                ],
            },
            actionContext,
        );
        assert.equal(single.actions?.[0]?.type, 'add_payment_voucher');
        if (single.actions?.[0]?.type === 'add_payment_voucher') {
            assert.equal(single.actions[0].partyId, 'Rajesh Sharma|9876543210');
        }

        // Ambiguous scrubbed ID ("Amit|") must NOT pick one arbitrarily — leave partyId undefined for inline picker
        const ambiguous = validateChatResponse(
            {
                reply: 'Recording receipt for Amit.',
                actions: [
                    {
                        type: 'add_payment_voucher',
                        voucherType: 'Receipt',
                        partyType: 'Customer',
                        partyName: 'Amit',
                        partyId: 'Amit|',
                        amount: 1500,
                    },
                ],
            },
            actionContext,
        );
        assert.equal(ambiguous.actions?.[0]?.type, 'add_payment_voucher');
        if (ambiguous.actions?.[0]?.type === 'add_payment_voucher') {
            assert.equal(ambiguous.actions[0].partyId, undefined);
            assert.equal(ambiguous.actions[0].partyName, 'Amit');
        }

        // Customer outside top-50 cap passes through without partyId so local client resolution handles it
        const uncapped = validateChatResponse(
            {
                reply: 'Recording receipt for outside-50 customer.',
                actions: [
                    {
                        type: 'add_payment_voucher',
                        voucherType: 'Receipt',
                        partyType: 'Customer',
                        partyName: 'Zoya Khan',
                        amount: 1200,
                    },
                ],
            },
            actionContext,
        );
        assert.equal(uncapped.rejectedActions, undefined);
        assert.equal(uncapped.actions?.[0]?.type, 'add_payment_voucher');
        if (uncapped.actions?.[0]?.type === 'add_payment_voucher') {
            assert.equal(uncapped.actions[0].partyId, undefined);
            assert.equal(uncapped.actions[0].partyName, 'Zoya Khan');
        }
    });

    it('replaces malformed JSON fallback text with a safe error message instead of leaking raw JSON', () => {
        const malformedInputs = [
            '{"reply": "Sure", "actions": [{"type": "add_expense"',
            '```json\n{"actions": [{"type": "navigate"}]}\n```',
            '{broken json output}',
        ];

        for (const raw of malformedInputs) {
            const parsed = parseChatResponseText(raw, actionContext);
            assert.ok(parsed.reply.length > 0);
            assert.ok(!parsed.reply.includes('{'), `Raw JSON leaked in reply: ${parsed.reply}`);
            assert.ok(!parsed.reply.includes('```'), `Code fence leaked in reply: ${parsed.reply}`);
        }

        // Plain conversational prose without JSON still passes through cleanly
        const prose = parseChatResponseText('Your sales this month are ₹50,000.', actionContext);
        assert.equal(prose.reply, 'Your sales this month are ₹50,000.');
    });

    it('preserves scrubContactPii redaction for cloud providers', () => {
        const scrubbed = scrubContactPii({
            customerPhone: '9876543210',
            parties: [
                { type: 'Customer', id: 'Rajesh Sharma|9876543210', name: 'Rajesh Sharma' },
                { type: 'Supplier', id: 'sup-1', name: 'Exide' },
            ],
        });
        assert.equal('customerPhone' in scrubbed, false);
        assert.equal(scrubbed.parties[0].id, 'Rajesh Sharma|');
        assert.equal(scrubbed.parties[1].id, 'sup-1');
    });
});

describe('party id and name must agree', () => {
    it('ignores a real party id that belongs to a different name', () => {
        const context = {
            allowedPages: ['Banking'],
            expenseCategories: [],
            paymentMethods: [],
            voucherMethods: [],
            parties: [
                { type: 'Supplier', id: 'sup-1', name: 'Exide Distributors' },
                { type: 'Supplier', id: 'sup-2', name: 'Amaron Traders' },
            ],
            cashBalance: 0,
            bankBalance: 0,
            defaultFirmId: 'firm-1',
            exampleUtterances: [],
        } as AiActionContext;
        const result = validateChatResponse({
            reply: 'Ready.',
            actions: [{
                type: 'add_payment_voucher', voucherType: 'Payment', partyType: 'Supplier',
                partyId: 'sup-1', partyName: 'Amaron Traders', amount: 100,
            }],
        }, context);
        const action = result.actions?.[0];
        assert.equal(action?.type === 'add_payment_voucher' ? action.partyId : undefined, 'sup-2');
    });
});

describe('validateChatResponse voucher methods', () => {
    it('accepts Cheque on add_payment_voucher and open_voucher_form actions', () => {
        const result = validateChatResponse({
            reply: 'Recording cheque payment.',
            actions: [
                {
                    type: 'add_payment_voucher',
                    voucherType: 'Payment',
                    partyType: 'Supplier',
                    partyName: 'Exide Distributors',
                    amount: 15000,
                    method: 'Cheque',
                    referenceNumber: 'CHQ-1042',
                },
                {
                    type: 'open_voucher_form',
                    voucherType: 'Receipt',
                    partyType: 'Customer',
                    partyName: 'Ravi',
                    amount: 5000,
                    method: 'Cheque',
                },
            ],
        });
        assert.equal(result.actions?.length, 2);
        assert.equal(result.actions?.[0]?.type, 'add_payment_voucher');
        assert.equal((result.actions?.[0] as { method?: string }).method, 'Cheque');
        assert.equal(result.actions?.[1]?.type, 'open_voucher_form');
        assert.equal((result.actions?.[1] as { method?: string }).method, 'Cheque');
    });

    it('preserves Card voucher method alongside Cheque', () => {
        const result = validateChatResponse({
            reply: 'Recording card receipt.',
            actions: [
                {
                    type: 'add_payment_voucher',
                    voucherType: 'Receipt',
                    partyType: 'Customer',
                    partyName: 'Asha',
                    amount: 3200,
                    method: 'Card',
                },
            ],
        });
        assert.equal(result.actions?.length, 1);
        assert.equal((result.actions?.[0] as { method?: string }).method, 'Card');
    });

    it('rejects unknown voucher methods by dropping the invalid action', () => {
        const result = validateChatResponse({
            reply: 'Trying unsupported method.',
            actions: [
                {
                    type: 'add_payment_voucher',
                    voucherType: 'Receipt',
                    partyType: 'Customer',
                    partyName: 'Asha',
                    amount: 1000,
                    method: 'Crypto',
                },
            ],
        });
        assert.equal(result.actions, undefined);
    });
});
