import {
    AiSettings,
    ProductType,
    PurchaseExtractionResult,
    PurchaseItem,
    Supplier,
} from '../types.ts';
import { getGstRateForHsn, roundPaise } from '../indianGST.ts';
import { aiExtractPurchaseInvoice } from './api.ts';
import { findProduct, findSupplier } from './purchaseMatching.ts';

export function stripDataUrlPrefix(image: string): string {
    const comma = image.indexOf(',');
    return comma >= 0 ? image.slice(comma + 1) : image;
}

export interface PurchaseOcrCatalog {
    suppliers: Supplier[];
    productTypes: ProductType[];
}

export interface UnmatchedOcrItem {
    index: number;
    description: string;
    row: PurchaseExtractionResult['items'][0];
}

export interface PurchaseOcrPrefill {
    extraction: PurchaseExtractionResult;
    supplierId?: string;
    supplierInvoiceNumber?: string;
    date?: string;
    items: PurchaseItem[];
    warnings: string[];
    itemWarnings: Record<number, string>;
    confidence: PurchaseExtractionResult['confidence'];
    unmatchedSupplier?: { name: string; gstin?: string };
    unmatchedItems: UnmatchedOcrItem[];
}

function buildPurchaseItemFromExtraction(
    productTypeId: string,
    row: PurchaseExtractionResult['items'][0],
    product?: ProductType,
): PurchaseItem {
    const quantity = row.quantity;
    const unitPrice = roundPaise(row.unitPrice);
    const derivedHsnRate = getGstRateForHsn(row.hsnCode) ?? getGstRateForHsn(product?.hsnCode);
    const taxRate = Number.isFinite(row.taxRate)
        ? (row.taxRate as number)
        : (derivedHsnRate ?? 18);
    const mrp = Number.isFinite(row.mrp) ? roundPaise(row.mrp as number) : Math.round(unitPrice * 1.3);
    const totalExclTax = roundPaise(unitPrice * quantity);
    const taxAmount = roundPaise(totalExclTax * (taxRate / 100));

    return {
        productTypeId,
        type: 'New',
        quantity,
        unitPrice,
        mrp,
        taxRate,
        taxAmount,
        total: roundPaise(totalExclTax + taxAmount),
        batchNumber: row.batchNumber,
        serialNumbers: [],
    };
}

export function mapExtractionToPrefill(
    extraction: PurchaseExtractionResult,
    catalog: PurchaseOcrCatalog,
): PurchaseOcrPrefill {
    const warnings = [...extraction.warnings];
    const itemWarnings: Record<number, string> = {};
    const items: PurchaseItem[] = [];
    const unmatchedItems: UnmatchedOcrItem[] = [];

    let supplierId: string | undefined;
    let unmatchedSupplier: PurchaseOcrPrefill['unmatchedSupplier'];

    if (extraction.matchedSupplierId || extraction.supplierName || extraction.supplierGstin) {
        const supplier =
            (extraction.matchedSupplierId
                ? catalog.suppliers.find(s => s.id === extraction.matchedSupplierId)
                : undefined) ??
            findSupplier(catalog.suppliers, extraction.supplierName ?? '', extraction.supplierGstin);

        if (supplier) {
            supplierId = supplier.id;
            if (
                extraction.supplierName &&
                supplier.name.toLowerCase() !== extraction.supplierName.trim().toLowerCase()
            ) {
                warnings.push(`Matched supplier "${supplier.name}" for "${extraction.supplierName}".`);
            }
        } else if (extraction.supplierName || extraction.supplierGstin) {
            unmatchedSupplier = {
                name: (extraction.supplierName ?? extraction.supplierGstin ?? '').trim(),
                gstin: extraction.supplierGstin,
            };
            warnings.push(
                `Supplier not found: "${unmatchedSupplier.name}". Create it or select manually.`,
            );
        }
    }

    extraction.items.forEach((row, idx) => {
        const product =
            (row.matchedProductTypeId
                ? catalog.productTypes.find(p => p.id === row.matchedProductTypeId)
                : undefined) ??
            findProduct(catalog.productTypes, row.description, row.hsnCode);
        if (!product) {
            unmatchedItems.push({ index: idx, description: row.description, row });
            warnings.push(`Product not matched: "${row.description}". Create product or add line manually.`);
            return;
        }
        items.push(buildPurchaseItemFromExtraction(product.id, row, product));
        const itemIdx = items.length - 1;
        if (!`${product.brandName} ${product.name}`.toLowerCase().includes(row.description.toLowerCase().slice(0, 8))) {
            itemWarnings[itemIdx] = `Matched "${product.brandName} ${product.name}"`;
        }
    });

    // Reconcile matched line totals against printed totalAmount if all lines matched
    // and the server did not already emit a mismatch warning.
    if (
        unmatchedItems.length === 0 &&
        items.length > 0 &&
        extraction.totalAmount !== undefined &&
        extraction.totalAmount > 0 &&
        !warnings.some(w => w.toLowerCase().includes('total mismatch'))
    ) {
        const computedTotal = roundPaise(items.reduce((sum, item) => sum + item.total, 0));
        const diff = roundPaise(computedTotal - extraction.totalAmount);
        if (Math.abs(diff) > 1) {
            warnings.push(
                `Invoice total mismatch: computed ₹${computedTotal.toFixed(2)} vs printed ₹${extraction.totalAmount.toFixed(2)} (difference ₹${Math.abs(diff).toFixed(2)}).`,
            );
        }
    }

    if (extraction.confidence === 'low') {
        warnings.push('Low OCR confidence — review all fields before saving.');
    } else if (extraction.confidence === 'medium') {
        warnings.push('Medium OCR confidence — verify amounts and product matches.');
    }

    return {
        extraction,
        supplierId,
        supplierInvoiceNumber: extraction.supplierInvoiceNumber,
        date: extraction.date,
        items,
        warnings,
        itemWarnings,
        confidence: extraction.confidence,
        unmatchedSupplier,
        unmatchedItems,
    };
}

export async function extractPurchaseFromImage(
    image: string,
    aiSettings: AiSettings,
    catalog: PurchaseOcrCatalog,
): Promise<PurchaseOcrPrefill> {
    // Server grounds against the full authoritative SQLite catalog without
    // prompt truncation; no client-side catalog slicing is sent.
    const extraction = await aiExtractPurchaseInvoice({
        image: stripDataUrlPrefix(image),
        aiSettings,
    });
    return mapExtractionToPrefill(extraction, catalog);
}

export function rematchExtractionPrefill(
    extraction: PurchaseExtractionResult,
    catalog: PurchaseOcrCatalog,
): PurchaseOcrPrefill {
    return mapExtractionToPrefill(extraction, catalog);
}
