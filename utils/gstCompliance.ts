import type { Firm, Transaction } from '../types.js';
import { getReceiptDocumentTitle, resolveGstMetadata } from '../indianGST.js';
import { isExcludedFromTotals, isNonSaleStatus, isQuotationStatus } from './transactionStatus.js';

export const COMPOSITION_RULE_49_DECLARATION =
    'composition taxable person, not eligible to collect tax on supplies';

export type GstComplianceViolationCode =
    | 'REGIME_MISMATCH'
    | 'INTERSTATE_COMPOSITION';

export interface GstComplianceResult {
    valid: boolean;
    code?: GstComplianceViolationCode;
    error?: string;
}

export interface SupplyStateResolution {
    sellerStateCode: string | null;
    buyerStateCode: string | null;
    isInterstate: boolean;
}

export interface LegacyRegimeMismatch {
    transaction: Transaction;
    firm: Firm;
    transactionRegime: 'Regular' | 'Composition';
    firmRegime: 'Regular' | 'Composition';
}

const TWO_DIGIT_STATE_CODE = /^\d{2}/;

/**
 * Extracts a valid 2-digit Indian GST state code from a GSTIN or state code string.
 * Returns null for blank values or placeholder strings (e.g. "YOUR_GSTIN_FOR_USHA").
 */
export function extractStateCode(value?: string | null): string | null {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length < 2) return null;
    const prefix = trimmed.substring(0, 2);
    return TWO_DIGIT_STATE_CODE.test(prefix) ? prefix : null;
}

/**
 * Resolves seller and buyer GST state codes from seller GSTIN, customer GSTIN,
 * and Place of Supply, and determines whether the supply is interstate.
 * Delegates to `resolveGstMetadata` so POS, receipts and compliance checks agree:
 * an explicit Place of Supply wins over the buyer GSTIN prefix.
 */
export function resolveSupplyStateCodes(params: {
    sellerGstin?: string | null;
    customerGst?: string | null;
    placeOfSupply?: string | null;
}): SupplyStateResolution {
    const { sellerStateCode = null, isInterstate } = resolveGstMetadata(params);
    const buyerStateCode = resolveGstMetadata({
        placeOfSupply: params.placeOfSupply,
        customerGst: params.customerGst,
    }).placeOfSupply ?? null;
    return { sellerStateCode, buyerStateCode, isInterstate };
}

/**
 * Resolves the supplier state ("place of supply" on a purchase bill) and whether
 * input tax on it is IGST. An explicit flag on the bill always wins; otherwise the
 * supplier's GSTIN (or recorded state) is compared with the firm's GSTIN. Placeholder
 * GSTINs never count as a state.
 */
export function resolvePurchaseSupply(params: {
    isInterstate?: boolean;
    placeOfSupply?: string | null;
    supplierGstin?: string | null;
    firmGstin?: string | null;
}): { placeOfSupply?: string; isInterstate: boolean } {
    const recordedState = extractStateCode(params.placeOfSupply);
    const supplierState = extractStateCode(params.supplierGstin) ?? recordedState;
    const firmState = extractStateCode(params.firmGstin);
    return {
        placeOfSupply: recordedState ?? supplierState ?? firmState ?? undefined,
        isInterstate: typeof params.isInterstate === 'boolean'
            ? params.isInterstate
            : Boolean(supplierState && firmState && supplierState !== firmState),
    };
}

/**
 * Returns true if the supply violates CGST Act Section 10(2)(c), which
 * prohibits Composition taxpayers from making interstate outward supplies.
 */
export function isInterstateCompositionSupply(params: {
    taxRegime?: 'Regular' | 'Composition';
    sellerGstin?: string | null;
    customerGst?: string | null;
    placeOfSupply?: string | null;
    isInterstate?: boolean;
}): boolean {
    if (params.taxRegime !== 'Composition') return false;
    const { sellerStateCode, buyerStateCode, isInterstate } = resolveSupplyStateCodes(params);
    if (sellerStateCode && buyerStateCode) {
        return isInterstate;
    }
    return Boolean(params.isInterstate);
}

/**
 * Composition taxpayers issue a Bill of Supply (CGST Section 31(3)(c) & Rule 49)
 * instead of a Tax Invoice.
 */
export function isBillOfSupply(
    transaction: Pick<Transaction, 'taxRegime' | 'status'>
): boolean {
    return !isQuotationStatus(transaction.status) && transaction.taxRegime === 'Composition';
}

export { getReceiptDocumentTitle };

/**
 * E-invoicing (IRN) applies only to non-quotation B2B Sale/Return documents
 * under the Regular GST regime with a non-empty customer GSTIN.
 * Composition dealers are exempt under CGST Rule 48(4).
 */
export function isEInvoiceEligible(
    transaction: Pick<Transaction, 'taxRegime' | 'type' | 'status' | 'customerGst'>
): boolean {
    if (isNonSaleStatus(transaction.status)) return false;
    if (transaction.type !== 'Sale' && transaction.type !== 'Return') return false;
    if (transaction.taxRegime !== 'Regular') return false;
    return Boolean(transaction.customerGst?.trim());
}

/**
 * E-Invoice (IRN) is required only for eligible Regular B2B sales/returns
 * when the turnover mandate is enabled.
 */
export function isEInvoiceRequired(
    transaction: Pick<Transaction, 'taxRegime' | 'type' | 'status' | 'customerGst'>,
    mandateApplied = false
): boolean {
    return Boolean(mandateApplied && isEInvoiceEligible(transaction));
}

/**
 * Validates a transaction against its billing firm's GST configuration:
 * 1. Transaction taxRegime must match the firm's configured taxRegime.
 * 2. Composition firms cannot record interstate outward supplies.
 */
export function validateTransactionGstCompliance(
    transaction: Pick<
        Transaction,
        'firmId' | 'taxRegime' | 'customerGst' | 'placeOfSupply' | 'isInterstate' | 'type' | 'status'
    >,
    firm: Firm | undefined
): GstComplianceResult {
    if (firm) {
        const firmRegime = firm.financials?.taxRegime;
        if (firmRegime && transaction.taxRegime !== firmRegime) {
            return {
                valid: false,
                code: 'REGIME_MISMATCH',
                error: `Transaction tax regime (${transaction.taxRegime}) does not match firm "${firm.shopDetails?.name || firm.id}" configured regime (${firmRegime}).`,
            };
        }

        const effectiveRegime = firmRegime ?? transaction.taxRegime;
        if (
            isInterstateCompositionSupply({
                taxRegime: effectiveRegime,
                sellerGstin: firm.shopDetails?.gstin,
                customerGst: transaction.customerGst,
                placeOfSupply: transaction.placeOfSupply,
                isInterstate: transaction.isInterstate,
            })
        ) {
            return {
                valid: false,
                code: 'INTERSTATE_COMPOSITION',
                error: 'Interstate supplies are not permitted under the GST Composition scheme (CGST Act Section 10(2)(c)). Switch to a Regular GST firm to bill out-of-state customers.',
            };
        }

        return { valid: true };
    }

    if (
        isInterstateCompositionSupply({
            taxRegime: transaction.taxRegime,
            customerGst: transaction.customerGst,
            placeOfSupply: transaction.placeOfSupply,
            isInterstate: transaction.isInterstate,
        })
    ) {
        return {
            valid: false,
            code: 'INTERSTATE_COMPOSITION',
            error: 'Interstate supplies are not permitted under the GST Composition scheme (CGST Act Section 10(2)(c)).',
        };
    }

    return { valid: true };
}

/**
 * Finds another firm configured under the Regular GST regime so multi-firm
 * cashiers can switch in one click when an interstate Composition sale is blocked.
 */
export function findAlternativeRegularFirm(
    firms: Firm[],
    currentFirmId: string
): Firm | undefined {
    return firms.find(
        f => f.id !== currentFirmId && f.financials?.taxRegime === 'Regular'
    );
}

/**
 * Audits historical transactions and returns any records whose stored taxRegime
 * conflicts with their firm's configured taxRegime.
 */
export function findLegacyRegimeMismatches(
    transactions: Transaction[],
    firms: Firm[]
): LegacyRegimeMismatch[] {
    const firmMap = new Map<string, Firm>();
    for (const firm of firms) {
        firmMap.set(firm.id, firm);
    }

    const mismatches: LegacyRegimeMismatch[] = [];
    for (const transaction of transactions) {
        const firm = firmMap.get(transaction.firmId);
        if (!firm?.financials?.taxRegime) continue;
        if (transaction.taxRegime !== firm.financials.taxRegime) {
            mismatches.push({
                transaction,
                firm,
                transactionRegime: transaction.taxRegime,
                firmRegime: firm.financials.taxRegime,
            });
        }
    }
    return mismatches;
}
