import crypto from 'crypto';
import type { ProductType, PurchaseExtractionResult, Supplier } from '../../../types.js';
import { getGstRateForHsn, roundPaise } from '../../../indianGST.js';
import {
    normalizeGstin,
    rankProductCandidates,
    rankSupplierCandidates,
    type ScoredCandidate,
} from '../../../utils/purchaseMatching.js';
import type { InvoiceVerificationContext } from './prompts.js';
import type { AiProvider } from './types.js';

export interface PurchaseOcrServerCatalog {
    suppliers: Supplier[];
    productTypes: ProductType[];
}

export interface ComputedInvoiceTotals {
    subtotal: number;
    totalTax: number;
    grandTotal: number;
}

export interface AmbiguousLineInfo {
    lineIndex: number;
    description: string;
    lineValue: number;
    candidates: ScoredCandidate<ProductType>[];
}

export interface GroundedExtractionOutcome {
    result: PurchaseExtractionResult;
    totals: ComputedInvoiceTotals;
    totalMismatch: boolean;
    discrepancy: number;
    supplierCandidates: ScoredCandidate<Supplier>[];
    ambiguousHighValueLines: AmbiguousLineInfo[];
    unmatchedLinesWithCandidates: AmbiguousLineInfo[];
}

const TOTAL_TOLERANCE_INR = 1;
const HIGH_VALUE_LINE_THRESHOLD_INR = 5000;
const SHORTLIST_LIMIT = 5;
/** Both passes share one budget so the client never times out while pass 2 is still running. */
const TOTAL_EXTRACTION_BUDGET_MS = 180_000;
const MIN_SECOND_PASS_MS = 15_000;

function formatProductSpecs(p: Pick<Partial<ProductType>, 'specifications'>): string {
    const specs = p.specifications;
    if (!specs || typeof specs !== 'object') return '';
    return [specs.capacity, specs.voltage, specs.technology, specs.cRating]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().toUpperCase() !== 'N/A')
        .join(' ');
}

/**
 * Deterministic fingerprint of the grounded catalog (suppliers + productTypes)
 * so extraction cache keys automatically invalidate after catalog edits.
 * Excludes contact PII (phone/email/address) — only grounding fields are hashed.
 */
export function computeCatalogFingerprint(catalog: { suppliers?: Partial<Supplier>[]; productTypes?: Partial<ProductType>[] }): string {
    const suppliers = [...(catalog.suppliers ?? [])]
        .map(s => ({
            id: s.id ?? '',
            name: (s.name ?? '').trim().toLowerCase(),
            gstin: normalizeGstin(s.gstin),
        }))
        .sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name));

    const productTypes = [...(catalog.productTypes ?? [])]
        .map(p => ({
            id: p.id ?? '',
            brandName: (p.brandName ?? '').trim().toLowerCase(),
            name: (p.name ?? '').trim().toLowerCase(),
            hsnCode: (p.hsnCode ?? '').replace(/\s+/g, ''),
            specs: formatProductSpecs(p),
        }))
        .sort((a, b) => a.id.localeCompare(b.id) || a.brandName.localeCompare(b.brandName) || a.name.localeCompare(b.name));

    return crypto
        .createHash('sha256')
        .update(JSON.stringify({ suppliers, productTypes }))
        .digest('hex');
}

export function computeExtractionCacheKey(
    imageBase64: string,
    promptVersion: string,
    catalogFingerprint: string,
): string {
    return crypto
        .createHash('sha256')
        .update(promptVersion)
        .update('\0')
        .update(catalogFingerprint)
        .update('\0')
        .update(imageBase64)
        .digest('hex');
}

export function computeItemsTotals(
    items: Array<{ quantity: number; unitPrice: number; taxRate?: number }>,
): ComputedInvoiceTotals {
    let subtotal = 0;
    let totalTax = 0;
    for (const item of items) {
        const rate = Number.isFinite(item.taxRate) ? (item.taxRate as number) : 18;
        const lineSub = roundPaise(item.unitPrice * item.quantity);
        const lineTax = roundPaise(lineSub * (rate / 100));
        subtotal = roundPaise(subtotal + lineSub);
        totalTax = roundPaise(totalTax + lineTax);
    }
    return {
        subtotal,
        totalTax,
        grandTotal: roundPaise(subtotal + totalTax),
    };
}

function resolveLineTaxRate(
    item: PurchaseExtractionResult['items'][0],
    matchedProduct?: ProductType,
): { rate: number; estimated: boolean } {
    const cgst = item.cgstRate;
    const sgst = item.sgstRate;
    if (cgst !== undefined && sgst !== undefined && cgst > 0 && sgst > 0) {
        if (item.taxRate === undefined || Math.abs(item.taxRate - cgst) < 0.01) {
            return { rate: roundPaise(cgst + sgst), estimated: false };
        }
    }
    if (Number.isFinite(item.taxRate)) {
        return { rate: item.taxRate as number, estimated: false };
    }
    if (Number.isFinite(item.igstRate)) {
        return { rate: item.igstRate as number, estimated: false };
    }
    const fromRowHsn = getGstRateForHsn(item.hsnCode);
    if (fromRowHsn !== undefined) return { rate: fromRowHsn, estimated: false };

    const fromProductHsn = getGstRateForHsn(matchedProduct?.hsnCode);
    if (fromProductHsn !== undefined) return { rate: fromProductHsn, estimated: true };

    return { rate: 18, estimated: true };
}

function downgradeConfidence(
    current: PurchaseExtractionResult['confidence'],
): PurchaseExtractionResult['confidence'] {
    if (current === 'high') return 'medium';
    return 'low';
}

function pushUniqueWarning(warnings: string[], message: string): void {
    if (!warnings.includes(message)) {
        warnings.push(message);
    }
}

/**
 * Grounds a raw OCR extraction against the full server catalog (GSTIN-first
 * supplier lookup, spec/HSN-aware product scoring with attribute-conflict
 * penalties, HSN GST derivation) and runs guarded paise-exact tax-inclusive
 * normalization.
 */
export function groundAndNormalizeExtraction(
    raw: PurchaseExtractionResult,
    catalog: PurchaseOcrServerCatalog,
): GroundedExtractionOutcome {
    const warnings = [...raw.warnings];

    // 1. Supplier grounding: GSTIN-first against full supplier catalog.
    const supplierRank = rankSupplierCandidates(
        catalog.suppliers,
        raw.supplierName ?? '',
        raw.supplierGstin,
        SHORTLIST_LIMIT,
    );
    const matchedSupplier = supplierRank.match;

    // 2. Product grounding & GST rate derivation per line item.
    const unmatchedLinesWithCandidates: AmbiguousLineInfo[] = [];
    const ambiguousHighValueLines: AmbiguousLineInfo[] = [];

    let groundedItems = raw.items.map((item, idx) => {
        const productRank = rankProductCandidates(
            catalog.productTypes,
            item.description,
            item.hsnCode,
            SHORTLIST_LIMIT,
        );
        const matchedProduct = productRank.match;
        const hsnCode = item.hsnCode || matchedProduct?.hsnCode;
        const tax = resolveLineTaxRate(item, matchedProduct);
        const unitPrice = roundPaise(item.unitPrice);

        if (!matchedProduct && productRank.candidates.length > 0) {
            const lineValue = roundPaise(unitPrice * item.quantity);
            const info: AmbiguousLineInfo = {
                lineIndex: idx,
                description: item.description,
                lineValue,
                candidates: productRank.candidates,
            };
            unmatchedLinesWithCandidates.push(info);
            if (lineValue >= HIGH_VALUE_LINE_THRESHOLD_INR) {
                ambiguousHighValueLines.push(info);
            }
        }

        return {
            ...item,
            unitPrice,
            taxRate: tax.rate,
            // Nothing printed on the bill supports this rate: re-derive it if the operator picks another product.
            ...(tax.estimated ? { taxRateEstimated: true } : {}),
            ...(hsnCode ? { hsnCode } : {}),
            ...(matchedProduct ? { matchedProductTypeId: matchedProduct.id } : {}),
        };
    });

    // 3. Paise-exact reconciliation & guarded tax-inclusive normalization.
    const rawLineSum = roundPaise(
        groundedItems.reduce((sum, item) => sum + roundPaise(item.unitPrice * item.quantity), 0),
    );
    let totals = computeItemsTotals(groundedItems);
    let taxNormalized = false;

    const printedTotal = raw.totalAmount;
    const printedTax = raw.totalTax;
    const hasPositivePrintedTax = printedTax !== undefined && printedTax > 0;
    const looksTaxInclusive =
        printedTotal !== undefined &&
        printedTotal > 0 &&
        Math.abs(rawLineSum - printedTotal) <= TOTAL_TOLERANCE_INR &&
        Math.abs(totals.grandTotal - printedTotal) > TOTAL_TOLERANCE_INR &&
        (hasPositivePrintedTax || (printedTax === undefined && raw.priceIncludesTax === true));

    if (looksTaxInclusive) {
        const candidateItems = groundedItems.map(item => {
            const rate = item.taxRate ?? 18;
            const exTaxUnitPrice = rate > 0
                ? roundPaise(item.unitPrice / (1 + rate / 100))
                : item.unitPrice;
            return { ...item, unitPrice: exTaxUnitPrice };
        });
        const candidateTotals = computeItemsTotals(candidateItems);

        // Guardrail: apply normalization ONLY when normalized ex-tax subtotal +
        // rounded GST reconciles to printed totalAmount within ₹1.
        if (Math.abs(candidateTotals.grandTotal - printedTotal) <= TOTAL_TOLERANCE_INR) {
            groundedItems = candidateItems;
            totals = candidateTotals;
            taxNormalized = true;
            pushUniqueWarning(
                warnings,
                'Unit prices were converted from tax-inclusive figures to tax-exclusive cost (reconciled to grand total).',
            );
        } else {
            pushUniqueWarning(
                warnings,
                'Unit prices appear tax-inclusive, but normalized ex-tax subtotal plus GST did not reconcile to printed totalAmount within ₹1 — raw unit prices kept for manual review.',
            );
        }
    }

    const totalMismatch =
        printedTotal !== undefined &&
        printedTotal > 0 &&
        Math.abs(totals.grandTotal - printedTotal) > TOTAL_TOLERANCE_INR;
    const discrepancy =
        printedTotal !== undefined ? roundPaise(totals.grandTotal - printedTotal) : 0;

    const result: PurchaseExtractionResult = {
        ...raw,
        supplierName: raw.supplierName || matchedSupplier?.name,
        ...(matchedSupplier ? { matchedSupplierId: matchedSupplier.id } : {}),
        ...(taxNormalized ? { priceIncludesTax: false, taxNormalized: true } : {}),
        items: groundedItems,
        warnings,
    };

    return {
        result,
        totals,
        totalMismatch,
        discrepancy,
        supplierCandidates: matchedSupplier ? [] : supplierRank.candidates,
        ambiguousHighValueLines,
        unmatchedLinesWithCandidates,
    };
}

function buildVerificationContext(pass1: GroundedExtractionOutcome): InvoiceVerificationContext {
    const r = pass1.result;
    const context: InvoiceVerificationContext = {
        pass1Summary: {
            supplierName: r.supplierName,
            supplierGstin: r.supplierGstin,
            supplierInvoiceNumber: r.supplierInvoiceNumber,
            date: r.date,
            subtotal: r.subtotal,
            totalTax: r.totalTax,
            totalAmount: r.totalAmount,
            priceIncludesTax: r.priceIncludesTax,
            items: r.items.map(i => ({
                description: i.description,
                quantity: i.quantity,
                unitPrice: i.unitPrice,
                taxRate: i.taxRate,
                cgstRate: i.cgstRate,
                sgstRate: i.sgstRate,
                igstRate: i.igstRate,
                hsnCode: i.hsnCode,
            })),
        },
    };

    if (pass1.totalMismatch && r.totalAmount !== undefined) {
        context.arithmeticDiscrepancy = {
            computedSubtotal: pass1.totals.subtotal,
            computedTax: pass1.totals.totalTax,
            computedTotal: pass1.totals.grandTotal,
            printedTotal: r.totalAmount,
            difference: pass1.discrepancy,
        };
    }

    if (pass1.supplierCandidates.length > 0) {
        context.shortlistedSuppliers = pass1.supplierCandidates.map(c => ({
            name: c.item.name,
            ...(c.item.gstin ? { gstin: c.item.gstin } : {}),
        }));
    }

    const linesToShortlist = pass1.ambiguousHighValueLines.length > 0
        ? pass1.ambiguousHighValueLines
        : pass1.unmatchedLinesWithCandidates.slice(0, 5);

    if (linesToShortlist.length > 0) {
        context.shortlistedProducts = linesToShortlist.map(line => ({
            lineIndex: line.lineIndex,
            extractedDescription: line.description,
            candidates: line.candidates.map(c => ({
                brandName: c.item.brandName,
                name: c.item.name,
                ...(c.item.hsnCode ? { hsnCode: c.item.hsnCode } : {}),
                ...(formatProductSpecs(c.item) ? { specs: formatProductSpecs(c.item) } : {}),
            })),
        }));
    }

    return context;
}

/**
 * Bounded two-pass purchase invoice OCR pipeline:
 *  - Pass 1: raw vision extraction (no truncated catalog hints) + server grounding
 *    + guarded tax-inclusive normalization.
 *  - Pass 2 (conditional, max 1 extra call): triggered ONLY if reconciled totals
 *    still differ from printed totalAmount by > ₹1 or high-value line items remain
 *    ambiguous. Sends only shortlisted catalog candidates & arithmetic discrepancy.
 */
export async function runTwoPassPurchaseExtraction(
    provider: Pick<AiProvider, 'extractPurchaseInvoice'>,
    imageBase64: string,
    mimeType: string,
    catalog: PurchaseOcrServerCatalog,
    { budgetMs = TOTAL_EXTRACTION_BUDGET_MS, now = Date.now }: { budgetMs?: number; now?: () => number } = {},
): Promise<PurchaseExtractionResult> {
    const deadline = now() + budgetMs;
    const pass1Raw = await provider.extractPurchaseInvoice(imageBase64, mimeType, undefined, { timeoutMs: budgetMs });
    const pass1 = groundAndNormalizeExtraction(pass1Raw, catalog);

    const needsPass2 = pass1.totalMismatch || pass1.ambiguousHighValueLines.length > 0;
    if (!needsPass2) {
        return { ...pass1.result, passesUsed: 1 };
    }

    const verificationContext = buildVerificationContext(pass1);

    let pass2: GroundedExtractionOutcome | undefined;
    try {
        const remainingMs = deadline - now();
        if (remainingMs < MIN_SECOND_PASS_MS) throw new Error('No time left for a second pass.');
        const pass2Raw = await provider.extractPurchaseInvoice(imageBase64, mimeType, verificationContext, {
            timeoutMs: remainingMs,
        });
        // A second pass that drops the printed total or the lines must not hide the mismatch it was asked to fix.
        if (pass2Raw.items.length === 0) throw new Error('Second pass returned no line items.');
        pass2 = groundAndNormalizeExtraction(
            { ...pass2Raw, totalAmount: pass2Raw.totalAmount ?? pass1.result.totalAmount },
            catalog,
        );
        if (pass2.totalMismatch && (!pass1.totalMismatch || Math.abs(pass2.discrepancy) > Math.abs(pass1.discrepancy))) {
            throw new Error('Second pass reconciles worse than the first.');
        }
    } catch {
        // If Pass 2 fails or is worse, fall back gracefully to Pass 1 with explicit review warning.
        const warnings = [...pass1.result.warnings];
        if (pass1.totalMismatch && pass1.result.totalAmount !== undefined) {
            pushUniqueWarning(
                warnings,
                `Invoice total mismatch: computed ₹${pass1.totals.grandTotal.toFixed(2)} vs printed ₹${pass1.result.totalAmount.toFixed(2)} (difference ₹${Math.abs(pass1.discrepancy).toFixed(2)}). Second-pass verification did not resolve this — please review manually.`,
            );
        } else {
            pushUniqueWarning(warnings, 'Second-pass verification did not resolve this — please verify ambiguous product matches manually.');
        }
        return {
            ...pass1.result,
            confidence: pass1.totalMismatch ? downgradeConfidence(pass1.result.confidence) : pass1.result.confidence,
            warnings,
            passesUsed: 2,
        };
    }

    const finalWarnings = [...pass2.result.warnings];
    let finalConfidence = pass2.result.confidence;

    if (pass2.totalMismatch && pass2.result.totalAmount !== undefined) {
        finalConfidence = downgradeConfidence(finalConfidence);
        pushUniqueWarning(
            finalWarnings,
            `Invoice total mismatch: computed ₹${pass2.totals.grandTotal.toFixed(2)} vs printed ₹${pass2.result.totalAmount.toFixed(2)} (difference ₹${Math.abs(pass2.discrepancy).toFixed(2)}). Please review line items and GST rates.`,
        );
    }

    return {
        ...pass2.result,
        confidence: finalConfidence,
        warnings: finalWarnings,
        passesUsed: 2,
    };
}
