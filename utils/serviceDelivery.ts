import { Firm, PaymentMethod, PaymentVoucher, ServiceJob, ServiceJobStatus, StandbyBatteryCondition, StandbyLoanerAssignment, Transaction } from '../types.ts';
import {
    COMMON_HSN_CODES,
    getGstRateForHsn,
    getStateCodeFromGSTIN,
    roundPaise,
    splitTaxAmount,
} from '../indianGST.ts';
import { backfillTransactionTaxLines } from './gstBackfill.ts';
import { extractGstFromFinal } from './salePricing.ts';
import { calculateStandbySettlement } from './standbyPool.ts';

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
    /** Standby deposit held for this charge; it pays the invoice first. */
    depositApplied?: { amount: number; method: PaymentMethod };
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

interface ServiceSaleLine {
    id: string;
    name: string;
    amount: number;
    sacCode?: string;
    /** Compensation (damage, forfeited deposit) is billed without GST. */
    taxable: boolean;
}

interface ServiceSaleInput {
    job: ServiceJob;
    firm: Firm;
    lines: ServiceSaleLine[];
    payments: Transaction['payments'];
    date: string;
    paymentDueDate?: string;
    notes: string;
}

/** Custom-item Sale (no stock, no warranty logs, zero COGS) with per-line GST persisted. */
function buildServiceSale({ job, firm, lines, payments, date, paymentDueDate, notes }: ServiceSaleInput): Omit<Transaction, 'id'> {
    const taxRegime = firm.financials.taxRegime;
    const taxed = lines.map(line => ({
        line,
        tax: line.taxable
            ? computeServiceTaxBreakdown(line.amount, firm, line.sacCode)
            : { gstRate: 0, taxAmount: 0, cgst: 0, sgst: 0 },
    }));
    const sum = (pick: (entry: typeof taxed[number]) => number) => roundPaise(taxed.reduce((acc, entry) => acc + pick(entry), 0));
    const total = sum(entry => entry.line.amount);
    const paid = roundPaise(payments.reduce((acc, p) => acc + p.amount, 0));
    const status: ServicePaymentStatus = paid >= total ? 'Paid' : 'Due';

    const draft: Transaction = {
        id: '',
        firmId: firm.id,
        type: 'Sale',
        date,
        customerName: job.customerName?.trim() || 'Walk-in',
        customerPhone: job.customerPhone?.trim() || '',
        vehicleNumber: job.vehicleDetails?.trim() || undefined,
        saleCategory: 'Service',
        placeOfSupply: getStateCodeFromGSTIN(firm.shopDetails.gstin || '') || undefined,
        isInterstate: false,
        items: taxed.map(({ line, tax }) => ({
            id: line.id,
            name: line.name,
            quantity: 1,
            price: line.amount,
            purchasePrice: 0,
            isCustom: true,
            discount: { type: 'fixed', value: 0 },
            hsnCode: line.sacCode,
            gstRate: tax.gstRate,
        })),
        subtotal: total,
        discount: { type: 'fixed', value: 0 },
        taxRegime,
        priceIncludesTax: true,
        taxAmount: sum(entry => entry.tax.taxAmount),
        totalCgst: sum(entry => entry.tax.cgst),
        totalSgst: sum(entry => entry.tax.sgst),
        totalIgst: 0,
        total,
        payments,
        status,
        paymentDueDate: status === 'Due' && paymentDueDate ? paymentDueDate : undefined,
        notes,
    };
    const { id: _id, ...sale } = backfillTransactionTaxLines(draft, [], [firm]);
    return sale;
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
    const { job, firm, paymentMethod, paymentStatus, paymentDueDate, sacCode, deliveredDate, notes } = input;

    // Duplicate posting guard
    if (job.transactionId) {
        return null;
    }

    const amount = roundPaise(Number(input.chargeAmount) || 0);
    // Zero-charge warranty / courtesy delivery guardrail
    if (!Number.isFinite(amount) || amount <= 0) {
        return null;
    }

    const issue = job.issueDescription?.trim();
    const trimmedNotes = notes?.trim();
    const fromDeposit = roundPaise(Math.min(amount, Math.max(0, input.depositApplied?.amount ?? 0)));
    const balance = roundPaise(amount - fromDeposit);
    const payments: Transaction['payments'] = [];
    if (fromDeposit > 0) payments.push({ method: toInvoiceMethod(input.depositApplied!.method), amount: fromDeposit });
    if (balance > 0 && paymentStatus === 'Paid') payments.push({ method: paymentMethod, amount: balance });

    return buildServiceSale({
        job,
        firm,
        lines: [{
            id: `SVC-${job.id}`,
            name: issue ? `Service: ${issue}` : `Charging / Service (${job.id})`,
            amount,
            sacCode: sacCode?.trim() || undefined,
            taxable: true,
        }],
        payments,
        date: deliveredDate || new Date().toISOString(),
        paymentDueDate,
        notes: trimmedNotes ? `Service Job ${job.id} — ${trimmedNotes}` : `Service Job ${job.id}`,
    });
}

/** Invoice payments have no 'Bank Transfer'; UPI is the bank-side equivalent. */
export function toInvoiceMethod(method: PaymentMethod): ServicePaymentMethod {
    return method === 'Bank Transfer' ? 'UPI' : method;
}

/** Deposit promised to the service charge but not yet consumed by an invoice. */
export function getHeldServiceDeposit(job: ServiceJob): number {
    const loaner = job.standbyLoaner;
    if (!loaner || loaner.depositAppliedTransactionId) return 0;
    return roundPaise(Math.max(0, loaner.depositAppliedToService ?? 0));
}

function buildDepositVoucher(
    job: ServiceJob,
    loaner: StandbyLoanerAssignment,
    fields: Pick<PaymentVoucher, 'id' | 'date' | 'firmId' | 'amount' | 'method'> & { appliedToTransactionId?: string }
): PaymentVoucher {
    const applied = Boolean(fields.appliedToTransactionId);
    return {
        ...fields,
        type: 'Payment',
        partyType: 'Customer',
        partyId: `${job.customerName.toLowerCase().trim()}|${job.customerPhone.trim()}`,
        partyName: job.customerName,
        referenceNumber: `${job.id} / ${loaner.serialNumber}`,
        notes: `Standby deposit ${applied ? `applied to invoice ${fields.appliedToTransactionId}` : 'refund'} (${loaner.label} — SN: ${loaner.serialNumber})`,
        serviceJobId: job.id,
        voucherCategory: applied ? 'StandbyDepositApplied' : 'StandbyDepositRefund',
    };
}

interface PostingContext {
    /** Firm whose books hold the deposit. */
    depositFirmId: string;
    nowIso: string;
    newVoucherId: () => string;
    /** Records the invoice and returns its id. */
    postTransaction: (transaction: Omit<Transaction, 'id'>) => string;
}

export interface StandbySettlementRequest {
    returnCondition: StandbyBatteryCondition;
    rentalFeeCharged: number;
    damageDeduction: number;
    applyDepositToService: boolean;
    forfeitDeposit: boolean;
    refundPaymentMethod: PaymentMethod;
    /** How rental/damage beyond the deposit is collected. */
    balancePaymentMethod?: ServicePaymentMethod | 'Due';
    forfeitureReason?: string;
}

/**
 * Close out a returned (or forfeited) standby unit.
 *
 * The deposit is a liability until here. Whatever the shop keeps becomes income
 * through one invoice, and an equal deposit release voucher stops the cash being
 * counted twice. Deposit promised to the service charge stays held until delivery.
 */
export function settleStandbyLoaner(
    params: { job: ServiceJob; loaner: StandbyLoanerAssignment; firm: Firm; request: StandbySettlementRequest } & PostingContext
): { loaner: StandbyLoanerAssignment; vouchers: PaymentVoucher[] } {
    const { job, loaner, firm, request, depositFirmId, nowIso, newVoucherId, postTransaction } = params;
    const settlement = calculateStandbySettlement({
        depositAmount: loaner.depositAmount,
        serviceCharge: job.chargeAmount ?? 0,
        rentalFee: request.rentalFeeCharged,
        damageDeduction: request.damageDeduction,
        applyDepositToService: request.applyDepositToService && !job.transactionId,
        forfeitDeposit: request.forfeitDeposit,
    });

    const unit = `${loaner.label} — SN: ${loaner.serialNumber}`;
    const lines: ServiceSaleLine[] = [
        { id: `SBR-${job.id}`, name: `Standby battery rental (${unit})`, amount: settlement.rentalFeeCharged, sacCode: DEFAULT_SERVICE_SAC, taxable: true },
        { id: `SBD-${job.id}`, name: `Standby battery damage (${unit})`, amount: settlement.damageDeduction, taxable: false },
        { id: `SBF-${job.id}`, name: `Forfeited standby deposit (${unit})`, amount: settlement.forfeitedAmount, taxable: false },
    ].filter(line => line.amount > 0);

    const vouchers: PaymentVoucher[] = [];
    const depositMethod = toInvoiceMethod(loaner.depositPaymentMethod);
    let chargesTransactionId: string | undefined;
    if (lines.length > 0) {
        const total = roundPaise(lines.reduce((acc, line) => acc + line.amount, 0));
        const fromDeposit = roundPaise(total - settlement.standbyBalanceDue);
        const balanceMethod = request.balancePaymentMethod ?? 'Cash';
        const payments: Transaction['payments'] = [];
        if (fromDeposit > 0) payments.push({ method: depositMethod, amount: fromDeposit });
        if (settlement.standbyBalanceDue > 0 && balanceMethod !== 'Due') {
            payments.push({ method: balanceMethod, amount: settlement.standbyBalanceDue });
        }
        chargesTransactionId = postTransaction(buildServiceSale({
            job,
            firm,
            lines,
            payments,
            date: nowIso,
            notes: `Standby settlement for Service Job ${job.id}`,
        }));
        if (fromDeposit > 0) {
            vouchers.push(buildDepositVoucher(job, loaner, {
                id: newVoucherId(), date: nowIso, firmId: depositFirmId, amount: fromDeposit, method: depositMethod, appliedToTransactionId: chargesTransactionId,
            }));
        }
    }

    let depositRefundVoucherId: string | undefined;
    if (settlement.depositRefundedAmount > 0) {
        depositRefundVoucherId = newVoucherId();
        vouchers.push(buildDepositVoucher(job, loaner, {
            id: depositRefundVoucherId, date: nowIso, firmId: depositFirmId, amount: settlement.depositRefundedAmount, method: request.refundPaymentMethod,
        }));
    }

    return {
        vouchers,
        loaner: {
            ...loaner,
            returnedDate: nowIso,
            returnCondition: request.returnCondition,
            depositStatus: request.forfeitDeposit ? 'Forfeited' : 'Refunded',
            depositRefundVoucherId,
            rentalFeeCharged: settlement.rentalFeeCharged,
            damageDeduction: settlement.damageDeduction,
            depositRefundedAmount: settlement.depositRefundedAmount,
            depositAppliedToService: settlement.depositAppliedToService,
            chargesTransactionId,
            refundPaymentMethod: request.forfeitDeposit ? undefined : request.refundPaymentMethod,
            forfeitureReason: request.forfeitDeposit ? (request.forfeitureReason?.trim() || 'Deposit forfeited') : undefined,
        },
    };
}

export interface ServiceDeliveryConfirmation {
    chargeAmount: number;
    firmId: string;
    paymentMethod: ServicePaymentMethod;
    paymentStatus: ServicePaymentStatus;
    paymentDueDate?: string;
    sacCode?: string;
    loanerReturned?: boolean;
}

/**
 * Bill and deliver a job: posts at most one invoice, consumes the deposit held
 * for the service charge, and refunds any part the final charge does not need.
 */
export function settleServiceDelivery(
    params: { job: ServiceJob; firm: Firm; confirmation: ServiceDeliveryConfirmation } & PostingContext
): { job: ServiceJob; vouchers: PaymentVoucher[] } {
    const { job, firm, confirmation, depositFirmId, nowIso, newVoucherId, postTransaction } = params;
    if (job.transactionId) {
        return {
            job: buildDeliveredServiceJob({ job, firmId: firm.id, chargeAmount: job.chargeAmount ?? 0, deliveredDate: nowIso, loanerReturned: confirmation.loanerReturned }),
            vouchers: [],
        };
    }

    const held = getHeldServiceDeposit(job);
    const amount = roundPaise(Math.max(0, Number(confirmation.chargeAmount) || 0));
    const applied = roundPaise(Math.min(held, amount));
    const excess = roundPaise(held - applied);
    const loaner = job.standbyLoaner;

    const invoice = buildServiceTransaction({
        job,
        firm,
        chargeAmount: amount,
        paymentMethod: confirmation.paymentMethod,
        paymentStatus: confirmation.paymentStatus,
        paymentDueDate: confirmation.paymentDueDate,
        sacCode: confirmation.sacCode,
        deliveredDate: nowIso,
        notes: job.notes,
        depositApplied: applied > 0 && loaner ? { amount: applied, method: loaner.depositPaymentMethod } : undefined,
    });
    const transactionId = invoice ? postTransaction(invoice) : undefined;
    const collected = roundPaise(amount - applied) > 0 && confirmation.paymentStatus === 'Paid';

    const delivered = buildDeliveredServiceJob({
        job,
        firmId: firm.id,
        chargeAmount: amount,
        paymentMethod: confirmation.paymentMethod,
        paymentStatus: invoice?.status === 'Due' ? 'Due' : 'Paid',
        deliveredDate: nowIso,
        transactionId,
        sacCode: confirmation.sacCode,
        loanerReturned: confirmation.loanerReturned,
    });
    if (!collected) delivered.paymentMethod = undefined;

    const vouchers: PaymentVoucher[] = [];
    if (loaner && held > 0) {
        const updatedLoaner: StandbyLoanerAssignment = { ...loaner, depositAppliedToService: applied };
        if (applied > 0 && transactionId) {
            updatedLoaner.depositAppliedTransactionId = transactionId;
            vouchers.push(buildDepositVoucher(job, loaner, {
                id: newVoucherId(), date: nowIso, firmId: depositFirmId, amount: applied, method: toInvoiceMethod(loaner.depositPaymentMethod), appliedToTransactionId: transactionId,
            }));
        }
        if (excess > 0) {
            const method = loaner.refundPaymentMethod ?? loaner.depositPaymentMethod;
            const id = newVoucherId();
            vouchers.push(buildDepositVoucher(job, loaner, { id, date: nowIso, firmId: depositFirmId, amount: excess, method }));
            updatedLoaner.depositRefundedAmount = roundPaise((loaner.depositRefundedAmount ?? 0) + excess);
            updatedLoaner.depositRefundVoucherId = loaner.depositRefundVoucherId ?? id;
            updatedLoaner.refundPaymentMethod = method;
        }
        delivered.standbyLoaner = updatedLoaner;
    }
    return { job: delivered, vouchers };
}

/**
 * Apply an edited copy of a job over the stored one. Billing and deposit fields
 * only move through delivery and settlement, so a form opened before either
 * can never restore old money state or unlink an invoice.
 */
export function mergeServiceJobUpdate(stored: ServiceJob, edited: ServiceJob): ServiceJob {
    const merged: ServiceJob = {
        ...edited,
        firmId: stored.firmId,
        deliveredDate: stored.deliveredDate,
        paymentMethod: stored.paymentMethod,
        paymentStatus: stored.paymentStatus,
        transactionId: stored.transactionId,
        sacCode: stored.sacCode,
        standbyLoaner: stored.standbyLoaner,
    };
    if (stored.transactionId) merged.chargeAmount = stored.chargeAmount;
    if (stored.standbyLoaner) {
        merged.loanerItemDetails = stored.loanerItemDetails;
        merged.loanerStatus = stored.loanerStatus;
        if (edited.standbyLoaner && !stored.standbyLoaner.returnedDate) {
            merged.standbyLoaner = {
                ...stored.standbyLoaner,
                expectedReturnDate: edited.standbyLoaner.expectedReturnDate,
                dailyRentalRate: edited.standbyLoaner.dailyRentalRate,
            };
        }
    }
    return merged;
}

/** The invoice is gone: return its job to Completed so it can be billed again. */
export function unlinkDeletedServiceInvoice(job: ServiceJob, transactionId: string): ServiceJob {
    if (job.transactionId !== transactionId) return job;
    return {
        ...job,
        status: job.status === ServiceJobStatus.DELIVERED ? ServiceJobStatus.COMPLETED : job.status,
        transactionId: undefined,
        deliveredDate: undefined,
        paymentMethod: undefined,
        paymentStatus: undefined,
        standbyLoaner: job.standbyLoaner?.depositAppliedTransactionId === transactionId
            ? { ...job.standbyLoaner, depositAppliedTransactionId: undefined }
            : job.standbyLoaner,
    };
}

/** Keep a billed job's charge and payment state in step with its edited invoice. */
export function syncServiceJobWithInvoice(job: ServiceJob, invoice: Transaction): ServiceJob {
    if (job.transactionId !== invoice.id) return job;
    return {
        ...job,
        firmId: invoice.firmId,
        chargeAmount: invoice.total,
        paymentStatus: invoice.status === 'Due' ? 'Due' : 'Paid',
        paymentMethod: invoice.status === 'Due' ? undefined : (job.paymentMethod ?? invoice.payments[0]?.method),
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
