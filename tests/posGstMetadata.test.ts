import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveGstMetadata } from '../indianGST.ts';
import { computeSaleTotals } from '../utils/salePricing.ts';
import {
    restoreCartItemsFromTransaction,
    computeQuickSaleTaxAndMetadata,
} from '../utils/posGstMetadata.ts';
import { buildCustomerIndex } from '../utils/customerLookup.ts';
import { InventoryItem, ProductType, Transaction } from '../types.ts';

const SELLER_KA_GSTIN = '29ABCDE1234F1Z5';
const BUYER_MH_GSTIN = '27XYZAB5678G1Z9';
const BUYER_KA_GSTIN = '29LMNOP9012H1Z3';

const LITHIUM_PRODUCT: ProductType = {
    id: 'pt-lithium',
    brandName: 'Amaron',
    name: 'LiFePO4 48V',
    category: 'Inverter',
    hsnCode: '85076000', // 18%
    specifications: { capacity: '100Ah', voltage: '48V', technology: 'Lithium' },
    defaultGuaranteeMonths: 36,
    defaultWarrantyMonths: 60,
};

const LITHIUM_INV: InventoryItem = {
    id: 'inv-lithium-1',
    firmId: 'SHARED',
    productTypeId: 'pt-lithium',
    type: 'New',
    serialNumber: 'LI-001',
    purchasePrice: 7500,
    mrp: 10000,
    stock: 2,
    purchaseDate: '2026-01-01',
    supplierId: 'sup-1',
};

function makeSavedTransaction(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'tx-1',
        firmId: 'firm-1',
        type: 'Sale',
        date: '2026-05-01T10:00:00.000Z',
        customerName: 'Ramesh',
        customerPhone: '9876543210',
        items: [
            {
                id: 'inv-lithium-1',
                name: 'Amaron LiFePO4 48V',
                quantity: 1,
                price: 10000,
                purchasePrice: 7500,
                serialNumbers: 'LI-001',
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85076000',
                gstRate: 18,
            },
        ],
        subtotal: 10000,
        discount: { type: 'percentage', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1525.42,
        total: 10000,
        placeOfSupply: '27',
        isInterstate: true,
        totalCgst: 0,
        totalSgst: 0,
        totalIgst: 1525.42,
        priceIncludesTax: true,
        payments: [{ method: 'Cash', amount: 10000 }],
        status: 'Paid',
        ...overrides,
    };
}

describe('resolveGstMetadata', () => {
    it('follows precedence: explicit placeOfSupply > customerGst > sellerGstin', () => {
        // Explicit placeOfSupply wins over customerGst and sellerGstin
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '29',
                customerGst: BUYER_MH_GSTIN,
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '29', sellerStateCode: '29', isInterstate: false },
        );

        // Explicit interstate override wins over intrastate customerGst
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '27',
                customerGst: BUYER_KA_GSTIN,
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '27', sellerStateCode: '29', isInterstate: true },
        );

        // Blank placeOfSupply falls back to customerGst prefix
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '',
                customerGst: BUYER_MH_GSTIN,
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '27', sellerStateCode: '29', isInterstate: true },
        );

        // Blank placeOfSupply and customerGst falls back to sellerGstin state
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '',
                customerGst: '',
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '29', sellerStateCode: '29', isInterstate: false },
        );
    });

    it('supports B2C interstate sales when explicit placeOfSupply differs from seller state', () => {
        const meta = resolveGstMetadata({
            placeOfSupply: '27',
            customerGst: '',
            sellerGstin: SELLER_KA_GSTIN,
        });
        assert.deepEqual(meta, {
            placeOfSupply: '27',
            sellerStateCode: '29',
            isInterstate: true,
        });

        const totals = computeSaleTotals({
            cart: [{
                itemId: 'inv-lithium-1',
                name: 'Amaron LiFePO4 48V',
                quantity: 1,
                price: 10000,
                serialNumbers: ['LI-001'],
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85076000',
                gstRate: 18,
            }],
            overallDiscount: { type: 'percentage', value: 0 },
            additionalCharges: { description: '', amount: 0 },
            pointsToRedeem: 0,
            pointsRedemptionValue: 0,
            taxRegime: 'Regular',
            gstRate: 28,
            finalPriceOverride: null,
            finalPriceLocked: false,
            pricingMode: 'discount-drives',
            isReturnMode: false,
            clubBuybackWithDiscount: false,
            isInterstate: meta.isInterstate,
        });

        assert.equal(totals.taxAmount, 1525.42);
        assert.equal(totals.totalIgst, 1525.42);
        assert.equal(totals.totalCgst, 0);
        assert.equal(totals.totalSgst, 0);
    });

    it('ignores invalid state codes and falls back to valid sources', () => {
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '99',
                customerGst: BUYER_MH_GSTIN,
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '27', sellerStateCode: '29', isInterstate: true },
        );

        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: 'XX',
                customerGst: '99INVALID',
                sellerGstin: SELLER_KA_GSTIN,
            }),
            { placeOfSupply: '29', sellerStateCode: '29', isInterstate: false },
        );
    });

    it('returns isInterstate=false when seller GSTIN is missing', () => {
        assert.deepEqual(
            resolveGstMetadata({
                placeOfSupply: '27',
                customerGst: '',
                sellerGstin: '',
            }),
            { placeOfSupply: '27', sellerStateCode: undefined, isInterstate: false },
        );
    });
});

describe('restoreCartItemsFromTransaction', () => {
    it('preserves hsnCode and gstRate on edit hydration with zero tax drift under a 28%-default firm', () => {
        const tx = makeSavedTransaction();
        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: tx,
            isReturnMode: false,
            inventory: [LITHIUM_INV],
            productTypes: [LITHIUM_PRODUCT],
        });

        assert.equal(restored.length, 1);
        assert.equal(restored[0].hsnCode, '85076000');
        assert.equal(restored[0].gstRate, 18);

        const totals = computeSaleTotals({
            cart: restored,
            overallDiscount: { type: 'percentage', value: 0 },
            additionalCharges: { description: '', amount: 0 },
            pointsToRedeem: 0,
            pointsRedemptionValue: 0,
            taxRegime: 'Regular',
            gstRate: 28, // Firm default is 28%, item is 18% lithium
            finalPriceOverride: tx.total,
            finalPriceLocked: true,
            pricingMode: 'final-drives',
            isReturnMode: false,
            clubBuybackWithDiscount: false,
            isInterstate: true,
        });

        assert.equal(totals.taxAmount, 1525.42);
        assert.equal(totals.totalIgst, 1525.42);
        assert.equal(totals.totalCgst, 0);
        assert.equal(totals.totalSgst, 0);
    });

    it('preserves hsnCode and gstRate on return hydration and excludes buyback/custom lines', () => {
        const tx = makeSavedTransaction({
            items: [
                ...makeSavedTransaction().items,
                {
                    id: 'buyback-1',
                    name: 'Old Battery Buyback',
                    quantity: 1,
                    price: -500,
                    serialNumbers: '',
                    isBuyback: true,
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: tx,
            isReturnMode: true,
            inventory: [LITHIUM_INV],
            productTypes: [LITHIUM_PRODUCT],
        });

        assert.equal(restored.length, 1);
        assert.equal(restored[0].hsnCode, '85076000');
        assert.equal(restored[0].gstRate, 18);

        // SalesForm negates cart prices internally in return mode before saving positive magnitudes.
        const negatedCart = restored.map(item => ({ ...item, price: -Math.abs(item.price) }));
        const totals = computeSaleTotals({
            cart: negatedCart,
            overallDiscount: { type: 'percentage', value: 0 },
            additionalCharges: { description: '', amount: 0 },
            pointsToRedeem: 0,
            pointsRedemptionValue: 0,
            taxRegime: 'Regular',
            gstRate: 28,
            finalPriceOverride: null,
            finalPriceLocked: false,
            pricingMode: 'discount-drives',
            isReturnMode: true,
            clubBuybackWithDiscount: false,
            isInterstate: true,
        });

        assert.equal(Math.abs(totals.taxAmount), 1525.42);
        assert.equal(Math.abs(totals.totalIgst ?? 0), 1525.42);
    });

    it('backfills legacy line items missing hsnCode and gstRate via inventory -> productTypes', () => {
        const legacyTx = makeSavedTransaction({
            items: [
                {
                    id: 'inv-lithium-1',
                    name: 'Amaron LiFePO4 48V',
                    quantity: 1,
                    price: 10000,
                    serialNumbers: 'LI-001',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: legacyTx,
            isReturnMode: false,
            inventory: [LITHIUM_INV],
            productTypes: [LITHIUM_PRODUCT],
        });

        assert.equal(restored[0].hsnCode, '85076000');
        assert.equal(restored[0].gstRate, 18);
    });

    it('backfills legacy line items via productTypes name match when inventory record is absent', () => {
        const legacyTx = makeSavedTransaction({
            items: [
                {
                    id: 'deleted-inv-id',
                    name: 'Amaron LiFePO4 48V',
                    quantity: 1,
                    price: 10000,
                    serialNumbers: 'LI-001',
                    discount: { type: 'fixed', value: 0 },
                },
            ],
        });

        const restored = restoreCartItemsFromTransaction({
            sourceTransaction: legacyTx,
            isReturnMode: false,
            inventory: [],
            productTypes: [LITHIUM_PRODUCT],
        });

        assert.equal(restored[0].hsnCode, '85076000');
        assert.equal(restored[0].gstRate, 18);
    });
});

describe('computeQuickSaleTaxAndMetadata', () => {
    it('defaults to seller firm state with reconciled CGST+SGST for intrastate walk-in', () => {
        const res = computeQuickSaleTaxAndMetadata({
            items: [{ price: 10000, quantity: 1, hsnCode: '85076000', gstRate: 18 }],
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            sellerGstin: SELLER_KA_GSTIN,
        });

        assert.equal(res.placeOfSupply, '29');
        assert.equal(res.isInterstate, false);
        assert.equal(res.taxAmount, 1525.42);
        assert.equal(res.totalCgst, 762.71);
        assert.equal(res.totalSgst, 762.71);
        assert.equal(res.totalIgst, 0);
    });

    it('resolves interstate override to IGST with zero CGST/SGST', () => {
        const res = computeQuickSaleTaxAndMetadata({
            items: [{ price: 10000, quantity: 1, hsnCode: '85076000', gstRate: 18 }],
            taxRegime: 'Regular',
            fallbackGstRate: 28,
            placeOfSupply: '27',
            sellerGstin: SELLER_KA_GSTIN,
        });

        assert.equal(res.placeOfSupply, '27');
        assert.equal(res.isInterstate, true);
        assert.equal(res.taxAmount, 1525.42);
        assert.equal(res.totalCgst, 0);
        assert.equal(res.totalSgst, 0);
        assert.equal(res.totalIgst, 1525.42);
    });

    it('keeps Composition regime tax at zero while recording placeOfSupply and isInterstate', () => {
        const res = computeQuickSaleTaxAndMetadata({
            items: [{ price: 10000, quantity: 1, hsnCode: '85076000', gstRate: 18 }],
            taxRegime: 'Composition',
            fallbackGstRate: 28,
            placeOfSupply: '27',
            sellerGstin: SELLER_KA_GSTIN,
        });

        assert.equal(res.placeOfSupply, '27');
        assert.equal(res.isInterstate, true);
        assert.equal(res.taxAmount, 0);
        assert.equal(res.totalCgst, 0);
        assert.equal(res.totalSgst, 0);
        assert.equal(res.totalIgst, 0);
    });
});

describe('buildCustomerIndex placeOfSupply sync', () => {
    it('retains placeOfSupply from the latest customer transaction', () => {
        const index = buildCustomerIndex([
            makeSavedTransaction({
                id: 'tx-old',
                date: '2026-01-01T10:00:00.000Z',
                placeOfSupply: '29',
            }),
            makeSavedTransaction({
                id: 'tx-new',
                date: '2026-05-01T10:00:00.000Z',
                placeOfSupply: '27',
            }),
        ]);

        assert.equal(index.length, 1);
        assert.equal(index[0].placeOfSupply, '27');
    });
});
