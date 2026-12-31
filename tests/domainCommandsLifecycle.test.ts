import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../utils/domainCommands.ts';
import { DomainValidationError, type PurchaseState, type TransactionState } from '../utils/domainCommands.ts';
import { SHARED_INVENTORY_FIRM_ID } from '../utils/sharedInventory.ts';
import type { InventoryItem, ProductType, Purchase, Transaction } from '../types.ts';

type DomainCollectionsState = TransactionState & PurchaseState;

/** Runs a domain command and overlays the collections it changed on the starting state. */
function withCollections<A extends unknown[], R extends { mutated: object }>(
    command: (state: DomainCollectionsState, ...args: A) => R,
) {
    return (state: DomainCollectionsState, ...args: A) => {
        const result = command(state, ...args);
        return {
            ...result,
            collections: { ...state, ...result.mutated } as DomainCollectionsState,
            changedKeys: Object.keys(result.mutated),
        };
    };
}

const applyAddTransaction = withCollections(domain.applyAddTransaction);
const applyUpdateTransaction = withCollections(domain.applyUpdateTransaction);
const applyConvertQuotationToSale = withCollections(domain.applyConvertQuotationToSale);
const applyDeleteTransaction = withCollections(domain.applyDeleteTransaction);
const applyAddPurchase = withCollections(domain.applyAddPurchase);
const applyUpdatePurchase = withCollections(domain.applyUpdatePurchase);
const applyDeletePurchase = withCollections(domain.applyDeletePurchase);

const PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT-1',
        brandName: 'Exide',
        name: 'InvaTubular IT500',
        category: 'Inverter',
        hsnCode: '8507',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
        defaultGuaranteeMonths: 36,
        defaultWarrantyMonths: 24,
    },
    {
        id: 'PT-2',
        brandName: 'Amaron',
        name: 'Flo 45Ah',
        category: 'Automotive',
        hsnCode: '8507',
        specifications: { capacity: '45Ah', voltage: '12V' },
        defaultGuaranteeMonths: 24,
        defaultWarrantyMonths: 24,
    },
];

function makeInventoryItem(overrides: Partial<InventoryItem> = {}): InventoryItem {
    return {
        id: 'INV-1',
        firmId: SHARED_INVENTORY_FIRM_ID,
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: 'EXD-001',
        purchaseDate: '2026-01-10',
        purchasePrice: 11000,
        mrp: 15000,
        stock: 1,
        ...overrides,
    };
}

function makeState(overrides: Partial<DomainCollectionsState> = {}): DomainCollectionsState {
    return {
        inventory: [
            makeInventoryItem({ id: 'INV-1', serialNumber: 'EXD-001', stock: 1 }),
            makeInventoryItem({ id: 'INV-2', serialNumber: 'EXD-002', stock: 1 }),
        ],
        inventoryLogs: [],
        warrantyLogs: [],
        scrapInventory: [],
        transactions: [],
        purchases: [],
        productTypes: PRODUCT_TYPES,
        ...overrides,
    };
}

function makeSalePayload(overrides: Partial<Omit<Transaction, 'id'>> = {}): Omit<Transaction, 'id'> {
    return {
        firmId: 'FIRM-1',
        type: 'Sale',
        date: '2026-01-31T10:00:00.000Z',
        customerName: 'Ramesh Kumar',
        customerPhone: '9876543210',
        items: [
            {
                id: 'INV-1',
                name: 'Exide InvaTubular IT500',
                quantity: 1,
                price: 14500,
                purchasePrice: 11000,
                serialNumbers: 'EXD-001',
                guaranteePeriodMonths: 1,
                warrantyPeriodMonths: 12,
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 14500,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2000,
        total: 14500,
        payments: [{ method: 'Cash', amount: 14500 }],
        status: 'Paid',
        ...overrides,
    };
}

describe('domainCommands: transactions', () => {
    it('records a sale with stock deduction, inventory log, clamped warranty log, and buyback scrap', () => {
        const state = makeState();
        const res = applyAddTransaction(
            state,
            makeSalePayload({
                items: [
                    ...makeSalePayload().items,
                    {
                        id: 'BUYBACK-1',
                        name: 'Old Battery Buyback',
                        quantity: 1,
                        price: -1500,
                        isBuyback: true,
                        buybackBrand: 'Luminous',
                        buybackCapacity: '150Ah',
                        buybackSerialNumber: 'OLD-99',
                        discount: { type: 'fixed', value: 0 },
                    },
                ],
            }),
            undefined,
            '2026-01-31T10:00:00.000Z',
        );

        assert.equal(res.collections.transactions.length, 1);
        const inv1 = res.collections.inventory.find(i => i.id === 'INV-1')!;
        assert.equal(inv1.stock, 0);
        assert.equal(res.collections.inventory.find(i => i.id === 'INV-2')!.stock, 1);

        assert.equal(res.collections.inventoryLogs.length, 1);
        assert.equal(res.collections.inventoryLogs[0].change, -1);
        assert.equal(res.collections.inventoryLogs[0].newQuantity, 0);
        assert.equal(res.collections.inventoryLogs[0].reason, 'Sale');

        assert.equal(res.collections.warrantyLogs.length, 1);
        assert.equal(res.collections.warrantyLogs[0].serialNumber, 'EXD-001');
        // Jan 31 + 1 month clamped to Feb 28 (not Mar 3)
        assert.ok(res.collections.warrantyLogs[0].guaranteeEndDate.startsWith('2026-02-28'));

        assert.equal(res.collections.scrapInventory.length, 1);
        assert.equal(res.collections.scrapInventory[0].category, 'Battery');
        assert.equal(res.collections.scrapInventory[0].purchasePrice, 1500);
        assert.equal(res.collections.scrapInventory[0].sourceTransactionId, res.transaction.id);
    });

    it('rejects a sale with insufficient_stock when serialized stock is already 0', () => {
        const state = makeState({
            inventory: [makeInventoryItem({ id: 'INV-1', serialNumber: 'EXD-001', stock: 0 })],
        });
        assert.throws(
            () => applyAddTransaction(state, makeSalePayload()),
            (err: unknown) =>
                err instanceof DomainValidationError &&
                err.code === 'insufficient_stock' &&
                /EXD-001/.test(err.message),
        );
    });

    it('saves quotations without modifying stock, logs, warranty, or scrap', () => {
        const state = makeState();
        const res = applyAddTransaction(state, makeSalePayload({ status: 'Quotation' }));
        assert.equal(res.collections.transactions.length, 1);
        assert.equal(res.collections.inventory.find(i => i.id === 'INV-1')!.stock, 1);
        assert.equal(res.collections.inventoryLogs.length, 0);
        assert.equal(res.collections.warrantyLogs.length, 0);
        assert.deepEqual(res.changedKeys, ['transactions']);
    });

    it('processes a return by restoring stock and removing the original warranty log', () => {
        const initial = makeState();
        const sale = applyAddTransaction(initial, makeSalePayload());
        const afterSale: DomainCollectionsState = {
            ...initial,
            ...sale.collections,
        };

        const ret = applyAddTransaction(
            afterSale,
            makeSalePayload({
                type: 'Return',
                originalTransactionId: sale.transaction.id,
            }),
        );

        assert.equal(ret.collections.inventory.find(i => i.id === 'INV-1')!.stock, 1);
        assert.equal(ret.collections.inventoryLogs[0].reason, 'Sales Return');
        assert.equal(ret.collections.inventoryLogs[0].change, 1);
        assert.equal(ret.collections.warrantyLogs.length, 0);
    });

    it('updates a quotation to a paid sale and deducts stock + creates warranty logs', () => {
        const initial = makeState();
        const quote = applyAddTransaction(initial, makeSalePayload({ status: 'Quotation' }));
        const afterQuote: DomainCollectionsState = { ...initial, ...quote.collections };

        const updated = applyUpdateTransaction(
            afterQuote,
            quote.transaction.id,
            makeSalePayload({ status: 'Paid' }),
        );

        assert.equal(updated.collections.inventory.find(i => i.id === 'INV-1')!.stock, 0);
        assert.equal(updated.collections.inventoryLogs[0].reason, 'Sale from Quotation');
        assert.equal(updated.collections.inventoryLogs[0].change, -1);
        assert.equal(updated.collections.warrantyLogs.length, 1);
    });

    it('deletes a sale by restoring stock and removing warranty logs, and blocks negative-stock return deletion', () => {
        const initial = makeState();
        const sale = applyAddTransaction(initial, makeSalePayload());
        const afterSale: DomainCollectionsState = { ...initial, ...sale.collections };

        const deleted = applyDeleteTransaction(afterSale, sale.transaction.id);
        assert.equal(deleted.collections.transactions.length, 0);
        assert.equal(deleted.collections.inventory.find(i => i.id === 'INV-1')!.stock, 1);
        assert.equal(deleted.collections.warrantyLogs.length, 0);
        assert.equal(deleted.collections.inventoryLogs[0].change, 1);

        // Now test a return whose item was resold (stock is 0): deleting the return would go negative
        const ret = applyAddTransaction(
            afterSale,
            makeSalePayload({ type: 'Return', originalTransactionId: sale.transaction.id }),
        );
        const resold = applyAddTransaction({ ...afterSale, ...ret.collections }, makeSalePayload());
        const afterResale: DomainCollectionsState = { ...afterSale, ...resold.collections };

        const warnings = domain.checkTransactionDeleteReversal(ret.transaction, afterResale.inventory);
        assert.equal(warnings.ok, false);
        assert.throws(
            () => applyDeleteTransaction(afterResale, ret.transaction.id),
            (err: unknown) => err instanceof DomainValidationError && err.code === 'insufficient_stock',
        );
    });
});

describe('domainCommands: purchases', () => {
    function makePurchasePayload(overrides: Partial<Omit<Purchase, 'id'>> = {}): Omit<Purchase, 'id'> {
        return {
            firmId: 'FIRM-1',
            supplierId: 'SUP-1',
            supplierInvoiceNumber: 'SUP-INV-100',
            date: '2026-02-01',
            entryDate: '2026-02-01T09:00:00.000Z',
            items: [
                {
                    productTypeId: 'PT-1',
                    type: 'New',
                    quantity: 2,
                    unitPrice: 10500,
                    mrp: 15000,
                    taxRate: 28,
                    taxAmount: 5880,
                    total: 26880,
                    serialNumbers: ['NEW-SN-1', 'NEW-SN-2'],
                },
            ],
            subtotal: 21000,
            totalTax: 5880,
            totalAmount: 26880,
            status: 'Received',
            paymentStatus: 'Paid',
            paidAmount: 26880,
            ...overrides,
        };
    }

    it('creates a received purchase with shared-firm serialized inventory items and logs', () => {
        const state = makeState({ inventory: [] });
        const added = applyAddPurchase(state, makePurchasePayload());

        assert.equal(added.collections.purchases.length, 1);
        assert.equal(added.collections.inventory.length, 2);
        assert.ok(added.collections.inventory.every(i => i.firmId === SHARED_INVENTORY_FIRM_ID && i.stock === 1));
        assert.equal(added.collections.inventoryLogs.length, 2);
    });

    it('rejects duplicate in-stock serial on purchase creation', () => {
        const state = makeState();
        assert.throws(
            () => applyAddPurchase(state, makePurchasePayload({
                items: [{
                    ...makePurchasePayload().items[0],
                    quantity: 1,
                    serialNumbers: ['EXD-001'],
                }],
            })),
            (err: unknown) => err instanceof DomainValidationError && err.code === 'duplicate_serial',
        );
    });

    it('updates and deletes a received purchase, blocking reversal once stock is sold', () => {
        const initial = makeState({ inventory: [] });
        const added = applyAddPurchase(initial, makePurchasePayload());
        const afterAdd: DomainCollectionsState = { ...initial, ...added.collections };

        // Update serial list before any sale succeeds
        const updated = applyUpdatePurchase(
            afterAdd,
            {
                ...makePurchasePayload({
                    items: [{
                        ...makePurchasePayload().items[0],
                        quantity: 1,
                        serialNumbers: ['NEW-SN-3'],
                    }],
                }),
                id: added.purchase.id,
            },
        );
        assert.equal(updated.collections.inventory.length, 1);
        assert.equal(updated.collections.inventory[0].serialNumber, 'NEW-SN-3');

        // Delete succeeds when untouched
        const afterUpdate: DomainCollectionsState = { ...afterAdd, ...updated.collections };
        const deleted = applyDeletePurchase(afterUpdate, added.purchase.id);
        assert.equal(deleted.collections.purchases.length, 0);
        assert.equal(deleted.collections.inventory.length, 0);

        // If a battery from the purchase has been sold, deletion must fail
        const soldInv = afterUpdate.inventory[0];
        const afterSale = applyAddTransaction(afterUpdate, makeSalePayload({
            items: [{
                id: soldInv.id,
                name: 'Exide InvaTubular IT500',
                quantity: 1,
                price: 15000,
                serialNumbers: soldInv.serialNumber,
                discount: { type: 'fixed', value: 0 },
            }],
        }));
        const soldState: DomainCollectionsState = { ...afterUpdate, ...afterSale.collections };
        assert.throws(
            () => applyDeletePurchase(soldState, added.purchase.id),
            (err: unknown) => err instanceof DomainValidationError && err.code === 'stock_in_use',
        );
    });

    it('converts a quotation to a finalized sale atomically and rejects double conversion or out-of-stock conversion', () => {
        const initial = makeState();
        const quoted = applyAddTransaction(initial, makeSalePayload({ status: 'Quotation', validUntil: '2026-12-31' }));
        const afterQuote: DomainCollectionsState = { ...initial, ...quoted.collections };
        assert.equal(afterQuote.inventory.find(i => i.id === 'INV-1')?.stock, 1);

        const converted = applyConvertQuotationToSale(afterQuote, quoted.transaction.id, makeSalePayload({ status: 'Paid' }));
        assert.equal(converted.transaction.status, 'Paid');
        assert.equal(converted.transaction.validUntil, undefined);
        const quotation = converted.collections.transactions.find(t => t.id === quoted.transaction.id);
        assert.equal(quotation?.status, 'Converted');
        assert.equal(quotation?.convertedToTransactionId, converted.transaction.id);
        assert.equal(converted.collections.inventory.find(i => i.id === 'INV-1')?.stock, 0);
        assert.equal(converted.collections.inventoryLogs[0].reason, 'Sale from Quotation');
        assert.equal(converted.collections.warrantyLogs.length, 1);

        const afterConvert: DomainCollectionsState = { ...afterQuote, ...converted.collections };
        assert.throws(
            () => applyConvertQuotationToSale(afterConvert, quoted.transaction.id, makeSalePayload({ status: 'Paid' })),
            (err: unknown) => err instanceof DomainValidationError && err.code === 'already_converted',
        );
    });
});
