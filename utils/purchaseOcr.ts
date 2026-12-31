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
import { getGstRateForHsn, isInterstateTransaction, roundPaise, splitTaxAmount } from '../indianGST.ts';
import { extractStateCode } from './gstCompliance.ts';

export function stripDataUrlPrefix(image: string): string {
    const comma = image.indexOf(',');
    return comma >= 0 ? image.slice(comma + 1) : image;
}

export interface PurchaseOcrCatalog {
    suppliers: Supplier[];
    productTypes: ProductType[];
    firmGstin?: string;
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
    /** True when the bill printed no rate, so `taxRate` follows the selected product. */
    taxRateEstimated?: boolean;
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
    isInterstate?: boolean;
    placeOfSupply?: string;
    items: PurchaseItem[];
    stagedRows: StagedOcrRow[];
    warnings: string[];
    itemWarnings: Record<number, string>;
    confidence: PurchaseExtractionResult['confidence'];
    unmatchedSupplier?: { name: string; gstin?: string };
    unmatchedItems: UnmatchedOcrItem[];
}

type ExtractionRow = PurchaseExtractionResult['items'][0];

/** Trust the server's full-catalog grounding first, then fall back to local matching. */
function matchExtractionProduct(row: ExtractionRow, productTypes: ProductType[]): ProductType | undefined {
    return (
        (row.matchedProductTypeId
            ? productTypes.find(p => p.id === row.matchedProductTypeId)
            : undefined) ??
        findProduct(productTypes, row.description, row.hsnCode)
    );
}

function resolveRowTaxRate(row: ExtractionRow, product?: ProductType): { taxRate: number; estimated: boolean } {
    if (Number.isFinite(row.taxRate) && !row.taxRateEstimated) {
        return { taxRate: row.taxRate as number, estimated: false };
    }
    const printedHsnRate = row.taxRateEstimated ? undefined : getGstRateForHsn(row.hsnCode);
    if (printedHsnRate !== undefined) return { taxRate: printedHsnRate, estimated: false };
    return { taxRate: getGstRateForHsn(product?.hsnCode) ?? row.taxRate ?? 18, estimated: true };
}

function buildPurchaseItemFromExtraction(
    product: ProductType,
    row: PurchaseExtractionResult['items'][0],
    isInterstate: boolean,
): PurchaseItem {
    const quantity = row.quantity;
    const unitPrice = roundPaise(row.unitPrice);
    const hsnCode = row.hsnCode || product.hsnCode;
    const { taxRate } = resolveRowTaxRate(row, product);
    const mrp = Number.isFinite(row.mrp) ? roundPaise(row.mrp as number) : Math.round(unitPrice * 1.3);
    const totalExclTax = roundPaise(unitPrice * quantity);
    const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
    const split = splitTaxAmount(taxAmount, isInterstate);

    return {
        productTypeId: product.id,
        type: 'New',
        quantity,
        unitPrice,
        mrp,
        taxRate,
        taxAmount,
        total: roundPaise(totalExclTax + taxAmount),
        batchNumber: row.batchNumber,
        serialNumbers: [],
        hsnCode,
        cgstAmount: split.cgst,
        sgstAmount: split.sgst,
        igstAmount: split.igst,
    };
}

export function buildStagedOcrRows(
    extraction: PurchaseExtractionResult,
    catalog: PurchaseOcrCatalog,
): StagedOcrRow[] {
    return extraction.items.map((row, idx) => {
        const product = matchExtractionProduct(row, catalog.productTypes);
        const unitPrice = roundPaise(row.unitPrice);
        const mrpProvided = row.mrp !== undefined && Number.isFinite(row.mrp);
        const mrp = mrpProvided ? roundPaise(row.mrp as number) : Math.round(unitPrice * 1.3);
        const { taxRate, estimated } = resolveRowTaxRate(row, product);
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
            unitPrice,
            mrp,
            mrpEstimated: !mrpProvided,
            taxRate,
            taxRateEstimated: estimated,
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
    const unitPrice = roundPaise(Number(row.unitPrice) || 0);
    const mrp = roundPaise(Number(row.mrp) || 0);
    const taxRate = Number.isFinite(row.taxRate) ? row.taxRate : 18;
    const totalExclTax = roundPaise(unitPrice * quantity);
    const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
    const cleanedSerials = (row.serialNumbers ?? []).map(s => s.trim());

    return {
        productTypeId: row.productTypeId,
        type: 'New',
        quantity,
        unitPrice,
        mrp,
        taxRate,
        taxAmount,
        total: roundPaise(totalExclTax + taxAmount),
        batchNumber: row.batchNumber?.trim() || undefined,
        hsnCode: row.hsnCode?.trim() || undefined,
        serialNumbers: status === 'Received'
            ? serialsForQuantity(quantity, cleanedSerials)
            : cleanedSerials.filter(Boolean),
    };
}

/** Point a staged row at a product, following its GST rate when the bill printed none. */
export function assignProductToStagedRow(row: StagedOcrRow, product: ProductType | undefined): StagedOcrRow {
    return {
        ...row,
        productTypeId: product?.id ?? '',
        matchWarning: undefined,
        taxRate: row.taxRateEstimated ? getGstRateForHsn(product?.hsnCode) ?? row.taxRate : row.taxRate,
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
        return assignProductToStagedRow(row, product);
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
    let matchedSupplier: Supplier | undefined;
    let unmatchedSupplier: PurchaseOcrPrefill['unmatchedSupplier'];

    if (extraction.matchedSupplierId || extraction.supplierName || extraction.supplierGstin) {
        const supplier =
            (extraction.matchedSupplierId
                ? catalog.suppliers.find(s => s.id === extraction.matchedSupplierId)
                : undefined) ??
            findSupplier(catalog.suppliers, extraction.supplierName ?? '', extraction.supplierGstin);

        if (supplier) {
            supplierId = supplier.id;
            matchedSupplier = supplier;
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

    const stagedRows = buildStagedOcrRows(extraction, catalog);
    const supplierState = extractStateCode(matchedSupplier?.gstin) ?? extractStateCode(extraction.supplierGstin);
    const firmState = extractStateCode(catalog.firmGstin);
    const placeOfSupply = supplierState || firmState || undefined;
    const isInterstate = supplierState && firmState
        ? isInterstateTransaction(supplierState, firmState)
        : undefined;

    extraction.items.forEach((row, idx) => {
        const product = matchExtractionProduct(row, catalog.productTypes);
        if (!product) {
            unmatchedItems.push({ index: idx, description: row.description, row });
            warnings.push(`Product not matched: "${row.description}". Create product or select manually in staging.`);
            return;
        }
        items.push(buildPurchaseItemFromExtraction(product, row, !!isInterstate));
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
        isInterstate,
        placeOfSupply,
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
    // Server grounds against the full authoritative SQLite catalog without
    // prompt truncation; no client-side catalog slicing is sent.
    const extraction = await aiExtractPurchaseInvoice({
        image: stripDataUrlPrefix(image),
        aiSettings,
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
            taxRate: rematched.taxRate,
            taxRateEstimated: rematched.taxRateEstimated,
        };
    });

    return {
        ...fresh,
        stagedRows: mergedStagedRows,
    };
}
