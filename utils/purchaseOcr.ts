import {
    AiSettings,
    ProductType,
    PurchaseExtractionResult,
    PurchaseItem,
    Supplier,
} from '../types.ts';
import { aiExtractPurchaseInvoice } from './api.ts';
import { findProduct, findSupplier } from './purchaseMatching.ts';
import { serialsForQuantity } from './serialNumbers.ts';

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

export type StagedOcrRowStatus =
    | 'Ready'
    | 'Unmatched product'
    | 'Estimated MRP'
    | 'Needs price'
    | 'Missing serials';

export interface StagedOcrRow {
    /** Stable 0-based index from the original OCR extraction. */
    extractionIndex: number;
    /** Original OCR line description. */
    description: string;
    hsnCode?: string;
    batchNumber?: string;
    /** Matched or user-selected productTypeId (empty string if unmatched). */
    productTypeId: string;
    /** Fuzzy match hint when product was auto-matched loosely. */
    matchWarning?: string;
    quantity: number;
    unitPrice: number;
    mrp: number;
    /** True when MRP was fabricated (1.3x unitPrice) because OCR omitted MRP. */
    mrpEstimated: boolean;
    taxRate: number;
    serialNumbers: string[];
    /** True once the operator edits any field on this staged row. */
    edited: boolean;
    /** Original extracted row kept for quick-create product draft. */
    rawRow: PurchaseExtractionResult['items'][0];
}

export interface PurchaseOcrPrefill {
    extraction: PurchaseExtractionResult;
    supplierId?: string;
    supplierInvoiceNumber?: string;
    date?: string;
    items: PurchaseItem[];
    stagedRows: StagedOcrRow[];
    warnings: string[];
    itemWarnings: Record<number, string>;
    confidence: PurchaseExtractionResult['confidence'];
    unmatchedSupplier?: { name: string; gstin?: string };
    unmatchedItems: UnmatchedOcrItem[];
}

function buildPurchaseItemFromExtraction(
    productTypeId: string,
    row: PurchaseExtractionResult['items'][0],
): PurchaseItem {
    const quantity = row.quantity;
    const unitPrice = row.unitPrice;
    const taxRate = Number.isFinite(row.taxRate) ? (row.taxRate as number) : 18;
    const mrp = Number.isFinite(row.mrp) ? (row.mrp as number) : Math.round(unitPrice * 1.3);
    const totalExclTax = unitPrice * quantity;
    const taxAmount = totalExclTax * (taxRate / 100);

    return {
        productTypeId,
        type: 'New',
        quantity,
        unitPrice,
        mrp,
        taxRate,
        taxAmount,
        total: totalExclTax + taxAmount,
        batchNumber: row.batchNumber,
        serialNumbers: [],
    };
}

export function buildStagedOcrRows(
    extraction: PurchaseExtractionResult,
    catalog: PurchaseOcrCatalog,
): StagedOcrRow[] {
    return extraction.items.map((row, idx) => {
        const product = findProduct(catalog.productTypes, row.description);
        const mrpProvided = row.mrp !== undefined && Number.isFinite(row.mrp);
        const mrp = mrpProvided ? (row.mrp as number) : Math.round(row.unitPrice * 1.3);
        const taxRate = row.taxRate !== undefined && Number.isFinite(row.taxRate) ? (row.taxRate as number) : 18;
        const matchWarning =
            product && !`${product.brandName} ${product.name}`.toLowerCase().includes(row.description.toLowerCase().slice(0, 8))
                ? `Matched "${product.brandName} ${product.name}"`
                : undefined;

        return {
            extractionIndex: idx,
            description: row.description,
            hsnCode: row.hsnCode,
            batchNumber: row.batchNumber,
            productTypeId: product?.id ?? '',
            matchWarning,
            quantity: row.quantity,
            unitPrice: row.unitPrice,
            mrp,
            mrpEstimated: !mrpProvided,
            taxRate,
            serialNumbers: serialsForQuantity(row.quantity, []),
            edited: false,
            rawRow: row,
        };
    });
}

export function getStagedRowStatuses(
    row: StagedOcrRow,
    options: { requireSerials: boolean },
): StagedOcrRowStatus[] {
    const statuses: StagedOcrRowStatus[] = [];
    if (!row.productTypeId) {
        statuses.push('Unmatched product');
    }
    if (!Number.isFinite(row.unitPrice) || row.unitPrice <= 0) {
        statuses.push('Needs price');
    }
    if (row.mrpEstimated) {
        statuses.push('Estimated MRP');
    }
    if (options.requireSerials) {
        const qty = Math.max(1, Number.isFinite(row.quantity) ? row.quantity : 1);
        const filledCount = (row.serialNumbers ?? []).filter(s => s.trim().length > 0).length;
        if (filledCount < qty) {
            statuses.push('Missing serials');
        }
    }
    if (statuses.length === 0 && Number.isFinite(row.quantity) && row.quantity >= 1) {
        return ['Ready'];
    }
    return statuses;
}

export function isStagedRowReady(
    row: StagedOcrRow,
    options: { requireSerials: boolean },
): boolean {
    const statuses = getStagedRowStatuses(row, options);
    return statuses.length === 1 && statuses[0] === 'Ready';
}

export function canCommitStagedRow(row: StagedOcrRow): { ok: boolean; reason?: string } {
    if (!row.productTypeId) {
        return { ok: false, reason: `Row #${row.extractionIndex + 1}: select or create a product before adding to bill.` };
    }
    if (!Number.isFinite(row.quantity) || row.quantity < 1) {
        return { ok: false, reason: `Row #${row.extractionIndex + 1}: quantity must be at least 1.` };
    }
    if (!Number.isFinite(row.unitPrice) || row.unitPrice <= 0) {
        return { ok: false, reason: `Row #${row.extractionIndex + 1}: enter a valid unit price greater than 0.` };
    }
    if (!Number.isFinite(row.mrp) || row.mrp < 0) {
        return { ok: false, reason: `Row #${row.extractionIndex + 1}: enter a valid MRP.` };
    }
    return { ok: true };
}

export function stagedRowToPurchaseItem(
    row: StagedOcrRow,
    status: 'Received' | 'Ordered',
): PurchaseItem {
    const quantity = Math.max(1, Math.round(row.quantity));
    const unitPrice = Number(row.unitPrice) || 0;
    const mrp = Number(row.mrp) || 0;
    const taxRate = Number.isFinite(row.taxRate) ? row.taxRate : 18;
    const totalExclTax = unitPrice * quantity;
    const taxAmount = totalExclTax * (taxRate / 100);
    const cleanedSerials = (row.serialNumbers ?? []).map(s => s.trim());

    return {
        productTypeId: row.productTypeId,
        type: 'New',
        quantity,
        unitPrice,
        mrp,
        taxRate,
        taxAmount,
        total: totalExclTax + taxAmount,
        batchNumber: row.batchNumber?.trim() || undefined,
        serialNumbers: status === 'Received'
            ? serialsForQuantity(quantity, cleanedSerials)
            : cleanedSerials.filter(Boolean),
    };
}

/**
 * Merge-safe rematch for a single staged row after quick-creating a product.
 * Leaves all other staged rows (and any operator edits on the target row) untouched.
 */
export function rematchStagedRowWithProduct(
    stagedRows: StagedOcrRow[],
    targetExtractionIndex: number,
    product: ProductType,
): StagedOcrRow[] {
    return stagedRows.map(row => {
        if (row.extractionIndex !== targetExtractionIndex) return row;
        return {
            ...row,
            productTypeId: product.id,
            matchWarning: undefined,
        };
    });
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

    if (extraction.supplierName) {
        const supplier = findSupplier(catalog.suppliers, extraction.supplierName);
        if (supplier) {
            supplierId = supplier.id;
            if (supplier.name.toLowerCase() !== extraction.supplierName.trim().toLowerCase()) {
                warnings.push(`Matched supplier "${supplier.name}" for "${extraction.supplierName}".`);
            }
        } else {
            unmatchedSupplier = {
                name: extraction.supplierName.trim(),
                gstin: extraction.supplierGstin,
            };
            warnings.push(`Supplier not found: "${extraction.supplierName}". Create it or select manually.`);
        }
    }

    const stagedRows = buildStagedOcrRows(extraction, catalog);

    extraction.items.forEach((row, idx) => {
        const product = findProduct(catalog.productTypes, row.description);
        if (!product) {
            unmatchedItems.push({ index: idx, description: row.description, row });
            warnings.push(`Product not matched: "${row.description}". Create product or select manually in staging.`);
            return;
        }
        items.push(buildPurchaseItemFromExtraction(product.id, row));
        const itemIdx = items.length - 1;
        if (!`${product.brandName} ${product.name}`.toLowerCase().includes(row.description.toLowerCase().slice(0, 8))) {
            itemWarnings[itemIdx] = `Matched "${product.brandName} ${product.name}"`;
        }
    });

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
        stagedRows,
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
    options?: { bypassCache?: boolean },
): Promise<PurchaseOcrPrefill> {
    const extraction = await aiExtractPurchaseInvoice({
        image: stripDataUrlPrefix(image),
        aiSettings,
        catalog: {
            suppliers: catalog.suppliers.map(s => ({ name: s.name })),
            productTypes: catalog.productTypes.map(p => ({ brandName: p.brandName, name: p.name })),
        },
        bypassCache: options?.bypassCache,
    });
    return mapExtractionToPrefill(extraction, catalog);
}

/**
 * Merge-safe rematching: when existingStagedRows is supplied, preserves all
 * edited or already-matched staged rows and only attempts to match unmatched
 * unedited rows against the updated catalog.
 */
export function rematchExtractionPrefill(
    extraction: PurchaseExtractionResult,
    catalog: PurchaseOcrCatalog,
    existingStagedRows?: StagedOcrRow[],
): PurchaseOcrPrefill {
    const fresh = mapExtractionToPrefill(extraction, catalog);
    if (!existingStagedRows) {
        return fresh;
    }

    const freshByIndex = new Map(fresh.stagedRows.map(r => [r.extractionIndex, r]));
    const mergedStagedRows = existingStagedRows.map(existing => {
        // Never overwrite a row that is already matched or edited by the operator.
        if (existing.productTypeId || existing.edited) {
            return existing;
        }
        const rematched = freshByIndex.get(existing.extractionIndex);
        if (!rematched || !rematched.productTypeId) {
            return existing;
        }
        return {
            ...existing,
            productTypeId: rematched.productTypeId,
            matchWarning: rematched.matchWarning,
        };
    });

    return {
        ...fresh,
        stagedRows: mergedStagedRows,
    };
}
