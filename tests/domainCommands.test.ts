import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InventoryItem, InventoryLog, ProductType, Purchase, Transaction } from '../types.ts';
import {
    DomainValidationError,
    applyAddPurchase,
    applyAddStock,
    applyAddTransaction,
    applyAdjustStock,
    applyDeletePurchase,
    applyDeleteTransaction,
    applyStockTake,
    applyUpdatePurchase,
    applyUpdateStockQuantity,
    applyUpdateTransaction,
    computeDueRemindersSync,
    validatePurchaseRevert,
} from '../utils/domainCommands.ts';

const PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT1',
        brandName: 'Exide',
        name: 'InvaMaster 150Ah',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
        lowStockThreshold: 2,
    },
];

function makePurchase(partial: Partial<Purchase> = {}): Omit<Purchase, 'id'> {
    return {
        firmId: 'F1',
        supplierId: 'SUP1',
        supplierInvoiceNumber: 'INV-100',
        date: '2026-08-01',
        entryDate: '2026-08-01T10:00:00Z',
        items: [
            {
                productTypeId: 'PT1',
                type: 'New',
                quantity: 2,
                unitPrice: 10000,
                mrp: 14000,
                taxRate: 28,
                taxAmount: 5600,
                total: 25600,
                serialNumbers: ['SN-A1', 'SN-A2'],
            },
        ],
        subtotal: 20000,
        totalTax: 5600,
        totalAmount: 25600,
        status: 'Received',
        paymentStatus: 'Paid',
        paidAmount: 25600,
        ...partial,
    };
}

function makeSale(itemId: string, partial: Partial<Transaction> = {}): Omit<Transaction, 'id'> {
    return {
        firmId: 'F1',
        type: 'Sale',
        date: '2026-08-10T10:00:00Z',
        customerName: 'Ramesh',
        customerPhone: '9876543210',
        items: [
            {
                id: itemId,
                name: 'Exide InvaMaster 150Ah',
                quantity: 1,
                price: 13500,
                serialNumbers: 'SN-A1',
                guaranteePeriodMonths: 24,
                warrantyPeriodMonths: 12,
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 13500,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2953.13,
        total: 13500,
        payments: [{ method: 'Cash', amount: 13500 }],
        status: 'Paid',
        ...partial,
    };
}

describe('domainCommands: stock operations', () => {
    it('enforces serial uniqueness and reactivates sold serials', () => {
        const s1 = applyAddStock(
            { inventory: [], inventoryLogs: [], productTypes: PRODUCT_TYPES },
            {
                firmId: 'F1',
                productTypeId: 'PT1',
                type: 'New',
                serialNumber: '  SN-001 ',
                purchaseDate: '2026-08-01',
                purchasePrice: 10000,
                mrp: 14000,
                stock: 1,
            },
        );
        assert.equal(s1.item.serialNumber, 'SN-001');
        assert.equal(s1.inventory.length, 1);
        assert.equal(s1.inventoryLogs.length, 1);

        // Duplicate serial rejected
        assert.throws(
            () => applyAddStock(
                { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
                {
                    firmId: 'F1',
                    productTypeId: 'PT1',
                    type: 'New',
                    serialNumber: 'sn-001',
                    purchaseDate: '2026-08-02',
                    purchasePrice: 10000,
                    mrp: 14000,
                    stock: 1,
                },
            ),
            DomainValidationError,
        );

        // Mark sold (stock = 0) then reactivate
        const sold = applyAdjustStock(
            { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
            s1.item.id,
            0,
            'Sold',
        );
        assert.equal(sold.inventory[0].stock, 0);

        const reactivated = applyAddStock(
            { inventory: sold.inventory, inventoryLogs: sold.inventoryLogs, productTypes: PRODUCT_TYPES },
            {
                firmId: 'F1',
                productTypeId: 'PT1',
                type: 'New',
                serialNumber: 'SN-001',
                purchaseDate: '2026-08-05',
                purchasePrice: 10500,
                mrp: 14500,
                stock: 1,
            },
        );
        assert.equal(reactivated.inventory.length, 1);
        assert.equal(reactivated.inventory[0].id, s1.item.id);
        assert.equal(reactivated.inventory[0].stock, 1);
        assert.equal(reactivated.inventory[0].purchasePrice, 10500);
    });

    it('rejects negative stock and serial-tracked stock > 1', () => {
        const s1 = applyAddStock(
            { inventory: [], inventoryLogs: [], productTypes: PRODUCT_TYPES },
            {
                firmId: 'F1',
                productTypeId: 'PT1',
                type: 'New',
                serialNumber: 'SN-002',
                purchaseDate: '2026-08-01',
                purchasePrice: 10000,
                mrp: 14000,
                stock: 1,
            },
        );

        assert.throws(
            () => applyUpdateStockQuantity(
                { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
                s1.item.id,
                1,
            ),
            /scanning each serial number/i,
        );

        assert.throws(
            () => applyAdjustStock(
                { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
                s1.item.id,
                2,
                'Invalid',
            ),
            /in stock \(1\) or sold \(0\)/i,
        );

        assert.throws(
            () => applyAdjustStock(
                { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
                s1.item.id,
                -1,
                'Negative',
            ),
            /cannot be negative/i,
        );

        // Stock take clamps serial-tracked stock
        const st = applyStockTake(
            { inventory: s1.inventory, inventoryLogs: s1.inventoryLogs, productTypes: PRODUCT_TYPES },
            [{ inventoryItemId: s1.item.id, countedQty: 0 }],
        );
        assert.equal(st.changed, true);
        assert.equal(st.adjustedCount, 1);
        assert.equal(st.inventory[0].stock, 0);

        // A battery sold after it was counted must not come back into stock
        assert.throws(() => applyStockTake(
            { inventory: st.inventory, inventoryLogs: st.inventoryLogs, productTypes: PRODUCT_TYPES },
            [{ inventoryItemId: s1.item.id, countedQty: 1, stockAtCount: 1 }],
        ), /changed from 1 to 0 after it was counted/);
    });
});

describe('domainCommands: purchase lifecycle (stale-closure regression)', () => {
    it('updatePurchase preserves unchanged serials and rejects duplicates from other purchases', () => {
        // Purchase 1 adds SN-A1, SN-A2
        const p1 = applyAddPurchase(
            { purchases: [], inventory: [], inventoryLogs: [], productTypes: PRODUCT_TYPES },
            makePurchase(),
            'PUR-1',
        );
        assert.equal(p1.mutated.inventory?.length, 2);

        // Purchase 2 adds SN-B1
        const p2 = applyAddPurchase(
            {
                purchases: p1.mutated.purchases,
                inventory: p1.mutated.inventory!,
                inventoryLogs: p1.mutated.inventoryLogs!,
                productTypes: PRODUCT_TYPES,
            },
            makePurchase({
                supplierInvoiceNumber: 'INV-200',
                items: [{
                    productTypeId: 'PT1',
                    type: 'New',
                    quantity: 1,
                    unitPrice: 10000,
                    mrp: 14000,
                    taxRate: 28,
                    taxAmount: 2800,
                    total: 12800,
                    serialNumbers: ['SN-B1'],
                }],
            }),
            'PUR-2',
        );
        assert.equal(p2.mutated.inventory?.length, 3);

        // Update Purchase 1: keep SN-A1 unchanged, replace SN-A2 with SN-A3
        const updatedP1: Purchase = {
            ...p1.purchase,
            items: [{
                ...p1.purchase.items[0],
                serialNumbers: ['SN-A1', 'SN-A3'],
            }],
        };
        const u1 = applyUpdatePurchase(
            {
                purchases: p2.mutated.purchases,
                inventory: p2.mutated.inventory!,
                inventoryLogs: p2.mutated.inventoryLogs!,
                productTypes: PRODUCT_TYPES,
            },
            updatedP1,
        );
        const serialsAfterUpdate = u1.mutated.inventory!.map(i => i.serialNumber).sort();
        assert.deepEqual(serialsAfterUpdate, ['SN-A1', 'SN-A3', 'SN-B1']);

        // Update Purchase 1 again with a genuinely duplicate serial (SN-B1 from Purchase 2) -> rejected!
        assert.throws(
            () => applyUpdatePurchase(
                {
                    purchases: u1.mutated.purchases,
                    inventory: u1.mutated.inventory!,
                    inventoryLogs: u1.mutated.inventoryLogs!,
                    productTypes: PRODUCT_TYPES,
                },
                {
                    ...updatedP1,
                    items: [{
                        ...updatedP1.items[0],
                        serialNumbers: ['SN-A1', 'SN-B1'],
                    }],
                },
            ),
            /already in stock/i,
        );

        // Delete Purchase 1 after it was edited -> net purchase log aggregation reverts SN-A1 and SN-A3 cleanly
        const del = applyDeletePurchase(
            {
                purchases: u1.mutated.purchases,
                inventory: u1.mutated.inventory!,
                inventoryLogs: u1.mutated.inventoryLogs!,
                productTypes: PRODUCT_TYPES,
            },
            'PUR-1',
        );
        assert.deepEqual(del.mutated.inventory!.map(i => i.serialNumber), ['SN-B1']);
    });

    it('validatePurchaseRevert is read-only and blocks revert when stock was sold', () => {
        const p1 = applyAddPurchase(
            { purchases: [], inventory: [], inventoryLogs: [], productTypes: PRODUCT_TYPES },
            makePurchase(),
            'PUR-1',
        );
        const inventoryBefore = JSON.stringify(p1.mutated.inventory);
        const checkOk = validatePurchaseRevert(p1.purchase, p1.mutated.inventory!, p1.mutated.inventoryLogs!);
        assert.equal(checkOk.ok, true);
        assert.equal(JSON.stringify(p1.mutated.inventory), inventoryBefore);

        // Sell one battery from Purchase 1
        const soldInv = p1.mutated.inventory!.map((item, idx) => (idx === 0 ? { ...item, stock: 0 } : item));
        const checkFail = validatePurchaseRevert(p1.purchase, soldInv, p1.mutated.inventoryLogs!);
        assert.equal(checkFail.ok, false);
        assert.match(checkFail.error!, /partially sold/i);
    });

    it('updatePurchase propagates supplierId changes to linked inventory items and blocks when stock was sold', () => {
        const p1 = applyAddPurchase(
            { purchases: [], inventory: [], inventoryLogs: [], productTypes: PRODUCT_TYPES },
            makePurchase({ supplierId: 'SUP-OLD' }),
            'PUR-SUP-1',
        );
        assert.deepEqual(p1.mutated.inventory!.map(i => i.supplierId), ['SUP-OLD', 'SUP-OLD']);

        const updated = applyUpdatePurchase(
            {
                purchases: p1.mutated.purchases,
                inventory: p1.mutated.inventory!,
                inventoryLogs: p1.mutated.inventoryLogs!,
                productTypes: PRODUCT_TYPES,
            },
            { ...p1.purchase, supplierId: 'SUP-NEW' },
        );
        assert.ok(updated.mutated.inventory);
        assert.deepEqual(updated.mutated.inventory!.map(i => i.supplierId), ['SUP-NEW', 'SUP-NEW']);
        assert.deepEqual(updated.mutated.inventory!.map(i => i.serialNumber).sort(), ['SN-A1', 'SN-A2']);

        // Selling one unit blocks subsequent supplierId change via validatePurchaseRevert
        const soldInv = updated.mutated.inventory!.map((item, idx) => (idx === 0 ? { ...item, stock: 0 } : item));
        assert.throws(
            () => applyUpdatePurchase(
                {
                    purchases: updated.mutated.purchases,
                    inventory: soldInv,
                    inventoryLogs: updated.mutated.inventoryLogs!,
                    productTypes: PRODUCT_TYPES,
                },
                { ...updated.purchase, supplierId: 'SUP-ANOTHER' },
            ),
            DomainValidationError,
        );
    });
});

describe('domainCommands: sales lifecycle and reminder sync', () => {
    it('coordinates inventory, logs, warranty, scrap, and reversal on delete', () => {
        const inv: InventoryItem[] = [{
            id: 'INV-1',
            firmId: 'SHARED',
            productTypeId: 'PT1',
            type: 'New',
            serialNumber: 'SN-A1',
            purchaseDate: '2026-08-01',
            purchasePrice: 10000,
            mrp: 14000,
            stock: 1,
        }];

        const sale = applyAddTransaction(
            {
                inventory: inv,
                inventoryLogs: [],
                transactions: [],
                warrantyLogs: [],
                scrapInventory: [],
                productTypes: PRODUCT_TYPES,
            },
            makeSale('INV-1', {
                items: [
                    ...makeSale('INV-1').items,
                    {
                        id: 'BUYBACK-1',
                        name: 'Old Battery',
                        quantity: 1,
                        price: -1500,
                        isBuyback: true,
                        buybackBrand: 'Amaron',
                        buybackCapacity: '150Ah',
                        discount: { type: 'fixed', value: 0 },
                    },
                ],
            }),
            'TRN-1',
        );

        assert.equal(sale.mutated.inventory![0].stock, 0);
        assert.equal(sale.mutated.inventoryLogs!.length, 1);
        assert.equal(sale.mutated.warrantyLogs!.length, 1);
        assert.equal(sale.mutated.scrapInventory!.length, 1);
        assert.equal(sale.mutated.scrapInventory![0].category, 'Battery');

        // Update transaction to Quotation restores stock and clears warranty
        const updated = applyUpdateTransaction(
            {
                inventory: sale.mutated.inventory!,
                inventoryLogs: sale.mutated.inventoryLogs!,
                transactions: sale.mutated.transactions,
                warrantyLogs: sale.mutated.warrantyLogs!,
                scrapInventory: sale.mutated.scrapInventory!,
                productTypes: PRODUCT_TYPES,
            },
            'TRN-1',
            makeSale('INV-1', { status: 'Quotation' }),
        );
        assert.equal(updated.mutated.inventory![0].stock, 1);
        assert.equal(updated.mutated.warrantyLogs!.length, 0);

        // Delete original sale restores stock and clears warranty
        const deleted = applyDeleteTransaction(
            {
                inventory: sale.mutated.inventory!,
                inventoryLogs: sale.mutated.inventoryLogs!,
                transactions: sale.mutated.transactions,
                warrantyLogs: sale.mutated.warrantyLogs!,
                scrapInventory: sale.mutated.scrapInventory!,
                productTypes: PRODUCT_TYPES,
            },
            'TRN-1',
        );
        assert.equal(deleted.mutated.inventory![0].stock, 1);
        assert.equal(deleted.mutated.warrantyLogs!.length, 0);
        assert.equal(deleted.mutated.transactions.length, 0);
    });

    it('computeDueRemindersSync produces deduplicated notifications and sync key', () => {
        const now = new Date('2026-08-20T10:00:00Z');
        const overdueTx: Transaction = {
            ...makeSale('INV-1', {
                status: 'Due',
                date: '2026-08-01T10:00:00Z',
                paymentDueDate: '2026-08-10T10:00:00Z',
                payments: [],
            }),
            id: 'TRN-DUE-1',
        };
        const res = computeDueRemindersSync(
            {
                transactions: [overdueTx],
                purchases: [],
                inventory: [],
                productTypes: PRODUCT_TYPES,
                appNotifications: [],
                notificationSyncKey: '',
            },
            now,
        );
        assert.equal(res.changed, true);
        assert.ok(res.mutated.notificationSyncKey);
        assert.ok(res.mutated.appNotifications!.some(n => n.type === 'overdue' && n.referenceId === 'TRN-DUE-1'));
        assert.ok(res.mutated.appNotifications!.some(n => n.type === 'low_stock'));

        // Re-running with same sync key is a no-op
        const second = computeDueRemindersSync(
            {
                transactions: [overdueTx],
                purchases: [],
                inventory: [],
                productTypes: PRODUCT_TYPES,
                appNotifications: res.mutated.appNotifications!,
                notificationSyncKey: res.mutated.notificationSyncKey!,
            },
            now,
        );
        assert.equal(second.changed, false);
    });
});
