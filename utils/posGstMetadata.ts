import { CartItem, SaleTotals } from '../components/sales/types.ts';
import { InventoryItem, ProductType, Transaction } from '../types.ts';
import { getGstRateForHsn, resolveGstMetadata } from '../indianGST.ts';
import { computeSaleTotals } from './salePricing.ts';
import { isSerialTrackedItem, normalizeSerial, parseTransactionSerials, serialsForQuantity } from './serialNumbers.ts';
import { computeEditableMaxStock } from './quotationLifecycle.ts';
import { isFinalizedSaleStatus, isQuotationTransaction } from './transactionStatus.ts';

export interface RestoreCartItemsParams {
    sourceTransaction: Transaction;
    isReturnMode: boolean;
    isQuotationSource?: boolean;
    inventory: InventoryItem[];
    productTypes: ProductType[];
    existingTransactions?: Transaction[];
}

function getActiveReturnTracking(sourceTransactionId: string, existingTransactions: Transaction[]) {
    const activeReturns = existingTransactions.filter(
        t => t.type === 'Return' && t.originalTransactionId === sourceTransactionId && isFinalizedSaleStatus(t.status),
    );
    const returnedQtyById = new Map<string, number>();
    const returnedSerialsLower = new Set<string>();
    for (const ret of activeReturns) {
        for (const item of ret.items) {
            if (item.isCustom || item.isBuyback) continue;
            returnedQtyById.set(item.id, (returnedQtyById.get(item.id) ?? 0) + item.quantity);
            for (const sn of parseTransactionSerials(item.serialNumbers)) {
                returnedSerialsLower.add(normalizeSerial(sn).toLowerCase());
            }
        }
    }
    return { returnedQtyById, returnedSerialsLower };
}

/**
 * Computes total remaining returnable unit quantity for a finalized sale
 * after subtracting active (non-cancelled) credit notes.
 */
export function getReturnableQuantityForSale(
    sale: Transaction,
    existingTransactions: Transaction[],
): number {
    if (sale.type !== 'Sale' || !isFinalizedSaleStatus(sale.status)) return 0;
    const { returnedQtyById, returnedSerialsLower } = getActiveReturnTracking(sale.id, existingTransactions);
    const remainingToConsume = new Map(returnedQtyById);
    let totalRemaining = 0;

    for (const item of sale.items) {
        if (item.isCustom || item.isBuyback) continue;
        const serials = parseTransactionSerials(item.serialNumbers);
        if (serials.length > 0) {
            const unreturnedSerials = serials.filter(sn => !returnedSerialsLower.has(normalizeSerial(sn).toLowerCase()));
            totalRemaining += unreturnedSerials.length;
        } else {
            const alreadyReturned = remainingToConsume.get(item.id) ?? 0;
            const consumed = Math.min(item.quantity, alreadyReturned);
            remainingToConsume.set(item.id, alreadyReturned - consumed);
            totalRemaining += Math.max(0, item.quantity - consumed);
        }
    }
    return totalRemaining;
}

function findProductTypeForTransactionItem(
    item: Transaction['items'][number],
    invItem: InventoryItem | undefined,
    productTypes: ProductType[],
): ProductType | undefined {
    if (invItem) {
        const byId = productTypes.find(pt => pt.id === invItem.productTypeId);
        if (byId) return byId;
    }
    return productTypes.find(pt => `${pt.brandName} ${pt.name}` === item.name);
}

/**
 * Hydrate CartItem[] from a saved transaction for edit or return mode.
 * Preserves stored line `hsnCode` and `gstRate`, and backfills legacy lines
 * from `productTypes` + `getGstRateForHsn` when either field is missing.
 */
export function restoreCartItemsFromTransaction({
    sourceTransaction,
    isReturnMode,
    isQuotationSource,
    inventory,
    productTypes,
    existingTransactions = [],
}: RestoreCartItemsParams): CartItem[] {
    const quotationSource = isQuotationSource ?? isQuotationTransaction(sourceTransaction);
    const { returnedQtyById, returnedSerialsLower } = isReturnMode
        ? getActiveReturnTracking(sourceTransaction.id, existingTransactions)
        : { returnedQtyById: new Map<string, number>(), returnedSerialsLower: new Set<string>() };
    const remainingToConsume = new Map(returnedQtyById);

    return sourceTransaction.items.flatMap(item => {
        if (isReturnMode && (item.isBuyback || item.isCustom)) return [];
        const invItem = inventory.find(i => i.id === item.id);
        const productType = (!item.isBuyback && !item.isCustom)
            ? findProductTypeForTransactionItem(item, invItem, productTypes)
            : undefined;
        const hsnCode = item.hsnCode || productType?.hsnCode || undefined;
        const gstRate = item.gstRate ?? getGstRateForHsn(hsnCode);
        const serials = parseTransactionSerials(item.serialNumbers);
        const serialUnit = invItem ? isSerialTrackedItem(invItem) : serials.length === 1;

        if (isReturnMode) {
            if (serials.length > 0) {
                const availableSerials = serials.filter(
                    sn => !returnedSerialsLower.has(normalizeSerial(sn).toLowerCase()),
                );
                const alreadyReturned = remainingToConsume.get(item.id) ?? 0;
                const consumed = Math.min(item.quantity, alreadyReturned);
                remainingToConsume.set(item.id, alreadyReturned - consumed);
                const maxByQty = Math.max(0, item.quantity - consumed);
                const cappedAvailable = availableSerials.slice(0, maxByQty);
                if (cappedAvailable.length === 0) return [];
                return [{
                    itemId: item.id,
                    name: item.name,
                    quantity: cappedAvailable.length,
                    price: item.price,
                    purchasePrice: item.purchasePrice,
                    serialNumbers: [...cappedAvailable],
                    availableReturnSerials: [...cappedAvailable],
                    returnDisposition: 'restock' as const,
                    isBuyback: item.isBuyback,
                    buybackBrand: item.buybackBrand,
                    buybackCapacity: item.buybackCapacity,
                    buybackSerialNumber: item.buybackSerialNumber,
                    isCustom: item.isCustom,
                    guaranteePeriodMonths: item.guaranteePeriodMonths,
                    warrantyPeriodMonths: item.warrantyPeriodMonths,
                    maxStock: cappedAvailable.length,
                    isSerialUnit: serialUnit,
                    discount: item.discount || { type: 'fixed', value: 0 },
                    specifications: item.specifications || {},
                    notes: item.notes || '',
                    hsnCode,
                    gstRate,
                }];
            }

            const alreadyReturned = remainingToConsume.get(item.id) ?? 0;
            const consumed = Math.min(item.quantity, alreadyReturned);
            remainingToConsume.set(item.id, alreadyReturned - consumed);
            const remainingQty = Math.max(0, item.quantity - consumed);
            if (remainingQty <= 0) return [];

            return [{
                itemId: item.id,
                name: item.name,
                quantity: remainingQty,
                price: item.price,
                purchasePrice: item.purchasePrice,
                serialNumbers: serialsForQuantity(remainingQty),
                returnDisposition: 'restock' as const,
                isBuyback: item.isBuyback,
                buybackBrand: item.buybackBrand,
                buybackCapacity: item.buybackCapacity,
                buybackSerialNumber: item.buybackSerialNumber,
                isCustom: item.isCustom,
                guaranteePeriodMonths: item.guaranteePeriodMonths,
                warrantyPeriodMonths: item.warrantyPeriodMonths,
                maxStock: remainingQty,
                isSerialUnit: serialUnit,
                discount: item.discount || { type: 'fixed', value: 0 },
                specifications: item.specifications || {},
                notes: item.notes || '',
                hsnCode,
                gstRate,
            }];
        }

        const maxStock = computeEditableMaxStock(invItem, item.quantity, quotationSource);
        return [{
            itemId: item.id,
            name: item.name,
            quantity: item.quantity,
            price: item.price,
            purchasePrice: item.purchasePrice,
            serialNumbers: serials.length > 0 ? serials : serialsForQuantity(item.quantity),
            isBuyback: item.isBuyback,
            buybackBrand: item.buybackBrand,
            buybackCapacity: item.buybackCapacity,
            buybackSerialNumber: item.buybackSerialNumber,
            isCustom: item.isCustom,
            guaranteePeriodMonths: item.guaranteePeriodMonths,
            warrantyPeriodMonths: item.warrantyPeriodMonths,
            maxStock,
            isSerialUnit: serialUnit && item.quantity === 1,
            discount: item.discount || { type: 'fixed', value: 0 },
            specifications: item.specifications || {},
            notes: item.notes || '',
            hsnCode,
            gstRate,
        }];
    });
}

export interface QuickSaleTaxInput {
    items: Array<Partial<CartItem> & Pick<CartItem, 'price' | 'quantity'>>;
    taxRegime: 'Regular' | 'Composition';
    fallbackGstRate: number;
    placeOfSupply?: string | null;
    customerGst?: string | null;
    sellerGstin?: string | null;
}

export interface QuickSaleTaxResult {
    /** Full POS totals (same engine as desktop), incl. line breakdowns and tax buckets. */
    totals: SaleTotals;
    taxAmount: number;
    placeOfSupply?: string;
    isInterstate: boolean;
    totalCgst: number;
    totalSgst: number;
    totalIgst: number;
}

/**
 * Shared tax & GST metadata calculation for Mobile Companion quick sales.
 */
export function computeQuickSaleTaxAndMetadata({
    items,
    taxRegime,
    fallbackGstRate,
    placeOfSupply,
    customerGst,
    sellerGstin,
}: QuickSaleTaxInput): QuickSaleTaxResult {
    const gstMetadata = resolveGstMetadata({ placeOfSupply, customerGst, sellerGstin });
    const cart: CartItem[] = items.map((item, idx) => ({
        itemId: `quick-${idx}`,
        name: '',
        serialNumbers: [],
        discount: { type: 'fixed', value: 0 },
        ...item,
    }));
    const totals = computeSaleTotals({
        cart,
        overallDiscount: { type: 'fixed', value: 0 },
        additionalCharges: { description: '', amount: 0 },
        pointsToRedeem: 0,
        pointsRedemptionValue: 0,
        taxRegime,
        gstRate: fallbackGstRate,
        finalPriceOverride: null,
        finalPriceLocked: false,
        pricingMode: 'discount-drives',
        isReturnMode: false,
        clubBuybackWithDiscount: false,
        isInterstate: gstMetadata.isInterstate,
    });

    return {
        totals,
        taxAmount: totals.taxAmount,
        placeOfSupply: gstMetadata.placeOfSupply,
        isInterstate: gstMetadata.isInterstate,
        totalCgst: totals.totalCgst ?? 0,
        totalSgst: totals.totalSgst ?? 0,
        totalIgst: totals.totalIgst ?? 0,
    };
}
