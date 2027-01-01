import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InventoryItem, Purchase, Transaction } from '../types.ts';
import {
    validateAndCanonicalizeSaleItems,
    applySaleToInventory,
    computeTransactionUpdateStockPlan,
    applyPurchaseStockToInventory,
    applyPurchasesBatchToInventory,
} from '../utils/inventoryMutations.ts';
import { validateBatterySerials } from '../utils/serialNumbers.ts';

function inv(partial: Partial<InventoryItem>): InventoryItem {
    return {
        id: 'INV-1',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: 'SN-100',
        purchaseDate: '2026-01-01',
        purchasePrice: 5000,
        mrp: 7000,
        stock: 1,
        ...partial,
    };
}

function saleItem(partial: Partial<Transaction['items'][number]>): Transaction['items'][number] {
    return {
        id: 'INV-1',
        name: 'Exide 150Ah',
        quantity: 1,
        price: 6500,
        serialNumbers: 'SN-100',
        discount: { type: 'fixed', value: 0 },
        ...partial,
    };
}

function tx(partial: Partial<Transaction>): Transaction {
    return {
        id: 'TRN-1',
        firmId: 'FIRM-1',
        type: 'Sale',
        date: '2026-02-01T10:00:00.000Z',
        customerName: 'Alice',
        items: [saleItem({})],
        subtotal: 6500,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1000,
        total: 6500,
        payments: [{ method: 'Cash', amount: 6500 }],
        status: 'Paid',
        ...partial,
    };
}

function purchase(partial: Partial<Purchase>): Purchase {
    return {
        id: 'PUR-1',
        firmId: 'FIRM-1',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'SINV-1',
        date: '2026-02-01',
        entryDate: '2026-02-01',
        items: [],
        subtotal: 5000,
        totalTax: 900,
        totalAmount: 5900,
        status: 'Received',
        paymentStatus: 'Paid',
        paidAmount: 5900,
        ...partial,
    };
}

const getProductName = (id: string) => `Product ${id}`;

describe('inventoryMutations: sale validation & canonical serial resolution', () => {
    it('rejects selling a zero-stock serialized unit', () => {
        const inventory = [inv({ id: 'INV-SOLD', serialNumber: 'SN-SOLD', stock: 0 })];
        const result = validateAndCanonicalizeSaleItems(
            [saleItem({ id: 'INV-SOLD', serialNumbers: 'SN-SOLD' })],
            inventory,
            { isQuotation: false, isReturn: false },
        );
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.match(result.error, /Insufficient stock/i);
        }
    });

    it('rejects selling an item missing from inventory (e.g. stale draft)', () => {
        const result = validateAndCanonicalizeSaleItems(
            [saleItem({ id: 'INV-GONE', name: 'Stale Battery', serialNumbers: 'SN-404' })],
            [],
            { isQuotation: false, isReturn: false },
        );
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.match(result.error, /no longer in inventory/i);
        }
    });

    it('rejects when combined lines exceed available non-serialized stock', () => {
        const inventory = [inv({ id: 'BATCH-1', serialNumber: '', stock: 3 })];
        const result = validateAndCanonicalizeSaleItems(
            [
                saleItem({ id: 'BATCH-1', quantity: 2, serialNumbers: 'A, B' }),
                saleItem({ id: 'BATCH-1', quantity: 2, serialNumbers: 'C, D' }),
            ],
            inventory,
            { isQuotation: false, isReturn: false },
        );
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.match(result.error, /3 available, 4 requested/i);
        }
    });

    it('overwrites tampered cart serials with canonical inventory serial for warranties', () => {
        const inventory = [inv({ id: 'INV-1', serialNumber: '  CANON-001  ', stock: 1 })];
        const result = validateAndCanonicalizeSaleItems(
            [saleItem({ id: 'INV-1', serialNumbers: 'TAMPERED-999' })],
            inventory,
            { isQuotation: false, isReturn: false },
        );
        assert.equal(result.ok, true);
        if (result.ok) {
            assert.equal(result.items[0].serialNumbers, 'CANON-001');
        }
    });

    it('allows quotations, returns, custom items, and buybacks without stock rejection', () => {
        const emptyInv: InventoryItem[] = [];

        const quotation = validateAndCanonicalizeSaleItems(
            [saleItem({ id: 'INV-SOLD', serialNumbers: 'SN-SOLD' })],
            emptyInv,
            { isQuotation: true, isReturn: false },
        );
        assert.equal(quotation.ok, true);

        const ret = validateAndCanonicalizeSaleItems(
            [saleItem({ id: 'INV-SOLD', serialNumbers: 'SN-SOLD' })],
            [inv({ id: 'INV-SOLD', serialNumber: 'SN-SOLD', stock: 0 })],
            { isQuotation: false, isReturn: true },
        );
        assert.equal(ret.ok, true);

        const customAndBuyback = validateAndCanonicalizeSaleItems(
            [
                saleItem({ id: 'custom-1', isCustom: true, serialNumbers: '' }),
                saleItem({ id: 'buyback-1', isBuyback: true, serialNumbers: '' }),
            ],
            emptyInv,
            { isQuotation: false, isReturn: false },
        );
        assert.equal(customAndBuyback.ok, true);
    });

    it('applySaleToInventory deducts stock and emits negative log delta for sales', () => {
        const inventory = [inv({ id: 'INV-1', serialNumber: 'SN-100', stock: 1 })];
        const committed = tx({ items: [saleItem({ id: 'INV-1', quantity: 1 })] });
        const { inventory: next, logs } = applySaleToInventory(committed, inventory, getProductName);
        assert.equal(next[0].stock, 0);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].change, -1);
        assert.equal(logs[0].newQuantity, 0);
        assert.equal(logs[0].reason, 'Sale');
    });
});

describe('inventoryMutations: transaction edit stock guard & log signs', () => {
    it('logs negative change when a sale edit deducts additional stock', () => {
        const inventory = [inv({ id: 'BATCH-1', serialNumber: '', stock: 5 })];
        const original = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 1, serialNumbers: '' })] });
        const { id: _id, ...updated } = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 3, serialNumbers: '' })] });

        const plan = computeTransactionUpdateStockPlan(original, updated, inventory, getProductName);
        assert.equal(plan.ok, true);
        if (plan.ok) {
            assert.equal(plan.inventory[0].stock, 3);
            assert.equal(plan.logs.length, 1);
            assert.equal(plan.logs[0].change, -2);
            assert.equal(plan.logs[0].newQuantity, 3);
        }
    });

    it('logs positive change when a sale edit reduces sold quantity and restores stock', () => {
        const inventory = [inv({ id: 'BATCH-1', serialNumber: '', stock: 2 })];
        const original = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 3, serialNumbers: '' })] });
        const { id: _id, ...updated } = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 1, serialNumbers: '' })] });

        const plan = computeTransactionUpdateStockPlan(original, updated, inventory, getProductName);
        assert.equal(plan.ok, true);
        if (plan.ok) {
            assert.equal(plan.inventory[0].stock, 4);
            assert.equal(plan.logs.length, 1);
            assert.equal(plan.logs[0].change, 2);
            assert.equal(plan.logs[0].newQuantity, 4);
        }
    });

    it('rejects a sale edit that requests more stock than available', () => {
        const inventory = [inv({ id: 'BATCH-1', serialNumber: '', stock: 1 })];
        const original = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 1, serialNumbers: '' })] });
        const { id: _id, ...updated } = tx({ items: [saleItem({ id: 'BATCH-1', quantity: 4, serialNumbers: '' })] });

        const plan = computeTransactionUpdateStockPlan(original, updated, inventory, getProductName);
        assert.equal(plan.ok, false);
        if (!plan.ok) {
            assert.match(plan.error, /1 available, 3 additional requested/i);
        }
    });

    it('rejects converting a quotation to a sale when serialized unit is already sold', () => {
        const inventory = [inv({ id: 'INV-1', serialNumber: 'SN-100', stock: 0 })];
        const original = tx({ status: 'Quotation', items: [saleItem({ id: 'INV-1', quantity: 1 })] });
        const { id: _id, ...updated } = tx({ status: 'Paid', items: [saleItem({ id: 'INV-1', quantity: 1 })] });

        const plan = computeTransactionUpdateStockPlan(original, updated, inventory, getProductName);
        assert.equal(plan.ok, false);
    });

    it('canonicalizes serials when updating a sale', () => {
        const inventory = [inv({ id: 'INV-1', serialNumber: 'REAL-SN', stock: 0 })];
        const original = tx({ items: [saleItem({ id: 'INV-1', serialNumbers: 'REAL-SN' })] });
        const { id: _id, ...updated } = tx({ items: [saleItem({ id: 'INV-1', serialNumbers: 'EDITED-SN' })] });

        const plan = computeTransactionUpdateStockPlan(original, updated, inventory, getProductName);
        assert.equal(plan.ok, true);
        if (plan.ok) {
            assert.equal(plan.items[0].serialNumbers, 'REAL-SN');
        }
    });
});

describe('inventoryMutations: purchase stock intake', () => {
    it('rejects duplicate serials within a single purchase invoice', () => {
        let seq = 0;
        const bill = purchase({
            items: [
                {
                    productTypeId: 'PT-1',
                    type: 'New',
                    quantity: 3,
                    unitPrice: 4000,
                    mrp: 6000,
                    taxRate: 28,
                    taxAmount: 1120,
                    total: 12000,
                    serialNumbers: ['DUP-1', 'dup-1', 'UNIQ-2'],
                },
            ],
        });

        const result = applyPurchaseStockToInventory(bill, [], getProductName, () => `ID-${++seq}`);
        assert.equal(result.inventory.length, 2);
        assert.deepEqual(result.inventory.map(i => i.serialNumber), ['DUP-1', 'UNIQ-2']);
        assert.deepEqual(result.duplicateSerials, ['dup-1']);
        assert.equal(result.logs.length, 2);
        assert.deepEqual(result.logs.map(l => l.change), [1, 1]);
    });

    it('reactivates a previously sold serial record instead of creating a duplicate', () => {
        const existing = [inv({ id: 'INV-OLD', serialNumber: 'SN-REUSE', stock: 0, purchasePrice: 3000 })];
        const bill = purchase({
            items: [
                {
                    productTypeId: 'PT-1',
                    type: 'New',
                    quantity: 1,
                    unitPrice: 4500,
                    mrp: 6500,
                    taxRate: 28,
                    taxAmount: 1260,
                    total: 4500,
                    serialNumbers: ['SN-REUSE'],
                },
            ],
        });

        const result = applyPurchaseStockToInventory(bill, existing, getProductName);
        assert.equal(result.inventory.length, 1);
        assert.equal(result.inventory[0].id, 'INV-OLD');
        assert.equal(result.inventory[0].stock, 1);
        assert.equal(result.inventory[0].purchasePrice, 4500);
        assert.equal(result.duplicateSerials.length, 0);
        assert.equal(result.logs.length, 1);
        assert.equal(result.logs[0].change, 1);
    });

    it('adds a non-serialized inventory batch when serialNumbers is empty and quantity > 0', () => {
        let seq = 0;
        const bill = purchase({
            items: [
                {
                    productTypeId: 'PT-WATER',
                    type: 'New',
                    quantity: 10,
                    unitPrice: 50,
                    mrp: 80,
                    taxRate: 18,
                    taxAmount: 90,
                    total: 590,
                    batchNumber: 'B-2026',
                    serialNumbers: [],
                },
            ],
        });

        const result = applyPurchaseStockToInventory(bill, [], getProductName, () => `BATCH-${++seq}`);
        assert.equal(result.inventory.length, 1);
        assert.equal(result.inventory[0].id, 'BATCH-1');
        assert.equal(result.inventory[0].serialNumber, '');
        assert.equal(result.inventory[0].stock, 10);
        assert.equal(result.inventory[0].batchNumber, 'B-2026');
        assert.equal(result.logs.length, 1);
        assert.equal(result.logs[0].change, 10);
        assert.equal(result.logs[0].newQuantity, 10);
        assert.equal(result.logs[0].referenceId, 'PUR-1');
    });

    it('rejects duplicate serials across multiple received bills in applyPurchasesBatchToInventory', () => {
        let seq = 0;
        const bill1 = purchase({
            id: 'PUR-A',
            supplierInvoiceNumber: 'INV-A',
            items: [
                {
                    productTypeId: 'PT-1',
                    type: 'New',
                    quantity: 1,
                    unitPrice: 4000,
                    mrp: 6000,
                    taxRate: 28,
                    taxAmount: 1120,
                    total: 4000,
                    serialNumbers: ['CROSS-1'],
                },
            ],
        });
        const bill2 = purchase({
            id: 'PUR-B',
            supplierInvoiceNumber: 'INV-B',
            items: [
                {
                    productTypeId: 'PT-1',
                    type: 'New',
                    quantity: 2,
                    unitPrice: 4000,
                    mrp: 6000,
                    taxRate: 28,
                    taxAmount: 2240,
                    total: 8000,
                    serialNumbers: ['CROSS-1', 'CROSS-2'],
                },
            ],
        });

        const result = applyPurchasesBatchToInventory([bill1, bill2], [], getProductName, () => `ID-${++seq}`);
        assert.equal(result.inventory.length, 2);
        assert.deepEqual(result.inventory.map(i => i.serialNumber), ['CROSS-1', 'CROSS-2']);
        assert.deepEqual(result.duplicateSerials, ['CROSS-1']);
        assert.equal(result.logs.length, 2);
    });
});

describe('inventoryMutations: sold-out batches and credit-note edits', () => {
    const batch = (stock: number) => inv({ id: 'B1', serialNumber: '', stock });
    const line = (quantity: number) => saleItem({ id: 'B1', serialNumbers: '', quantity });

    it('keeps a sold-out batch so a later return can restore its stock', () => {
        const sold = applySaleToInventory(tx({ items: [line(3)] }), [batch(3)], getProductName);
        assert.equal(sold.inventory.find(i => i.id === 'B1')?.stock, 0);
        const returned = applySaleToInventory(tx({ type: 'Return', items: [line(2)] }), sold.inventory, getProductName);
        assert.equal(returned.inventory[0].stock, 2);
    });

    it('reduces stock when an edited credit note returns fewer units', () => {
        const original = tx({ type: 'Return', items: [line(3)] });
        const plan = computeTransactionUpdateStockPlan(original, tx({ type: 'Return', items: [line(1)] }), [batch(3)], getProductName);
        assert.ok(plan.ok);
        assert.equal(plan.inventory[0].stock, 1);
        assert.equal(plan.logs[0].change, -2);
    });
});

describe('serialNumbers: validateBatterySerials excludeSerials', () => {
    const liveInventory: InventoryItem[] = [
        inv({ id: 'INV-OWNED-1', serialNumber: 'SN-OWN-1', stock: 1 }),
        inv({ id: 'INV-OWNED-2', serialNumber: 'SN-OWN-2', stock: 1 }),
        inv({ id: 'INV-OTHER', serialNumber: 'SN-OTHER', stock: 1 }),
    ];

    it('allows unchanged owned serials with case-insensitive and trimmed matching', () => {
        const error = validateBatterySerials(
            ['sn-own-1', '  SN-OWN-2  '],
            2,
            liveInventory,
            undefined,
            { excludeSerials: [' SN-OWN-1 ', 'sn-own-2'] },
        );
        assert.equal(error, null);
    });

    it('still rejects duplicate serials inside the same entry even when excluded', () => {
        const error = validateBatterySerials(
            ['SN-OWN-1', 'sn-own-1'],
            2,
            liveInventory,
            undefined,
            { excludeSerials: ['SN-OWN-1'] },
        );
        assert.ok(error);
        assert.match(error, /Duplicate serial/i);
    });

    it('still rejects collisions with other live stock not in excludeSerials', () => {
        const error = validateBatterySerials(
            ['SN-OWN-1', 'SN-OTHER'],
            2,
            liveInventory,
            undefined,
            { excludeSerials: ['SN-OWN-1', 'SN-OWN-2'] },
        );
        assert.ok(error);
        assert.match(error, /already in stock/i);
    });

    it('rejects live serials when excludeSerials is not provided', () => {
        const error = validateBatterySerials(['SN-OWN-1'], 1, liveInventory);
        assert.ok(error);
        assert.match(error, /already in stock/i);
    });
});
