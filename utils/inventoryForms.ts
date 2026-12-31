import { InventoryItem, ProductType } from '../types.ts';
import { clampSerialStock, isSerialTrackedItem } from './serialNumbers.ts';

const BATTERY_SPEC_CATEGORIES = new Set([
    '2-wheeler',
    '3-wheeler',
    '4-wheeler',
    'truck',
    'generator',
    'e-rickshaw',
]);

/**
 * Capacity and Voltage are required for battery-centric categories,
 * and optional for non-battery categories such as Inverter, Solar, or Other.
 */
export function isBatterySpecRequired(category: string): boolean {
    const normalized = category.trim().toLowerCase();
    if (!normalized) return false;
    return BATTERY_SPEC_CATEGORIES.has(normalized) || normalized.includes('battery');
}

export function matchesProductSearch(product: ProductType, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
        product.name.toLowerCase().includes(q) ||
        product.brandName.toLowerCase().includes(q) ||
        product.category.toLowerCase().includes(q) ||
        Boolean(product.barcode && product.barcode.toLowerCase().includes(q))
    );
}

export interface InventoryProductSummary extends ProductType {
    totalStock: number;
    inventoryItems: InventoryItem[];
    lowStockThreshold: number;
}

export function filterInventoryProducts(
    productTypes: ProductType[],
    inventory: InventoryItem[],
    searchQuery: string
): InventoryProductSummary[] {
    const trimmedQuery = searchQuery.trim();
    const lowerQuery = trimmedQuery.toLowerCase();

    const products = productTypes.map(pt => {
        let relevantInventory = inventory.filter(inv => inv.productTypeId === pt.id);

        if (lowerQuery && !matchesProductSearch(pt, lowerQuery)) {
            relevantInventory = relevantInventory.filter(
                i =>
                    (i.serialNumber && i.serialNumber.toLowerCase().includes(lowerQuery)) ||
                    (i.batchNumber && i.batchNumber.toLowerCase().includes(lowerQuery))
            );
        }

        const totalStock = relevantInventory.reduce((sum, item) => sum + item.stock, 0);
        const lowStockThreshold = pt.lowStockThreshold || 0;
        return { ...pt, totalStock, inventoryItems: relevantInventory, lowStockThreshold };
    });

    if (!lowerQuery) return products;

    return products.filter(p => matchesProductSearch(p, lowerQuery) || p.inventoryItems.length > 0);
}

function parseNonNegativeFiniteNumber(raw: string | number): number | null {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw >= 0 ? raw : null;
    }
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export type BatchPriceValidationResult =
    | { ok: true; purchasePrice: number; mrp: number }
    | { ok: false; error: string };

export function validateBatchPrices(
    purchasePriceRaw: string | number,
    mrpRaw: string | number
): BatchPriceValidationResult {
    const purchasePrice = parseNonNegativeFiniteNumber(purchasePriceRaw);
    if (purchasePrice === null) {
        return { ok: false, error: 'Enter a valid non-negative dealer price.' };
    }
    const mrp = parseNonNegativeFiniteNumber(mrpRaw);
    if (mrp === null) {
        return { ok: false, error: 'Enter a valid non-negative MRP.' };
    }
    return { ok: true, purchasePrice, mrp };
}

export function filterVisibleBatches(
    batches: InventoryItem[],
    showSold: boolean
): InventoryItem[] {
    return showSold ? batches : batches.filter(batch => batch.stock > 0);
}

export interface StockTakeRow {
    item: InventoryItem;
    name: string;
    counted: number;
    variance: number;
}

export interface StockTakeAdjustment {
    inventoryItemId: string;
    countedQty: number;
    /** Stock on hand when this row was counted; the count is refused if it has changed since. */
    stockAtCount?: number;
}

export function buildStockTakeRows(
    stockInventory: InventoryItem[],
    productTypes: ProductType[],
    counts: Record<string, string>
): StockTakeRow[] {
    return stockInventory
        .map(item => {
            const pt = productTypes.find(p => p.id === item.productTypeId);
            const name = pt ? `${pt.brandName} ${pt.name}` : 'Unknown';
            const rawCount = counts[item.id];
            const parsed =
                rawCount === undefined || rawCount.trim() === ''
                    ? item.stock
                    : parseInt(rawCount, 10);
            const baseCounted = Number.isFinite(parsed) ? parsed : item.stock;
            const counted = isSerialTrackedItem(item)
                ? clampSerialStock(baseCounted)
                : Math.max(0, baseCounted);
            const variance = counted - item.stock;
            return { item, name, counted, variance };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
}

export function filterStockTakeRows(allRows: StockTakeRow[], search: string): StockTakeRow[] {
    const q = search.trim().toLowerCase();
    if (!q) return allRows;
    return allRows.filter(
        row =>
            row.name.toLowerCase().includes(q) ||
            Boolean(row.item.serialNumber && row.item.serialNumber.toLowerCase().includes(q)) ||
            Boolean(row.item.batchNumber && row.item.batchNumber.toLowerCase().includes(q))
    );
}

export function buildStockTakeAdjustments(allRows: StockTakeRow[]): StockTakeAdjustment[] {
    return allRows
        .filter(row => row.variance !== 0)
        .map(row => ({ inventoryItemId: row.item.id, countedQty: row.counted }));
}
