import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceJobStatus } from '../types.ts';
import type {
    CustomerMaster,
    CustomerProfile,
    PaymentVoucher,
    ServiceJob,
    Transaction,
    WarrantyLog,
} from '../types.ts';
import { findMatchingCustomer, migrateCustomerData, isWalkInName } from '../utils/customerMigration.ts';
import { buildCustomerIndex, searchCustomers } from '../utils/customerLookup.ts';
import { resolveParty } from '../utils/aiActions.ts';
import {
    savePurchaseDraft,
    loadValidatedPurchaseDraft,
    hasPurchaseDraft,
    clearPurchaseDraft,
    type PurchaseDraft,
} from '../utils/purchaseDraft.ts';
import {
    saveStockTakeDraft,
    loadValidatedStockTakeDraft,
    hasStockTakeDraft,
    clearStockTakeDraft,
    type StockTakeDraft,
} from '../utils/stockTakeDraft.ts';

function createMemoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
        get length() {
            return map.size;
        },
        clear() {
            map.clear();
        },
        getItem(key: string) {
            return map.has(key) ? map.get(key)! : null;
        },
        key(index: number) {
            return Array.from(map.keys())[index] ?? null;
        },
        removeItem(key: string) {
            map.delete(key);
        },
        setItem(key: string, value: string) {
            map.set(key, String(value));
        },
    };
}

function makeTransaction(overrides: Partial<Transaction>): Transaction {
    return {
        id: 'tx-1',
        firmId: 'firm-1',
        date: '2026-01-15T10:00:00.000Z',
        type: 'Sale',
        customerName: 'Acme Corp',
        customerPhone: '9876543210',
        items: [],
        subtotal: 1000,
        discount: { type: 'fixed', value: 0 },
        taxAmount: 180,
        taxRegime: 'Regular',
        total: 1180,
        payments: [{ method: 'Cash', amount: 1180 }],
        status: 'Paid',
        ...overrides,
    };
}

describe('Customer Master migration', () => {
    it('promotes legacy profiles, transactions (including phone-less), service jobs, warranties, and vouchers while skipping Walk-in', () => {
        const legacyProfiles: CustomerProfile[] = [
            {
                id: 'Rajesh Motors|9876543210',
                name: 'Rajesh Motors',
                phone: '9876543210',
                creditLimit: 50000,
                customPrices: [{ productTypeId: 'pt-1', price: 4200 }],
                notes: 'VIP fleet buyer',
            },
        ];
        const transactions: Transaction[] = [
            makeTransaction({
                id: 'tx-1',
                customerName: 'Rajesh Motors',
                customerPhone: '98765 43210',
                customerGst: '27ABCDE1234F1Z5',
                billingAddress: 'Pune, MH',
                vehicleNumber: 'MH12AB1234',
                vehicleModel: 'Swift',
            }),
            makeTransaction({
                id: 'tx-2',
                customerName: 'Walk-in',
                customerPhone: '',
            }),
            makeTransaction({
                id: 'tx-3',
                customerName: 'Walk-in Customer',
                customerPhone: '',
            }),
            makeTransaction({
                id: 'tx-4',
                customerName: 'Cash Buyer Corp',
                customerPhone: '',
            }),
        ];
        const serviceJobs: ServiceJob[] = [
            {
                id: 'job-1',
                customerName: 'Rajesh Motors',
                customerPhone: '9876543210',
                vehicleDetails: 'MH12AB1234',
                issueDescription: 'Charging check',
                status: ServiceJobStatus.PENDING,
                priority: 'Medium',
                receivedDate: '2026-01-16T09:00:00.000Z',
                estimatedCompletionDate: '2026-01-18',
            },
        ];
        const warrantyLogs: WarrantyLog[] = [
            {
                id: 'w-1',
                transactionId: 'tx-1',
                inventoryId: 'inv-1',
                productName: 'Amaron 150Ah',
                serialNumber: 'SN-1001',
                customerName: 'Rajesh Motors',
                customerPhone: '9876543210',
                saleDate: '2026-01-15T10:00:00.000Z',
                guaranteePeriodMonths: 24,
                guaranteeEndDate: '2028-01-15T10:00:00.000Z',
                warrantyPeriodMonths: 48,
                warrantyEndDate: '2030-01-15T10:00:00.000Z',
            },
        ];
        const paymentVouchers: PaymentVoucher[] = [
            {
                id: 'v-1',
                date: '2026-01-17',
                type: 'Receipt',
                firmId: 'firm-1',
                partyType: 'Customer',
                partyId: 'Rajesh Motors|9876543210',
                partyName: 'Rajesh Motors',
                amount: 1000,
                method: 'UPI',
            },
            {
                id: 'v-2',
                date: '2026-01-17',
                type: 'Payment',
                firmId: 'firm-1',
                partyType: 'Supplier',
                partyId: 'sup-1',
                partyName: 'Exide Distributor',
                amount: 5000,
                method: 'Bank Transfer',
            },
        ];

        const firstRun = migrateCustomerData({
            customers: [],
            customerProfiles: legacyProfiles,
            transactions,
            serviceJobs,
            warrantyLogs,
            paymentVouchers,
        });

        assert.equal(firstRun.changed, true);
        assert.equal(firstRun.customers.length, 2, 'Should create 2 master customers (Rajesh Motors + phone-less Cash Buyer Corp), excluding Walk-in');
        assert.equal(isWalkInName('Walk-in'), true);
        assert.equal(isWalkInName('Walk-in Customer'), true);

        const rajesh = firstRun.customers.find(c => c.name === 'Rajesh Motors');
        assert.ok(rajesh, 'Rajesh Motors master record should exist');
        assert.ok(rajesh.id.startsWith('CUST-'), 'Stable customerId should have CUST- prefix');
        assert.equal(rajesh.creditLimit, 50000);
        assert.equal(rajesh.customPrices?.length, 1);
        assert.equal(rajesh.gstin, '27ABCDE1234F1Z5');
        assert.equal(rajesh.address, 'Pune, MH');

        const phoneLess = firstRun.customers.find(c => c.name === 'Cash Buyer Corp');
        assert.ok(phoneLess, 'Phone-less non-Walk-in customer should be migrated');

        // Linked records point to stable customerId while keeping original invoice display snapshots
        const tx1 = firstRun.transactions.find(t => t.id === 'tx-1')!;
        const tx2 = firstRun.transactions.find(t => t.id === 'tx-2')!;
        const tx4 = firstRun.transactions.find(t => t.id === 'tx-4')!;
        assert.equal(tx1.customerId, rajesh.id);
        assert.equal(tx1.customerName, 'Rajesh Motors');
        assert.equal(tx1.customerGst, '27ABCDE1234F1Z5');
        assert.equal(tx2.customerId, undefined);
        assert.equal(tx4.customerId, phoneLess.id);

        assert.equal(firstRun.serviceJobs[0].customerId, rajesh.id);
        assert.equal(firstRun.warrantyLogs[0].customerId, rajesh.id);
        assert.equal(firstRun.paymentVouchers[0].partyId, rajesh.id);
        assert.equal(firstRun.paymentVouchers[1].partyId, 'sup-1');

        // Running migration a second time is strictly idempotent
        const secondRun = migrateCustomerData({
            customers: firstRun.customers,
            customerProfiles: legacyProfiles,
            transactions: firstRun.transactions,
            serviceJobs: firstRun.serviceJobs,
            warrantyLogs: firstRun.warrantyLogs,
            paymentVouchers: firstRun.paymentVouchers,
        });
        assert.equal(secondRun.changed, false);
        assert.deepEqual(secondRun.customers.map(c => c.id), firstRun.customers.map(c => c.id));
    });
});

describe('Customer Master backfill edge cases', () => {
    const base = { customers: [], customerProfiles: [], transactions: [], serviceJobs: [], warrantyLogs: [], paymentVouchers: [] };

    it('gives the same legacy party the same id on every device', () => {
        const transactions = [makeTransaction({}), makeTransaction({ id: 'tx-2', customerName: 'Other', customerPhone: '9000000001' })];
        const a = migrateCustomerData({ ...base, transactions });
        const b = migrateCustomerData({ ...base, transactions: [...transactions].reverse() });
        assert.deepEqual(a.customers.map(c => c.id).sort(), b.customers.map(c => c.id).sort());
        assert.equal(new Set(a.customers.map(c => c.id)).size, 2);
    });

    it('does not recreate a deleted customer from linked history or a legacy profile', () => {
        const profile: CustomerProfile = { id: 'acme corp|9876543210', name: 'Acme Corp', phone: '9876543210', creditLimit: 5000 };
        const first = migrateCustomerData({ ...base, customerProfiles: [profile], transactions: [makeTransaction({})] });
        const deleted = first.customers.map(c => ({ ...c, deletedAt: '2026-02-01T00:00:00.000Z' }));
        const second = migrateCustomerData({ ...base, customerProfiles: [profile], customers: deleted, transactions: first.transactions });
        assert.equal(second.changed, false);

        // A later unlinked sale to the same buyer is a new customer, not the deleted one.
        const later = makeTransaction({ id: 'tx-9' });
        const third = migrateCustomerData({ ...base, customers: deleted, transactions: [...first.transactions, later] });
        const created = third.customers.filter(c => !c.deletedAt);
        assert.equal(created.length, 1);
        assert.notEqual(created[0].id, deleted[0].id);
        assert.equal(third.transactions.find(t => t.id === 'tx-9')?.customerId, created[0].id);
    });

    it('does not list a master customer twice when an unlinked sale matches it', () => {
        const [master] = migrateCustomerData({ ...base, transactions: [makeTransaction({})] }).customers;
        assert.equal(buildCustomerIndex([makeTransaction({ customerPhone: '98765 43210' })], [master]).length, 1);
        assert.equal(findMatchingCustomer([master], 'ACME corp', '+91 98765 43210')?.id, master.id);
        assert.equal(findMatchingCustomer([{ ...master, deletedAt: 'x' }], 'Acme Corp', '9876543210'), undefined);
    });
});

describe('Customer lookup & AI party resolution', () => {
    const masterCustomers: CustomerMaster[] = [
        {
            id: 'cust-101',
            name: 'Shree Ganesh Auto',
            phone: '9988776655',
            gstin: '27AAAAA0000A1Z5',
            address: 'Nashik Road',
            vehicleNumber: 'MH15XY9999',
            vehicleModel: 'Bolero',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
            id: 'cust-102',
            name: 'No-Phone Fleet',
            phone: '',
            createdAt: '2026-01-02T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
        },
    ];

    it('includes master customers with zero transactions and phone-less customers in lookup index', () => {
        const index = buildCustomerIndex([], masterCustomers);
        assert.equal(index.length, 2);
        const byGst = searchCustomers(index, 'Ganesh');
        assert.equal(byGst.length, 1);
        assert.equal(byGst[0].id, 'cust-101');
        assert.equal(byGst[0].gst, '27AAAAA0000A1Z5');

        const phoneLess = searchCustomers(index, 'No-Phone');
        assert.equal(phoneLess.length, 1);
        assert.equal(phoneLess[0].id, 'cust-102');
    });

    it('resolveParty resolves master customer to stable customerId', () => {
        const resolved = resolveParty('Customer', 'ganesh', [], [], undefined, masterCustomers);
        assert.equal(resolved.status, 'matched');
        assert.equal(resolved.status === 'matched' && resolved.party.partyId, 'cust-101');
        assert.equal(resolved.status === 'matched' && resolved.party.partyName, 'Shree Ganesh Auto');
    });
});

describe('Purchase and Stock Take draft persistence', () => {
    beforeEach(() => {
        (globalThis as any).sessionStorage = createMemoryStorage();
    });

    it('saves, validates, loads, and clears PurchaseDraft and rejects corrupted drafts', () => {
        assert.equal(hasPurchaseDraft(), false);

        const draft: PurchaseDraft = {
            savedAt: '2026-01-20T12:00:00.000Z',
            formData: {
                firmId: 'firm-1',
                supplierId: 'sup-1',
                supplierInvoiceNumber: 'INV-501',
                date: '2026-01-20',
                status: 'Received',
                paymentStatus: 'Due',
                paidAmount: 0,
                paymentMethod: 'Bank Transfer',
                paymentDueDate: '',
                notes: 'Urgent delivery',
            },
            supplierSearch: 'Exide',
            items: [
                {
                    productTypeId: 'pt-1',
                    type: 'New',
                    quantity: 2,
                    unitPrice: 3500,
                    mrp: 4500,
                    taxRate: 18,
                    taxAmount: 1260,
                    total: 8260,
                    serialNumbers: ['SN1', 'SN2'],
                },
            ],
        };

        savePurchaseDraft(draft);
        assert.equal(hasPurchaseDraft(), true);
        const loaded = loadValidatedPurchaseDraft();
        assert.ok(loaded);
        assert.equal(loaded.formData.supplierInvoiceNumber, 'INV-501');
        assert.equal(loaded.items.length, 1);

        clearPurchaseDraft();
        assert.equal(hasPurchaseDraft(), false);

        // Corrupted JSON is rejected and auto-cleared
        globalThis.sessionStorage.setItem('bsms_purchase_draft', '{"bad": true}');
        assert.equal(loadValidatedPurchaseDraft(), null);
        assert.equal(globalThis.sessionStorage.getItem('bsms_purchase_draft'), null);
    });

    it('saves, validates, loads, and clears StockTakeDraft and rejects corrupted drafts', () => {
        assert.equal(hasStockTakeDraft(), false);

        const draft: StockTakeDraft = {
            savedAt: '2026-01-20T12:00:00.000Z',
            counts: { 'inv-1': '5', 'inv-2': '0' },
            search: 'Amaron',
        };

        saveStockTakeDraft(draft);
        assert.equal(hasStockTakeDraft(), true);
        const loaded = loadValidatedStockTakeDraft();
        assert.ok(loaded);
        assert.equal(loaded.counts['inv-1'], '5');
        assert.equal(loaded.search, 'Amaron');

        clearStockTakeDraft();
        assert.equal(hasStockTakeDraft(), false);

        // Empty counts object is invalid and auto-cleared
        globalThis.sessionStorage.setItem('bsms_stock_take_draft', JSON.stringify({ savedAt: '2026-01-20', counts: {} }));
        assert.equal(loadValidatedStockTakeDraft(), null);
        assert.equal(globalThis.sessionStorage.getItem('bsms_stock_take_draft'), null);
    });
});
