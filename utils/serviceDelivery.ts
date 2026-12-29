import { Firm, ServiceJob, ServiceJobStatus, Transaction } from '../types.ts';
import {
    COMMON_HSN_CODES,
    getGstRateForHsn,
    getStateCodeFromGSTIN,
    roundPaise,
    splitTaxAmount,
} from '../indianGST.ts';
import { extractGstFromFinal } from './salePricing.ts';

export type ServicePaymentMethod = 'Cash' | 'Card' | 'UPI';
export type ServicePaymentStatus = 'Paid' | 'Due';

/** Default SAC code for battery charging & repair services (18% GST under Regular regime). */
export const DEFAULT_SERVICE_SAC = '9985';

export const SERVICE_SAC_OPTIONS = COMMON_HSN_CODES.filter(h => h.code.startsWith('99'));

export interface ServiceDeliveryInput {
    job: ServiceJob;
    firm: Firm;
    chargeAmount: number;
    paymentMethod: ServicePaymentMethod;
    paymentStatus: ServicePaymentStatus;
    paymentDueDate?: string;
    sacCode?: string;
    deliveredDate?: string;
    notes?: string;
}

export interface ServiceTaxBreakdown {
    taxRegime: 'Regular' | 'Composition';
    gstRate: number;
    taxableAmount: number;
    taxAmount: number;
    cgst: number;
    sgst: number;
    igst: number;
}

/**
 * Compute tax-inclusive GST breakdown for a service charge under the given firm's tax regime.
 */
export function computeServiceTaxBreakdown(
    chargeAmount: number,
    firm: Firm,
    sacCode?: string
): ServiceTaxBreakdown {
    const amount = roundPaise(Math.max(0, Number(chargeAmount) || 0));
    const taxRegime = firm.financials.taxRegime;

    if (taxRegime !== 'Regular' || amount <= 0) {
        return {
            taxRegime,
            gstRate: 0,
            taxableAmount: amount,
            taxAmount: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
        };
    }

    const gstRate = (sacCode ? getGstRateForHsn(sacCode) : undefined) ?? firm.financials.gstRate ?? 0;
    const { taxAmount, taxableAmount } = extractGstFromFinal(amount, gstRate, taxRegime);
    const split = splitTaxAmount(taxAmount, false);

    return {
        taxRegime,
        gstRate,
        taxableAmount,
        taxAmount: split.total,
        cgst: split.cgst,
        sgst: split.sgst,
        igst: split.igst,
    };
}

/**
 * Build a linked custom-item POS Sale Transaction for a delivered ServiceJob.
 *
 * Returns `null` when:
 * - The job already has a linked `transactionId` (duplicate posting guard).
 * - The charge amount is <= 0 (zero-charge warranty/courtesy delivery guardrail).
 *
 * Uses `isCustom: true` and `purchasePrice: 0` so inventory stock is never
 * deducted, warranty logs are never created, and gross profit reflects full
 * service margin.
 */
export function buildServiceTransaction(
    input: ServiceDeliveryInput
): Omit<Transaction, 'id'> | null {
    const {
        job,
        firm,
        paymentMethod,
        paymentStatus,
        paymentDueDate,
        sacCode,
        deliveredDate,
        notes,
    } = input;

    // Duplicate posting guard
    if (job.transactionId) {
        return null;
    }

    const amount = roundPaise(Number(input.chargeAmount) || 0);
    // Zero-charge warranty / courtesy delivery guardrail
    if (!Number.isFinite(amount) || amount <= 0) {
        return null;
    }

    const date = deliveredDate || new Date().toISOString();
    const cleanSac = sacCode?.trim() || undefined;
    const tax = computeServiceTaxBreakdown(amount, firm, cleanSac);
    const placeOfSupply = getStateCodeFromGSTIN(firm.shopDetails.gstin || '') || undefined;

    const itemName = job.issueDescription?.trim()
        ? `Service: ${job.issueDescription.trim()}`
        : `Charging / Service (${job.id})`;

    const trimmedNotes = notes?.trim();
    const transactionNotes = trimmedNotes
        ? `Service Job ${job.id} — ${trimmedNotes}`
        : `Service Job ${job.id}`;

    return {
        firmId: firm.id,
        type: 'Sale',
        date,
        customerName: job.customerName?.trim() || 'Walk-in',
        customerPhone: job.customerPhone?.trim() || '',
        vehicleNumber: job.vehicleDetails?.trim() || undefined,
        saleCategory: 'Service',
        placeOfSupply,
        isInterstate: false,
        items: [
            {
                id: `SVC-${job.id}`,
                name: itemName,
                quantity: 1,
                price: amount,
                purchasePrice: 0,
                isCustom: true,
                discount: { type: 'fixed', value: 0 },
                hsnCode: cleanSac,
                gstRate: tax.gstRate,
                cgstRate: tax.taxRegime === 'Regular' ? tax.gstRate / 2 : 0,
                sgstRate: tax.taxRegime === 'Regular' ? tax.gstRate / 2 : 0,
                igstRate: 0,
                cgstAmount: tax.cgst,
                sgstAmount: tax.sgst,
                igstAmount: 0,
            },
        ],
        subtotal: amount,
        discount: { type: 'fixed', value: 0 },
        taxRegime: tax.taxRegime,
        priceIncludesTax: true,
        taxAmount: tax.taxAmount,
        totalCgst: tax.cgst,
        totalSgst: tax.sgst,
        totalIgst: 0,
        total: amount,
        payments: paymentStatus === 'Paid' ? [{ method: paymentMethod, amount }] : [],
        status: paymentStatus,
        paymentDueDate: paymentStatus === 'Due' && paymentDueDate ? paymentDueDate : undefined,
        notes: transactionNotes,
    };
}

export interface BuildDeliveredJobParams {
    job: ServiceJob;
    firmId: string;
    chargeAmount: number;
    paymentMethod?: ServicePaymentMethod;
    paymentStatus?: ServicePaymentStatus;
    deliveredDate: string;
    transactionId?: string;
    sacCode?: string;
    loanerReturned?: boolean;
    notes?: string;
}

/**
 * Produce the updated ServiceJob record on delivery.
 * Preserves existing billing/delivery metadata if the job was already linked to a transaction.
 */
export function buildDeliveredServiceJob(params: BuildDeliveredJobParams): ServiceJob {
    const {
        job,
        firmId,
        chargeAmount,
        paymentMethod,
        paymentStatus,
        deliveredDate,
        transactionId,
        sacCode,
        loanerReturned,
        notes,
    } = params;

    const hasExistingTransaction = Boolean(job.transactionId);
    const amount = roundPaise(Math.max(0, Number(chargeAmount) || 0));

    return {
        ...job,
        status: ServiceJobStatus.DELIVERED,
        chargeAmount: hasExistingTransaction ? (job.chargeAmount ?? amount) : amount,
        firmId: hasExistingTransaction ? (job.firmId || firmId) : firmId,
        deliveredDate: hasExistingTransaction ? (job.deliveredDate || deliveredDate) : deliveredDate,
        paymentMethod: hasExistingTransaction
            ? job.paymentMethod
            : (amount > 0 && paymentStatus === 'Paid' ? paymentMethod : undefined),
        paymentStatus: hasExistingTransaction
            ? job.paymentStatus
            : (amount > 0 ? paymentStatus : undefined),
        transactionId: job.transactionId || transactionId,
        sacCode: hasExistingTransaction ? job.sacCode : (sacCode?.trim() || undefined),
        loanerStatus: loanerReturned ? 'Returned' : job.loanerStatus,
        notes: notes !== undefined ? notes : job.notes,
    };
}

/**
 * Determine whether a ServiceJob should contribute directly to customer
 * `totalSpent` and `loyaltyPoints` in CustomersPage.
 *
 * - Undelivered jobs (Pending, In Progress, Completed, etc.) contribute 0.
 * - Delivered jobs with a linked `transactionId` are already counted via
 *   `transactions`, so skip them here to prevent double counting.
 * - Legacy delivered jobs without a `transactionId` continue to be counted.
 */
export function shouldCountServiceJobInCustomerSpend(job: ServiceJob): boolean {
    return job.status === ServiceJobStatus.DELIVERED && !job.transactionId;
}
