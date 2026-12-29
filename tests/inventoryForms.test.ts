import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    isBatterySpecRequired,
    matchesProductSearch,
    filterInventoryProducts,
    validateBatchPrices,
    filterVisibleBatches,
    buildStockTakeRows,
    filterStockTakeRows,
    buildStockTakeAdjustments,
} from '../utils/inventoryForms.ts';
import { InventoryItem, ProductType } from '../types.ts';

function makeProduct(partial: Partial<ProductType>): ProductType {
    return {
        id: 'PROD1',
        brandName: 'Amaron',
        name: '150Ah Tubular',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V' },
        ...partial,
    };
}

function makeItem(partial: Partial<InventoryItem>): InventoryItem {
    return {
        id: 'INV1',
        firmId: 'SHARED',
        productTypeId: 'PROD1',
        type: 'New',
        serialNumber: 'SER-001',
        purchaseDate: '2026-01-01',
        purchasePrice: 10000,
        mrp: 12000,
        stock: 1,
        ...partial,
    };
}

describe('isBatterySpecRequired', () => {
    it('does not require capacity/voltage for non-battery categories', () => {
        assert.equal(isBatterySpecRequired('Inverter'), false);
        assert.equal(isBatterySpecRequired('Solar'), false);
        assert.equal(isBatterySpecRequired('Other'), false);
        assert.equal(isBatterySpecRequired('Accessories'), false);
        assert.equal(isBatterySpecRequired(''), false);
    });

    it('requires capacity/voltage for battery categories', () => {
        assert.equal(isBatterySpecRequired('2-Wheeler'), true);
        assert.equal(isBatterySpecRequired('3-Wheeler'), true);
        assert.equal(isBatterySpecRequired('4-Wheeler'), true);
        assert.equal(isBatterySpecRequired('Truck'), true);
        assert.equal(isBatterySpecRequired('Generator'), true);
        assert.equal(isBatterySpecRequired('E-Rickshaw'), true);
        assert.equal(isBatterySpecRequired('Car Battery'), true);
    });
});

describe('product barcode search filtering', () => {
    const products: ProductType[] = [
        makeProduct({ id: 'P1', brandName: 'Luminous', name: 'Eco Volt 1050', category: 'Inverter', barcode: '8901234567890' }),
        makeProduct({ id: 'P2', brandName: 'Exide', name: 'Xplore 5Ah', category: '2-Wheeler', barcode: 'EXD-SKU-2W' }),
        makeProduct({ id: 'P3', brandName: 'Amaron', name: 'Pro 150Ah', category: '4-Wheeler' }),
    ];

    const inventory: InventoryItem[] = [
        makeItem({ id: 'I1', productTypeId: 'P1', serialNumber: 'LUM-SER-1', batchNumber: 'B-10', stock: 1 }),
        makeItem({ id: 'I2', productTypeId: 'P1', serialNumber: 'LUM-SER-2', batchNumber: 'B-11', stock: 1 }),
        makeItem({ id: 'I3', productTypeId: 'P2', serialNumber: 'EXD-SER-9', stock: 1 }),
        makeItem({ id: 'I4', productTypeId: 'P3', serialNumber: 'AMR-SER-7', batchNumber: 'B-99', stock: 1 }),
    ];

    it('matches exact and partial product barcodes case-insensitively', () => {
        assert.equal(matchesProductSearch(products[0], '8901234567890'), true);
        assert.equal(matchesProductSearch(products[0], '1234567'), true);
        assert.equal(matchesProductSearch(products[1], 'exd-sku-2w'), true);
        assert.equal(matchesProductSearch(products[2], '8901234567890'), false);
    });

    it('returns matching product with all its inventory batches when barcode matches', () => {
        const result = filterInventoryProducts(products, inventory, '8901234567890');
        assert.equal(result.length, 1);
        assert.equal(result[0].id, 'P1');
        assert.equal(result[0].inventoryItems.length, 2);
        assert.equal(result[0].totalStock, 2);
    });

    it('still falls back to matching serial and batch numbers when product fields do not match', () => {
        const serialResult = filterInventoryProducts(products, inventory, 'AMR-SER-7');
        assert.equal(serialResult.length, 1);
        assert.equal(serialResult[0].id, 'P3');
        assert.equal(serialResult[0].inventoryItems.length, 1);

        const batchResult = filterInventoryProducts(products, inventory, 'b-11');
        assert.equal(batchResult.length, 1);
        assert.equal(batchResult[0].id, 'P1');
        assert.equal(batchResult[0].inventoryItems.length, 1);
        assert.equal(batchResult[0].inventoryItems[0].id, 'I2');
    });
});

describe('validateBatchPrices', () => {
    it('rejects empty, whitespace, NaN, Infinity, non-numeric, and negative prices', () => {
        assert.equal(validateBatchPrices('', '1000').ok, false);
        assert.equal(validateBatchPrices('   ', '1000').ok, false);
        assert.equal(validateBatchPrices('1000', '').ok, false);
        assert.equal(validateBatchPrices(NaN, 1000).ok, false);
        assert.equal(validateBatchPrices(1000, NaN).ok, false);
        assert.equal(validateBatchPrices('Infinity', '1000').ok, false);
        assert.equal(validateBatchPrices('1000', '-1').ok, false);
        assert.equal(validateBatchPrices('-50', '1000').ok, false);
        assert.equal(validateBatchPrices('12abc', '1000').ok, false);
    });

    it('accepts zero and positive finite numbers', () => {
        const zeroResult = validateBatchPrices('0', '0');
        assert.deepEqual(zeroResult, { ok: true, purchasePrice: 0, mrp: 0 });

        const decimalResult = validateBatchPrices(' 11500.50 ', '14500.75');
        assert.deepEqual(decimalResult, { ok: true, purchasePrice: 11500.5, mrp: 14500.75 });
    });
});

describe('filterVisibleBatches', () => {
    const batches: InventoryItem[] = [
        makeItem({ id: 'IN1', serialNumber: 'S1', stock: 1 }),
        makeItem({ id: 'SOLD1', serialNumber: 'S2', stock: 0 }),
        makeItem({ id: 'IN2', serialNumber: 'S3', stock: 2 }),
    ];

    it('hides zero-stock rows by default', () => {
        const visible = filterVisibleBatches(batches, false);
        assert.deepEqual(visible.map(b => b.id), ['IN1', 'IN2']);
    });

    it('includes zero-stock rows when showSold is enabled', () => {
        const visible = filterVisibleBatches(batches, true);
        assert.deepEqual(visible.map(b => b.id), ['IN1', 'SOLD1', 'IN2']);
    });
});

describe('stock-take unfiltered variance preservation', () => {
    const products: ProductType[] = [
        makeProduct({ id: 'P1', brandName: 'Amaron', name: '150Ah' }),
        makeProduct({ id: 'P2', brandName: 'Exide', name: '100Ah' }),
    ];

    const inventory: InventoryItem[] = [
        makeItem({ id: 'I1', productTypeId: 'P1', serialNumber: 'AMR-01', stock: 1 }),
        makeItem({ id: 'I2', productTypeId: 'P2', serialNumber: 'EXD-01', stock: 1 }),
        makeItem({ id: 'I3', productTypeId: 'P2', serialNumber: '', batchNumber: 'BULK-1', stock: 5 }),
    ];

    it('preserves variances for rows hidden by an active search filter', () => {
        const counts = {
            I1: '0', // hidden when filtering by "Exide"
            I2: '1', // unchanged
            I3: '4', // visible variance
        };

        const allRows = buildStockTakeRows(inventory, products, counts);
        const filteredRows = filterStockTakeRows(allRows, 'Exide');
        const adjustments = buildStockTakeAdjustments(allRows);

        assert.equal(filteredRows.length, 2);
        assert.equal(filteredRows.filter(r => r.variance !== 0).length, 1);
        assert.equal(allRows.filter(r => r.variance !== 0).length, 2);
        assert.deepEqual(adjustments, [
            { inventoryItemId: 'I1', countedQty: 0 },
            { inventoryItemId: 'I3', countedQty: 4 },
        ]);
    });

    it('clamps serial-tracked items to 0 or 1 and treats empty inputs as unchanged stock', () => {
        const counts = {
            I1: '5',  // serial-tracked: clamped to 1 (unchanged from stock 1)
            I2: '-2', // serial-tracked: clamped to 0 (variance -1)
            I3: '',   // empty input: treated as unchanged stock 5
        };

        const allRows = buildStockTakeRows(inventory, products, counts);
        const byId = Object.fromEntries(allRows.map(r => [r.item.id, r]));

        assert.equal(byId.I1.counted, 1);
        assert.equal(byId.I1.variance, 0);
        assert.equal(byId.I2.counted, 0);
        assert.equal(byId.I2.variance, -1);
        assert.equal(byId.I3.counted, 5);
        assert.equal(byId.I3.variance, 0);
        assert.deepEqual(buildStockTakeAdjustments(allRows), [
            { inventoryItemId: 'I2', countedQty: 0 },
        ]);
    });
});
