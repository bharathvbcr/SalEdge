import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { executeAiAction, resolveParty, type AiActionDeps } from '../utils/aiActions.ts';
import {
    consumeInventorySearchRequest,
    consumeOpenExpenseFormRequest,
    consumeOpenServiceJobRequest,
    consumeOpenVoucherFormRequest,
    consumeReportsFilterRequest,
    consumeSaleCustomerPrefill,
    consumeViewReceiptRequest,
    consumeWarrantySearchRequest,
    requestInventorySearch,
    requestOpenExpenseForm,
    requestOpenServiceJob,
    requestOpenVoucherForm,
    requestReportsFilter,
    requestSaleCustomerPrefill,
    requestViewReceipt,
    requestWarrantySearch,
} from '../utils/pageActions.ts';
import type { Expense, PaymentVoucher, Supplier, Transaction } from '../types.ts';

function makeTransaction(overrides: Partial<Transaction>): Transaction {
    return {
        id: overrides.id ?? 'tx-1',
        invoiceNumber: overrides.invoiceNumber ?? 'INV-001',
        type: overrides.type ?? 'Sale',
        date: '2026-10-01T10:00:00.000Z',
        firmId: 'firm-1',
        customerName: overrides.customerName ?? 'Walk-in',
        customerPhone: overrides.customerPhone ?? '',
        items: [],
        subtotal: 1000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 180,
        total: 1180,
        payments: [],
        status: 'Paid',
        ...overrides,
    };
}

function makeSupplier(id: string, name: string, phone = ''): Supplier {
    return { id, name, contactPerson: name, phone };
}

function installMockSessionStorage() {
    const store = new Map<string, string>();
    (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
        get length() { return store.size; },
        clear() { store.clear(); },
        getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
        key(index: number) { return Array.from(store.keys())[index] ?? null; },
        removeItem(key: string) { store.delete(key); },
        setItem(key: string, value: string) { store.set(key, String(value)); },
    };
}

describe('resolveParty exact-first and disambiguation rules', () => {
    const suppliers: Supplier[] = [
        makeSupplier('sup-1', 'Exide Industries', '9000000001'),
        makeSupplier('sup-2', 'Exide Distributors', '9000000002'),
        makeSupplier('sup-3', 'Amaron', '9000000003'),
    ];

    const transactions: Transaction[] = [
        // Partial match appears BEFORE exact match in insertion order
        makeTransaction({ id: 'tx-1', customerName: 'Rajesh Sharma', customerPhone: '9876543210' }),
        makeTransaction({ id: 'tx-2', customerName: 'Rajesh', customerPhone: '9876500000' }),
        makeTransaction({ id: 'tx-3', customerName: 'Vikram Singh', customerPhone: '9111111111' }),
        makeTransaction({ id: 'tx-4', customerName: 'Vikram Patel', customerPhone: '9222222222' }),
        makeTransaction({ id: 'tx-5', customerName: 'Amit', customerPhone: '9333333333' }),
        makeTransaction({ id: 'tx-6', customerName: 'Amit', customerPhone: '9444444444' }),
    ];

    it('matches by exact partyId first even when multiple customers share a name', () => {
        const res = resolveParty('Customer', 'Amit', suppliers, transactions, 'Amit|9444444444');
        assert.equal(res.status, 'matched');
        assert.equal(res.party.partyId, 'Amit|9444444444');
        assert.equal(res.party.phone, '9444444444');
    });

    it('prefers exact customer name over an earlier substring match', () => {
        const res = resolveParty('Customer', 'Rajesh', suppliers, transactions);
        assert.equal(res.status, 'matched');
        assert.equal(res.party.partyId, 'Rajesh|9876500000');
        assert.equal(res.party.partyName, 'Rajesh');
    });

    it('returns all candidate matches with phone details when partial matching is ambiguous', () => {
        const res = resolveParty('Customer', 'Vikram', suppliers, transactions);
        assert.equal(res.status, 'ambiguous');
        assert.equal(res.candidates.length, 2);
        assert.deepEqual(
            res.candidates.map(c => ({ name: c.partyName, phone: c.phone })),
            [
                { name: 'Vikram Singh', phone: '9111111111' },
                { name: 'Vikram Patel', phone: '9222222222' },
            ],
        );
    });

    it('returns ambiguous when two customers have identical names and different phones', () => {
        const res = resolveParty('Customer', 'Amit', suppliers, transactions);
        assert.equal(res.status, 'ambiguous');
        assert.equal(res.candidates.length, 2);
    });

    it('returns ambiguous for suppliers with shared prefix', () => {
        const res = resolveParty('Supplier', 'Exide', suppliers, transactions);
        assert.equal(res.status, 'ambiguous');
        assert.equal(res.candidates.length, 2);
    });

    it('resolves customers outside the top 50 actionContext cap locally', () => {
        const manyTx: Transaction[] = [];
        for (let i = 1; i <= 60; i++) {
            manyTx.push(makeTransaction({
                id: `tx-${i}`,
                customerName: `Customer ${i}`,
                customerPhone: `90000000${String(i).padStart(2, '0')}`,
            }));
        }
        const res = resolveParty('Customer', 'Customer 58', suppliers, manyTx);
        assert.equal(res.status, 'matched');
        assert.equal(res.party.partyId, 'Customer 58|9000000058');
    });
});

describe('executeAiAction disambiguation and navigation metadata', () => {
    beforeEach(() => {
        installMockSessionStorage();
    });

    it('blocks voucher write when party is ambiguous and succeeds once partyId is selected', () => {
        const writtenVouchers: Omit<PaymentVoucher, 'id'>[] = [];
        const writtenExpenses: Omit<Expense, 'id'>[] = [];
        const navigated: string[] = [];

        const deps: AiActionDeps = {
            onNavigate: page => navigated.push(page),
            defaultFirmId: 'firm-1',
            suppliers: [],
            transactions: [
                makeTransaction({ id: 'tx-1', customerName: 'Vikram Singh', customerPhone: '9111111111' }),
                makeTransaction({ id: 'tx-2', customerName: 'Vikram Patel', customerPhone: '9222222222' }),
            ],
            addExpense: e => { writtenExpenses.push(e); },
            addPaymentVoucher: v => { writtenVouchers.push(v); },
        };

        const blocked = executeAiAction(
            {
                type: 'add_payment_voucher',
                voucherType: 'Receipt',
                partyType: 'Customer',
                partyName: 'Vikram',
                amount: 2000,
                method: 'UPI',
            },
            deps,
        );
        assert.equal(blocked.ok, false);
        assert.equal(blocked.needsPartyResolution, true);
        assert.equal(blocked.ambiguousParties?.length, 2);
        assert.equal(writtenVouchers.length, 0);

        const confirmed = executeAiAction(
            {
                type: 'add_payment_voucher',
                voucherType: 'Receipt',
                partyType: 'Customer',
                partyName: 'Vikram Patel',
                partyId: 'Vikram Patel|9222222222',
                amount: 2000,
                method: 'UPI',
            },
            deps,
        );
        assert.equal(confirmed.ok, true);
        assert.equal(confirmed.navigated, false);
        assert.equal(writtenVouchers.length, 1);
        assert.equal(writtenVouchers[0].partyId, 'Vikram Patel|9222222222');
        assert.equal(navigated.length, 0);
    });

    it('marks in-place writes with navigated=false and page navigation actions with navigated=true', () => {
        const deps: AiActionDeps = {
            onNavigate: () => {},
            defaultFirmId: 'firm-1',
            suppliers: [],
            transactions: [],
            addExpense: () => {},
            addPaymentVoucher: () => {},
        };

        const writeRes = executeAiAction(
            { type: 'add_expense', category: 'Rent', description: 'Shop rent', amount: 5000, method: 'Cash' },
            deps,
        );
        assert.equal(writeRes.ok, true);
        assert.equal(writeRes.navigated, false);

        const navRes = executeAiAction({ type: 'navigate', page: 'Reports' }, deps);
        assert.equal(navRes.ok, true);
        assert.equal(navRes.navigated, true);
    });
});

describe('pageActions monotonic intentId', () => {
    beforeEach(() => {
        installMockSessionStorage();
    });

    it('assigns strictly increasing unique intentIds to every dispatched intent', () => {
        const ids: number[] = [];

        requestOpenExpenseForm({ description: 'First', amount: 100 });
        const exp1 = consumeOpenExpenseFormRequest();
        assert.ok(exp1 && typeof exp1.intentId === 'number');
        ids.push(exp1.intentId);

        requestOpenExpenseForm({ description: 'Second', amount: 200 });
        const exp2 = consumeOpenExpenseFormRequest();
        assert.ok(exp2 && typeof exp2.intentId === 'number');
        ids.push(exp2.intentId);

        requestOpenVoucherForm('Receipt', { partyName: 'Rajesh', amount: 500 });
        const v1 = consumeOpenVoucherFormRequest();
        assert.ok(v1 && typeof v1.intentId === 'number');
        ids.push(v1.intentId);

        requestSaleCustomerPrefill({ customerName: 'Kiran', customerPhone: '9999999999' });
        const s1 = consumeSaleCustomerPrefill();
        assert.ok(s1 && typeof s1.intentId === 'number');
        ids.push(s1.intentId);

        requestInventorySearch({ query: 'Exide', lowStockOnly: false });
        const inv1 = consumeInventorySearchRequest();
        assert.ok(inv1 && typeof inv1.intentId === 'number');
        ids.push(inv1.intentId);

        requestViewReceipt('INV-2026-0042');
        const r1 = consumeViewReceiptRequest();
        assert.ok(r1 && r1.transactionId === 'INV-2026-0042' && typeof r1.intentId === 'number');
        ids.push(r1.intentId);

        requestWarrantySearch('SER-123');
        const w1 = consumeWarrantySearchRequest();
        assert.ok(w1 && w1.query === 'SER-123' && typeof w1.intentId === 'number');
        ids.push(w1.intentId);

        requestOpenServiceJob();
        const sj1 = consumeOpenServiceJobRequest();
        assert.ok(sj1 && typeof sj1.intentId === 'number');
        ids.push(sj1.intentId);

        requestReportsFilter({ period: 'month' });
        const rf1 = consumeReportsFilterRequest();
        assert.ok(rf1 && typeof rf1.intentId === 'number');
        ids.push(rf1.intentId);

        for (let i = 1; i < ids.length; i++) {
            assert.ok(ids[i] > ids[i - 1], `Expected ${ids[i]} > ${ids[i - 1]}`);
        }
    });
});
