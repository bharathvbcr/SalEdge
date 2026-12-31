import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { HeldBill, InventoryItem, Transaction } from '../types.ts';
import {
    defaultValidUntilDate,
    getEffectiveQuotationStatus,
    getEffectiveTransactionStatus,
    isFinalizedSaleStatus,
    isNonSaleStatus,
    isNonSaleTransaction,
    isQuotationExpired,
} from '../utils/transactionStatus.ts';
import {
    applyTransactionInventoryDelta,
    applyUpdatedTransactionInventoryDelta,
    buildBuybackScrapItems,
    computeEditableMaxStock,
} from '../utils/quotationLifecycle.ts';
import {
    findHeldBillSerialConflicts,
    isHeldBillExpired,
    isValidHeldBill,
    mergeHeldBills,
    pruneExpiredHeldBills,
} from '../utils/saleDraft.ts';
import { computeGstr3b } from '../utils/gstReports.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { buildCustomerIndex } from '../utils/customerLookup.ts';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeProfitLoss, computeReceivablesAging, computeSalesByCategory } from '../utils/reports.ts';
import { computeMonthlySales } from '../utils/forecasting.ts';
import { buildAiBusinessSnapshot } from '../utils/aiBusinessSnapshot.ts';

function makeTxnItem(partial: Partial<Transaction['items'][number]> = {}): Transaction['items'][number] {
    return {
        id: 'INV-1',
        name: 'Exide 150Ah Battery',
        quantity: 1,
        price: 10000,
        purchasePrice: 7000,
        serialNumbers: 'EX-1001',
        discount: { type: 'fixed', value: 0 },
        ...partial,
    };
}

function makeTxn(partial: Partial<Transaction>): Transaction {
    return {
        id: 'T-1',
        firmId: 'F-1',
        type: 'Sale',
        date: '2026-05-15T10:00:00.000Z',
        customerName: 'Aarav Traders',
        customerPhone: '9876543210',
        items: [makeTxnItem()],
        subtotal: 10000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1525.42,
        total: 10000,
        payments: [{ method: 'Cash', amount: 10000 }],
        status: 'Paid',
        saleCategory: 'Retail',
        ...partial,
    };
}

function makeInv(partial: Partial<InventoryItem>): InventoryItem {
    return {
        id: 'INV-1',
        firmId: 'F-1',
        productTypeId: 'PT-1',
        supplierId: 'SUP-1',
        type: 'New',
        serialNumber: '',
        stock: 5,
        purchasePrice: 7000,
        mrp: 10000,
        purchaseDate: '2026-05-01T00:00:00.000Z',
        ...partial,
    };
}

function makeHeldBill(partial: Partial<HeldBill>): HeldBill {
    const savedAt = partial.savedAt || '2026-05-15T10:00:00.000Z';
    const expiresAt = partial.expiresAt || '2026-05-16T10:00:00.000Z';
    return {
        id: 'HB-1',
        label: 'Counter 1 - Ravi',
        savedAt,
        expiresAt,
        selectedFirmId: 'F-1',
        saleDate: '2026-05-15',
        customerName: 'Ravi Kumar',
        customerPhone: '9999999999',
        customerGst: '',
        billingAddress: '',
        vehicleNumber: '',
        vehicleModel: '',
        saleCategory: 'Retail',
        placeOfSupply: '29-Karnataka',
        cart: [
            {
                itemId: 'INV-1',
                name: 'Exide 150Ah Battery',
                quantity: 1,
                price: 10000,
                serialNumbers: ['EX-1001'],
                discount: { type: 'fixed', value: 0 },
            },
        ],
        payments: [],
        notes: '',
        wizardStep: 0,
        ...partial,
    };
}

describe('quotation status helpers', () => {
    const refNow = new Date(2026, 4, 15, 12, 0, 0); // 2026-05-15 local

    it('classifies Quotation, Converted, and Expired as non-sale statuses', () => {
        assert.equal(isNonSaleStatus('Quotation'), true);
        assert.equal(isNonSaleStatus('Converted'), true);
        assert.equal(isNonSaleStatus('Expired'), true);
        assert.equal(isNonSaleStatus('Paid'), false);
        assert.equal(isNonSaleStatus('Due'), false);
        assert.equal(isFinalizedSaleStatus('Paid'), true);
        assert.equal(isFinalizedSaleStatus('Due'), true);
        assert.equal(isFinalizedSaleStatus('Converted'), false);
        assert.equal(isNonSaleTransaction({ status: 'Converted' }), true);
    });

    it('detects quotation expiry by validUntil date and explicit Expired status', () => {
        assert.equal(isQuotationExpired({ status: 'Expired' }, refNow), true);
        assert.equal(isQuotationExpired({ status: 'Quotation', validUntil: '2026-05-14' }, refNow), true);
        assert.equal(isQuotationExpired({ status: 'Quotation', validUntil: '2026-05-15' }, refNow), false);
        assert.equal(isQuotationExpired({ status: 'Quotation', validUntil: '2026-05-20' }, refNow), false);
        assert.equal(isQuotationExpired({ status: 'Quotation' }, refNow), false);
        assert.equal(isQuotationExpired({ status: 'Converted', validUntil: '2026-05-01' }, refNow), false);
    });

    it('maps effective quotation statuses accurately', () => {
        assert.equal(getEffectiveQuotationStatus({ status: 'Quotation', validUntil: '2026-05-20' }, refNow), 'Open');
        assert.equal(getEffectiveQuotationStatus({ status: 'Quotation', validUntil: '2026-05-10' }, refNow), 'Expired');
        assert.equal(getEffectiveQuotationStatus({ status: 'Converted', validUntil: '2026-05-10' }, refNow), 'Converted');
        assert.equal(getEffectiveQuotationStatus({ status: 'Expired' }, refNow), 'Expired');
        assert.equal(getEffectiveQuotationStatus({ status: 'Paid' }, refNow), null);
        assert.equal(getEffectiveTransactionStatus({ status: 'Quotation', validUntil: '2026-05-10' }, refNow), 'Expired');
    });

    it('computes default validity dates N days ahead', () => {
        assert.equal(defaultValidUntilDate('2026-05-15', 7), '2026-05-22');
    });
});

describe('quotation lifecycle inventory & scrap helpers', () => {
    const productName = () => 'Exide 150Ah Battery';

    it('never modifies stock for Quotation, Converted, or Expired transactions', () => {
        const inventory = [makeInv({ stock: 5 })];
        for (const status of ['Quotation', 'Converted', 'Expired'] as const) {
            const { updatedInventory, pendingLogs } = applyTransactionInventoryDelta(
                inventory,
                makeTxn({ status }),
                productName,
            );
            assert.equal(updatedInventory[0].stock, 5);
            assert.equal(pendingLogs.length, 0);
        }
    });

    it('deducts stock with a negative log delta when converting a quotation to a sale', () => {
        const inventory = [makeInv({ stock: 5 })];
        const { updatedInventory, pendingLogs } = applyTransactionInventoryDelta(
            inventory,
            makeTxn({ id: 'INV-2026-001', status: 'Paid', items: [makeTxnItem({ quantity: 2 })] }),
            productName,
            'Sale from Quotation',
        );
        assert.equal(updatedInventory[0].stock, 3);
        assert.equal(pendingLogs.length, 1);
        assert.equal(pendingLogs[0].change, -2);
        assert.equal(pendingLogs[0].newQuantity, 3);
        assert.equal(pendingLogs[0].reason, 'Sale from Quotation');
    });

    it('logs accurate signed stock deltas in applyUpdatedTransactionInventoryDelta (fixes legacy sign inversion)', () => {
        const inventory = [makeInv({ stock: 5 })];

        // Case 1: Quotation -> Paid sale (2 units leave stock => change must be -2, NOT +2)
        const conv = applyUpdatedTransactionInventoryDelta(
            inventory,
            makeTxn({ id: 'Q-1', status: 'Quotation', items: [makeTxnItem({ quantity: 2 })] }),
            makeTxn({ id: 'Q-1', status: 'Paid', items: [makeTxnItem({ quantity: 2 })] }),
            productName,
        );
        assert.equal(conv.updatedInventory[0].stock, 3);
        assert.equal(conv.pendingLogs[0].change, -2);
        assert.equal(conv.pendingLogs[0].newQuantity, 3);

        // Case 2: Existing Paid sale quantity reduced from 2 to 1 (1 unit returns to stock => change must be +1)
        const reduced = applyUpdatedTransactionInventoryDelta(
            [makeInv({ stock: 3 })],
            makeTxn({ id: 'S-1', status: 'Paid', items: [makeTxnItem({ quantity: 2 })] }),
            makeTxn({ id: 'S-1', status: 'Paid', items: [makeTxnItem({ quantity: 1 })] }),
            productName,
        );
        assert.equal(reduced.updatedInventory[0].stock, 4);
        assert.equal(reduced.pendingLogs[0].change, +1);
        assert.equal(reduced.pendingLogs[0].newQuantity, 4);
    });

    it('creates scrap entries for buyback lines on conversion', () => {
        const scrap = buildBuybackScrapItems(makeTxn({
            id: 'INV-2026-009',
            items: [
                makeTxnItem({ price: 12000 }),
                makeTxnItem({
                    id: 'BUYBACK-1',
                    name: 'Old Battery Buyback',
                    quantity: 1,
                    price: -2500,
                    isBuyback: true,
                    buybackBrand: 'Amaron',
                    buybackCapacity: '150Ah',
                    buybackSerialNumber: 'OLD-99',
                }),
            ],
        }));
        assert.equal(scrap.length, 1);
        assert.equal(scrap[0].sourceTransactionId, 'INV-2026-009');
        assert.equal(scrap[0].purchasePrice, 2500);
        assert.equal(scrap[0].category, 'Battery');
        assert.equal(scrap[0].status, 'In Stock');
        assert.ok(scrap[0].productName.includes('Amaron'));
        assert.ok(scrap[0].productName.includes('OLD-99'));
    });

    it('computes maxStock without inflating quantity for quotation sources', () => {
        // Non-serialized item with stock 4, quotation had qty 3:
        // Quotation never deducted stock, so maxStock must be 4 (not 7).
        assert.equal(computeEditableMaxStock({ stock: 4, serialNumber: '' }, 3, true), 4);
        // Finalized sale already deducted qty 3, so editing allows up to 7.
        assert.equal(computeEditableMaxStock({ stock: 4, serialNumber: '' }, 3, false), 7);
        // Serial-tracked item on quotation with stock 1 -> capped at 1; stock 0 -> 0.
        assert.equal(computeEditableMaxStock({ stock: 1, serialNumber: 'SN-1' }, 1, true), 1);
        assert.equal(computeEditableMaxStock({ stock: 0, serialNumber: 'SN-1' }, 1, true), 0);
    });
});

describe('downstream reports exclude Quotation, Converted, and Expired records', () => {
    const todayIso = new Date().toISOString();
    const todayKey = todayIso.slice(0, 10);

    const finalizedSale = makeTxn({
        id: 'SALE-1',
        date: todayIso,
        status: 'Paid',
        total: 10000,
        subtotal: 10000,
        taxAmount: 1525.42,
        payments: [{ method: 'Cash', amount: 10000 }],
    });
    const openQuote = makeTxn({
        id: 'QT-OPEN',
        date: todayIso,
        status: 'Quotation',
        customerName: 'Open Quote Only',
        customerPhone: '9000000001',
        total: 50000,
        subtotal: 50000,
        taxAmount: 7627.12,
        payments: [{ method: 'Cash', amount: 50000 }],
    });
    const convertedQuote = makeTxn({
        id: 'QT-CONV',
        date: todayIso,
        status: 'Converted',
        convertedToTransactionId: 'SALE-1',
        customerName: 'Converted Quote Only',
        customerPhone: '9000000002',
        total: 60000,
        subtotal: 60000,
        taxAmount: 9152.54,
        payments: [{ method: 'Cash', amount: 60000 }],
    });
    const expiredQuote = makeTxn({
        id: 'QT-EXP',
        date: todayIso,
        status: 'Expired',
        validUntil: '2026-05-01',
        customerName: 'Expired Quote Only',
        customerPhone: '9000000003',
        total: 70000,
        subtotal: 70000,
        taxAmount: 10677.97,
        payments: [{ method: 'Cash', amount: 70000 }],
    });

    const allTxns = [finalizedSale, openQuote, convertedQuote, expiredQuote];

    it('excludes all non-sale quotation statuses from GSTR-3B', () => {
        const gstr = computeGstr3b(allTxns, []);
        assert.equal(gstr.outwardTaxable, Math.round((10000 - 1525.42) * 100) / 100);
        assert.equal(gstr.outwardTax, 1525.42);
    });

    it('excludes all non-sale quotation statuses from customer financials and customer index', () => {
        const stats = computeCustomerFinancials(allTxns, [], { enabled: true, earnRate: 100 });
        assert.equal(stats.totalSpent, 10000);
        assert.equal(stats.totalDue, 0);
        assert.equal(stats.loyaltyPoints, 100);

        const index = buildCustomerIndex(allTxns);
        assert.equal(index.length, 1);
        assert.equal(index[0].phone, '9876543210');
    });

    it('excludes all non-sale quotation statuses from period summary, day book, and drawer balances', () => {
        const summary = computePeriodSummary(allTxns, []);
        assert.equal(summary.transactionCount, 1);
        assert.equal(summary.revenue, Math.round((10000 - 1525.42) * 100) / 100);
        assert.equal(summary.cashIn, 10000);

        const dayBook = computeDayBook(allTxns, [], todayKey);
        assert.equal(dayBook.cashIn, 10000);
        assert.equal(dayBook.expectedCash, 10000);

        const balances = computeBalances(allTxns, [], [], []);
        assert.equal(balances.cashBalance, 10000);
    });

    it('excludes all non-sale quotation statuses from P&L, category breakdown, receivables aging, forecasting, and AI snapshot', () => {
        const pl = computeProfitLoss(allTxns, []);
        assert.equal(pl.revenue, Math.round((10000 - 1525.42) * 100) / 100);

        const byCategory = computeSalesByCategory(allTxns);
        assert.equal(byCategory.length, 1);
        assert.equal(byCategory[0].revenue, 10000);
        assert.equal(byCategory[0].count, 1);

        const aging = computeReceivablesAging([
            makeTxn({ id: 'QT-EXP-DUE', status: 'Expired', total: 25000, payments: [] }),
            makeTxn({ id: 'QT-CONV-DUE', status: 'Converted', total: 35000, payments: [] }),
            makeTxn({ id: 'SALE-DUE', status: 'Due', total: 4000, payments: [] }),
        ]);
        assert.equal(aging.aging.total.amount, 4000);
        assert.equal(aging.topDebtors.length, 1);

        const monthly = computeMonthlySales(allTxns);
        assert.equal(monthly.length, 1);
        assert.equal(monthly[0].revenue, 10000);
        assert.equal(monthly[0].count, 1);

        const snapshot = buildAiBusinessSnapshot('today', allTxns, [], [], [], [], []);
        assert.equal(snapshot.sales.revenueExTax, Math.round(10000 - 1525.42));
    });
});

describe('synced held bills & serial-conflict detection', () => {
    const now = new Date('2026-05-15T12:00:00.000Z');

    it('validates and prunes expired held bills', () => {
        const active = makeHeldBill({ id: 'HB-ACTIVE', expiresAt: '2026-05-16T12:00:00.000Z' });
        const expired = makeHeldBill({ id: 'HB-EXPIRED', expiresAt: '2026-05-15T11:59:59.000Z' });

        assert.equal(isValidHeldBill(active), true);
        assert.equal(isValidHeldBill({ id: '' }), false);
        assert.equal(isHeldBillExpired(active, now), false);
        assert.equal(isHeldBillExpired(expired, now), true);

        const pruned = pruneExpiredHeldBills([active, expired], now);
        assert.equal(pruned.length, 1);
        assert.equal(pruned[0].id, 'HB-ACTIVE');
    });

    it('merges server and offline local held bills keeping the newest revision and dropping expired', () => {
        const serverOlder = makeHeldBill({
            id: 'HB-1',
            customerName: 'Old Name',
            savedAt: '2026-05-15T10:00:00.000Z',
            expiresAt: '2026-05-16T10:00:00.000Z',
        });
        const localNewer = makeHeldBill({
            id: 'HB-1',
            customerName: 'Updated Offline Name',
            savedAt: '2026-05-15T11:00:00.000Z',
            expiresAt: '2026-05-16T10:00:00.000Z',
        });
        const localOnly = makeHeldBill({
            id: 'HB-LOCAL',
            customerName: 'Offline Counter',
            savedAt: '2026-05-15T11:30:00.000Z',
            expiresAt: '2026-05-16T11:30:00.000Z',
        });
        const expiredServer = makeHeldBill({
            id: 'HB-OLD',
            savedAt: '2026-05-13T10:00:00.000Z',
            expiresAt: '2026-05-14T10:00:00.000Z',
        });

        const merged = mergeHeldBills([serverOlder, expiredServer], [localNewer, localOnly], now);
        assert.equal(merged.length, 2);
        assert.equal(merged[0].id, 'HB-LOCAL');
        assert.equal(merged[1].id, 'HB-1');
        assert.equal(merged[1].customerName, 'Updated Offline Name');
    });

    it('detects soft serial conflicts across active held bills case-insensitively', () => {
        const activeBill = makeHeldBill({
            id: 'HB-OTHER',
            label: 'Counter 2',
            customerName: 'Meera Motors',
            expiresAt: '2026-05-16T12:00:00.000Z',
            cart: [
                {
                    itemId: 'INV-1',
                    name: 'Exide 150Ah',
                    quantity: 1,
                    price: 10000,
                    serialNumbers: ['EX-1001', 'EX-1002'],
                    discount: { type: 'fixed', value: 0 },
                },
                {
                    itemId: 'BUYBACK-1',
                    name: 'Old Battery',
                    quantity: 1,
                    price: -2000,
                    isBuyback: true,
                    serialNumbers: ['OLD-BB-1'],
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });
        const expiredBill = makeHeldBill({
            id: 'HB-EXPIRED',
            expiresAt: '2026-05-15T10:00:00.000Z',
            cart: [
                {
                    itemId: 'INV-2',
                    name: 'Amaron',
                    quantity: 1,
                    price: 9000,
                    serialNumbers: ['AM-9999'],
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        // Case-insensitive + whitespace match on active held bill
        const conflicts = findHeldBillSerialConflicts([' ex-1001 ', 'AM-9999', 'OLD-BB-1'], [activeBill, expiredBill], undefined, now);
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0].serial, 'ex-1001');
        assert.equal(conflicts[0].heldBillId, 'HB-OTHER');
        assert.equal(conflicts[0].heldBillLabel, 'Counter 2');

        // Excludes the bill currently being resumed
        const selfCheck = findHeldBillSerialConflicts(['EX-1001'], [activeBill], 'HB-OTHER', now);
        assert.equal(selfCheck.length, 0);
    });
});
