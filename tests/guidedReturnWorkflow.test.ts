import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
    AppConfig,
    InventoryItem,
    ProductType,
    ScrapItem,
    Transaction,
    WarrantyLog,
} from '../types.ts';
import {
    restoreCartItemsFromTransaction,
    getReturnableQuantityForSale,
} from '../utils/posGstMetadata.ts';
import {
    applySaleToInventory,
    computeStockAdjustments,
} from '../utils/inventoryMutations.ts';
import {
    applyAddTransaction,
    applyCancelTransaction,
    applyUpdateTransaction,
    checkTransactionDeleteReversal,
    type TransactionState,
} from '../utils/domainCommands.ts';
import { assertReturnWithinSale, CheckoutError } from '../server/services/checkout.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';

const PRODUCT_TYPE: ProductType = {
    id: 'pt-exide-150',
    brandName: 'Exide',
    name: 'InvaMaster 150Ah',
    category: 'Inverter',
    hsnCode: '85072000',
    specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
    defaultGuaranteeMonths: 24,
    defaultWarrantyMonths: 36,
};

function makeBatchInventory(overrides: Partial<InventoryItem> = {}): InventoryItem {
    return {
        id: 'inv-batch-1',
        firmId: 'SHARED',
        productTypeId: PRODUCT_TYPE.id,
        type: 'New',
        serialNumber: '',
        batchNumber: 'BATCH-2026',
        purchaseDate: '2026-01-01',
        purchasePrice: 9000,
        mrp: 12000,
        stock: 0,
        ...overrides,
    };
}

function makeSale(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'TRN-SALE-1',
        invoiceNumber: 'INV/26-27/0001',
        firmId: 'FIRM001',
        type: 'Sale',
        date: '2026-05-01T10:00:00.000Z',
        customerId: 'cust-1',
        customerName: 'Ramesh Traders',
        customerPhone: '9876543210',
        items: [
            {
                id: 'inv-batch-1',
                name: 'Exide InvaMaster 150Ah',
                quantity: 2,
                price: 12000,
                purchasePrice: 9000,
                serialNumbers: 'SN-BAT-001, SN-BAT-002',
                guaranteePeriodMonths: 24,
                warrantyPeriodMonths: 36,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85072000',
                gstRate: 28,
            },
        ],
        subtotal: 24000,
        discount: { type: 'percentage', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 5250,
        total: 24000,
        payments: [{ method: 'Cash', amount: 24000 }],
        status: 'Paid',
        ...overrides,
    };
}

function makeReturn(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'TRN-RET-1',
        invoiceNumber: 'CN/26-27/0001',
        firmId: 'FIRM001',
        type: 'Return',
        originalTransactionId: 'TRN-SALE-1',
        originalInvoiceNumber: 'INV/26-27/0001',
        date: '2026-05-02T10:00:00.000Z',
        customerId: 'cust-1',
        customerName: 'Ramesh Traders',
        customerPhone: '9876543210',
        items: [
            {
                id: 'inv-batch-1',
                name: 'Exide InvaMaster 150Ah',
                quantity: 1,
                price: 12000,
                purchasePrice: 9000,
                serialNumbers: 'SN-BAT-001',
                returnDisposition: 'scrap',
                guaranteePeriodMonths: 24,
                warrantyPeriodMonths: 36,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85072000',
                gstRate: 28,
            },
        ],
        subtotal: 12000,
        discount: { type: 'percentage', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 2625,
        total: 12000,
        payments: [],
        status: 'Due',
        ...overrides,
    };
}

describe('restoreCartItemsFromTransaction return hydration', () => {
    it('populates availableReturnSerials and aligns initial serialNumbers with quantity on multi-unit sale', () => {
        const sale = makeSale();
        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: sale,
            isReturnMode: true,
            inventory: [makeBatchInventory()],
            productTypes: [PRODUCT_TYPE],
            existingTransactions: [sale],
        });

        assert.equal(restored.length, 1);
        assert.equal(restored[0].quantity, 2);
        assert.equal(restored[0].maxStock, 2);
        assert.deepEqual(restored[0].availableReturnSerials, ['SN-BAT-001', 'SN-BAT-002']);
        assert.deepEqual(restored[0].serialNumbers, ['SN-BAT-001', 'SN-BAT-002']);
        assert.equal(restored[0].returnDisposition, 'restock');
    });

    it('subtracts already-returned serials from active credit notes and ignores cancelled ones', () => {
        const sale = makeSale();
        const activeReturn = makeReturn();
        const cancelledReturn = makeReturn({
            id: 'TRN-RET-CANCELLED',
            status: 'Cancelled',
            items: [{ ...makeReturn().items[0], serialNumbers: 'SN-BAT-002' }],
        });

        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: sale,
            isReturnMode: true,
            inventory: [makeBatchInventory()],
            productTypes: [PRODUCT_TYPE],
            existingTransactions: [sale, activeReturn, cancelledReturn],
        });

        assert.equal(restored.length, 1);
        assert.equal(restored[0].quantity, 1);
        assert.deepEqual(restored[0].availableReturnSerials, ['SN-BAT-002']);
        assert.deepEqual(restored[0].serialNumbers, ['SN-BAT-002']);
        assert.equal(getReturnableQuantityForSale(sale, [sale, activeReturn, cancelledReturn]), 1);
    });

    it('omits lines completely returned by prior active credit notes', () => {
        const sale = makeSale();
        const fullReturn = makeReturn({
            items: [{ ...makeReturn().items[0], quantity: 2, serialNumbers: 'SN-BAT-001, SN-BAT-002' }],
        });

        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: sale,
            isReturnMode: true,
            inventory: [makeBatchInventory()],
            productTypes: [PRODUCT_TYPE],
            existingTransactions: [sale, fullReturn],
        });

        assert.equal(restored.length, 0);
        assert.equal(getReturnableQuantityForSale(sale, [sale, fullReturn]), 0);
    });
});

describe('inventoryMutations returnDisposition scrap routing', () => {
    it('does not increment sellable stock for returnDisposition === scrap, while defaulting omitted to restock', () => {
        const inv = [makeBatchInventory({ stock: 3 })];
        const getName = () => 'Exide InvaMaster 150Ah';

        const scrapReturn = makeReturn({
            items: [{ ...makeReturn().items[0], returnDisposition: 'scrap' }],
        });
        const afterScrap = applySaleToInventory(scrapReturn, inv, getName);
        assert.equal(afterScrap.inventory[0].stock, 3);
        assert.equal(afterScrap.logs.length, 0);

        const legacyReturn = makeReturn({
            items: [{ ...makeReturn().items[0], returnDisposition: undefined }],
        });
        const afterLegacy = applySaleToInventory(legacyReturn, inv, getName);
        assert.equal(afterLegacy.inventory[0].stock, 4);
        assert.equal(afterLegacy.logs.length, 1);

        const cancelScrapAdj = computeStockAdjustments(scrapReturn, { status: 'Cancelled', items: [] });
        assert.equal(cancelScrapAdj.size, 0);
    });
});

describe('domainCommands partial return, scrap routing, and cancellation', () => {
    it('revokes warranty only for returned serial, routes scrap without restocking, and cleanly cancels', () => {
        const baseState: TransactionState = {
            inventory: [makeBatchInventory({ stock: 5 })],
            inventoryLogs: [],
            transactions: [],
            warrantyLogs: [],
            scrapInventory: [],
            productTypes: [PRODUCT_TYPE],
        };

        // 1. Record 2-unit sale
        const salePayload = makeSale();
        const { id: saleId, ...saleData } = salePayload;
        const saleRes = applyAddTransaction(baseState, saleData, saleId);
        assert.equal(saleRes.mutated.inventory![0].stock, 3);
        assert.equal(saleRes.mutated.warrantyLogs!.length, 2);

        const stateAfterSale: TransactionState = {
            ...baseState,
            ...saleRes.mutated,
        };

        // 2. Partial return of 1 defective serial routed to scrap
        const retPayload = makeReturn();
        const { id: retId, ...retData } = retPayload;
        const retRes = applyAddTransaction(stateAfterSale, retData, retId);

        // Sellable stock unchanged (no inventory mutation)
        assert.equal(retRes.mutated.inventory, undefined);
        // Warranty revoked ONLY for SN-BAT-001; SN-BAT-002 remains active
        assert.equal(retRes.mutated.warrantyLogs!.length, 1);
        assert.equal(retRes.mutated.warrantyLogs![0].serialNumber, 'SN-BAT-002');
        // ScrapItem inserted and tagged with sourceTransactionId
        assert.equal(retRes.mutated.scrapInventory!.length, 1);
        assert.equal(retRes.mutated.scrapInventory![0].sourceTransactionId, retId);
        assert.equal(retRes.mutated.scrapInventory![0].status, 'In Stock');
        assert.equal(retRes.mutated.scrapInventory![0].quantity, 1);

        const stateAfterReturn: TransactionState = {
            ...stateAfterSale,
            ...retRes.mutated,
        };

        // Verify delete/cancel stock check passes even if sellable stock is 0
        const zeroStockCheck = checkTransactionDeleteReversal(
            retRes.transaction,
            [makeBatchInventory({ stock: 0 })],
        );
        assert.equal(zeroStockCheck.ok, true);

        // 3. Cancel the scrap-routed credit note
        const cancelRes = applyCancelTransaction(stateAfterReturn, retId, 'Entered by mistake', 'admin');
        assert.equal(cancelRes.transaction.status, 'Cancelled');
        // Sellable inventory untouched
        assert.equal(cancelRes.mutated.inventory, undefined);
        // Unsold scrap entry removed
        assert.equal(cancelRes.mutated.scrapInventory!.length, 0);
        // Warranty cover restored for SN-BAT-001 (both serials active again)
        const restoredSerials = cancelRes.mutated.warrantyLogs!.map(w => w.serialNumber).sort();
        assert.deepEqual(restoredSerials, ['SN-BAT-001', 'SN-BAT-002']);
    });

    it('preserves already-Sold scrap entries when cancelling a scrap-routed credit note', () => {
        const sale = makeSale();
        const ret = makeReturn();
        const soldScrap: ScrapItem = {
            id: 'SCRAP-SOLD-1',
            date: ret.date,
            sourceTransactionId: ret.id,
            productName: 'Exide InvaMaster 150Ah (SN: SN-BAT-001)',
            category: 'Inverter',
            quantity: 1,
            purchasePrice: 9000,
            status: 'Sold',
            notes: 'Defective return',
        };
        const state: TransactionState = {
            inventory: [makeBatchInventory({ stock: 0 })],
            inventoryLogs: [],
            transactions: [ret, sale],
            warrantyLogs: [],
            scrapInventory: [soldScrap],
            productTypes: [PRODUCT_TYPE],
        };

        const cancelRes = applyCancelTransaction(state, ret.id, 'Credit note voided', 'admin');
        // Sold scrap stays untouched
        assert.equal(cancelRes.mutated.scrapInventory, undefined);
    });

    it('adjusts stock and scrap when updating a credit note from restock to scrap', () => {
        const sale = makeSale();
        const restockRet = makeReturn({
            items: [{ ...makeReturn().items[0], returnDisposition: 'restock' }],
        });
        const state: TransactionState = {
            inventory: [makeBatchInventory({ stock: 1 })],
            inventoryLogs: [],
            transactions: [restockRet, sale],
            warrantyLogs: [],
            scrapInventory: [],
            productTypes: [PRODUCT_TYPE],
        };

        const { id: _id, ...updatedData } = makeReturn({
            items: [{ ...makeReturn().items[0], returnDisposition: 'scrap' }],
        });
        const updRes = applyUpdateTransaction(state, restockRet.id, updatedData);
        assert.equal(updRes.mutated.inventory![0].stock, 0);
        assert.equal(updRes.mutated.scrapInventory!.length, 1);
        assert.equal(updRes.mutated.scrapInventory![0].sourceTransactionId, restockRet.id);
    });

    it('zero-cash party-ledger return reduces customer dues while preserving positive magnitudes', () => {
        const sale = makeSale({ payments: [], status: 'Due' });
        const ledgerReturn = makeReturn({ payments: [], status: 'Due' });
        const stats = computeCustomerFinancials([sale, ledgerReturn], [], {
            enabled: false,
            earnRate: 100,
        });
        assert.equal(stats.totalSpent, 12000);
        assert.equal(stats.totalDue, 12000);
    });
});

describe('assertReturnWithinSale per-serial validation', () => {
    it('rejects duplicate serial return with HTTP 409', () => {
        const sale = makeSale();
        const firstReturn = makeReturn();
        const duplicateReturn = makeReturn({ id: 'TRN-RET-2' });

        assert.throws(
            () => assertReturnWithinSale(duplicateReturn, [sale, firstReturn], [makeBatchInventory()]),
            (err: unknown) =>
                err instanceof CheckoutError &&
                err.status === 409 &&
                err.code === 'serial_already_returned',
        );
    });

    it('rejects serial not on original sale with HTTP 400', () => {
        const sale = makeSale();
        const badReturn = makeReturn({
            items: [{ ...makeReturn().items[0], serialNumbers: 'SN-UNKNOWN-999' }],
        });

        assert.throws(
            () => assertReturnWithinSale(badReturn, [sale], [makeBatchInventory()]),
            (err: unknown) =>
                err instanceof CheckoutError &&
                err.status === 400 &&
                err.code === 'invalid_return_serial',
        );
    });

    it('rejects serial/quantity mismatch for serial-tracked items with HTTP 400', () => {
        const sale = makeSale();
        const mismatchedReturn = makeReturn({
            items: [{ ...makeReturn().items[0], quantity: 1, serialNumbers: 'SN-BAT-001, SN-BAT-002' }],
        });

        assert.throws(
            () => assertReturnWithinSale(mismatchedReturn, [sale], [makeBatchInventory()]),
            (err: unknown) =>
                err instanceof CheckoutError &&
                err.status === 400 &&
                err.code === 'return_serial_quantity_mismatch',
        );
    });

    it('allows returning a serial whose prior credit note was cancelled', () => {
        const sale = makeSale();
        const cancelled = makeReturn({ status: 'Cancelled' });
        const reReturn = makeReturn({ id: 'TRN-RET-2' });

        assert.doesNotThrow(() =>
            assertReturnWithinSale(reReturn, [sale, cancelled], [makeBatchInventory()]),
        );
    });
});

describe('checkout service atomic return + scrap + duplicate rejection', () => {
    let tmpDir: string;
    let dbMod: typeof import('../server/db.ts');
    let checkoutMod: typeof import('../server/services/checkout.ts');

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-return-test-'));
        process.env.BSMS_DATA_DIR = tmpDir;
        process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
        dbMod = await import('../server/db.ts');
        checkoutMod = await import('../server/services/checkout.ts');
        dbMod.initDb();
        dbMod.clearAllData();

        const config: AppConfig = {
            firms: [{
                id: 'FIRM001',
                shopDetails: {
                    name: 'Test Power',
                    address: 'Bengaluru',
                    phone: '9876543210',
                    email: 'test@example.com',
                    gstin: '29ABCDE1234F1Z5',
                },
                financials: {
                    taxRegime: 'Regular',
                    gstRate: 28,
                    currencySymbol: '₹',
                },
            }],
            preferences: { defaultFirmId: 'FIRM001', saleCategories: ['Inverter'] },
        } as AppConfig;

        dbMod.setData('config', config);
        dbMod.setData('productTypes', [PRODUCT_TYPE]);
        dbMod.setData('inventory', [makeBatchInventory({ stock: 4 })]);
        dbMod.setData('transactions', []);
        dbMod.setData('warrantyLogs', []);
        dbMod.setData('scrapInventory', []);
        dbMod.setData('inventoryLogs', []);
    });

    after(() => {
        dbMod.closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('runs partial scrap return inside single transaction and blocks duplicate serial with 409', () => {
        const actor = { username: 'tester', role: 'admin' };
        const store = dbMod.getDefaultDb();
        const { id: _saleId, ...salePayload } = makeSale({ invoiceNumber: undefined });
        const saleOut = checkoutMod.executeCheckout(store, { transaction: salePayload }, actor);
        assert.equal(dbMod.getData<InventoryItem[]>('inventory')!.value[0].stock, 2);
        assert.equal(dbMod.getData<WarrantyLog[]>('warrantyLogs')!.value.length, 2);

        const { id: _retId, ...retPayload } = makeReturn({
            invoiceNumber: undefined,
            originalTransactionId: saleOut.transaction.id,
            originalInvoiceNumber: saleOut.transaction.invoiceNumber,
        });
        const retOut = checkoutMod.executeCheckout(store, { transaction: retPayload }, actor);
        assert.equal(retOut.transaction.type, 'Return');
        // Sellable stock stayed at 2
        assert.equal(dbMod.getData<InventoryItem[]>('inventory')!.value[0].stock, 2);
        // Scrap ledger received 1 item tagged with credit note ID
        const scrap = dbMod.getData<ScrapItem[]>('scrapInventory')!.value;
        assert.equal(scrap.length, 1);
        assert.equal(scrap[0].sourceTransactionId, retOut.transaction.id);
        // Only SN-BAT-002 remains in warrantyLogs
        const wLogs = dbMod.getData<WarrantyLog[]>('warrantyLogs')!.value;
        assert.equal(wLogs.length, 1);
        assert.equal(wLogs[0].serialNumber, 'SN-BAT-002');

        // Attempting to return SN-BAT-001 a second time fails with HTTP 409
        assert.throws(
            () => checkoutMod.executeCheckout(store, { transaction: retPayload }, actor),
            (err: unknown) =>
                err instanceof checkoutMod.CheckoutError &&
                err.status === 409 &&
                err.code === 'serial_already_returned',
        );
    });
});
