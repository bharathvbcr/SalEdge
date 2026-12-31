import { EInvoiceComplianceRecord, GspProviderId, Transaction } from '../types.ts';
import { api } from './api.ts';
import { isEInvoiceEligible, isEInvoiceRequired } from './gstCompliance.ts';
import { isNonSaleStatus } from './transactionStatus.ts';

export { isEInvoiceEligible };

const IRN_REGEX = /^[a-f0-9]{64}$/i;
const EWAY_BILL_REGEX = /^\d{12}$/;
const ACK_NO_REGEX = /^\d{1,15}$/;
const CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;

export const GSP_PROVIDER_PROFILES: ReadonlyArray<{
    id: GspProviderId;
    label: string;
    description: string;
}> = [
    {
        id: 'generic',
        label: 'Custom REST Gateway (Generic)',
        description: 'Standard SalEdge REST proxy (/einvoice/generate, /einvoice/cancel, /ewaybill/*).',
    },
    {
        id: 'nic-direct',
        label: 'NIC Direct IRP (v1.03)',
        description: 'NIC E-Invoice Portal Direct API schema (Status/Data/ErrorDetails envelopes).',
    },
    {
        id: 'cleartax',
        label: 'ClearTax GSP (v2)',
        description: 'ClearTax E-Invoicing REST API (/einv/v2/eInvoice/*, govt_response envelopes).',
    },
];

export const IRN_CANCEL_REASONS: ReadonlyArray<{ code: string; label: string }> = [
    { code: '1', label: '1 — Duplicate' },
    { code: '2', label: '2 — Data Entry Mistake' },
    { code: '3', label: '3 — Order Cancelled' },
    { code: '4', label: '4 — Others' },
];

export const EWAY_BILL_CANCEL_REASONS: ReadonlyArray<{ code: string; label: string }> = [
    { code: '1', label: '1 — Duplicate' },
    { code: '2', label: '2 — Order Cancelled' },
    { code: '3', label: '3 — Data Entry Mistake' },
    { code: '4', label: '4 — Others' },
];

export function getCancelReasonLabel(type: 'irn' | 'eway', code?: string | null): string {
    if (!code) return '';
    const list = type === 'irn' ? IRN_CANCEL_REASONS : EWAY_BILL_CANCEL_REASONS;
    return list.find(r => r.code === code)?.label ?? `Reason ${code}`;
}

export function getCancellationWindowStatus(
    issuedAtIso?: string | null,
    nowMs = Date.now()
): { canCancel: boolean; remainingMs: number; label: string } {
    if (!issuedAtIso) {
        return { canCancel: true, remainingMs: CANCEL_WINDOW_MS, label: 'Within 24h cancellation window' };
    }
    const issuedMs = Date.parse(issuedAtIso);
    if (Number.isNaN(issuedMs)) {
        return { canCancel: true, remainingMs: CANCEL_WINDOW_MS, label: 'Within 24h cancellation window' };
    }
    const remainingMs = issuedMs + CANCEL_WINDOW_MS - nowMs;
    if (remainingMs <= 0) {
        return { canCancel: false, remainingMs: 0, label: '24h cancellation window expired' };
    }
    const totalMinutes = Math.ceil(remainingMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return {
        canCancel: true,
        remainingMs,
        label: `${hours}h ${minutes}m left to cancel`,
    };
}

export function isValidIrn(irn: string): boolean {
    return IRN_REGEX.test(irn);
}

export function isValidEWayBillNo(no: string): boolean {
    return EWAY_BILL_REGEX.test(no);
}

export function isValidAckNo(no: string): boolean {
    return ACK_NO_REGEX.test(no);
}

function generateHash(input: string): string {
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
        const char = input.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    const base = Math.abs(hash).toString(16).padStart(16, '0');
    const seed = `${input}-${Date.now()}`;
    let result = '';
    for (let i = 0; i < 64; i++) {
        const idx = (seed.charCodeAt(i % seed.length) + i + parseInt(base[i % base.length], 16)) % 16;
        result += idx.toString(16);
    }
    return result;
}

export type EInvoiceMode = 'mock' | 'live';

export type EInvoiceGenerateResult = {
    irn: string;
    ackNo: string;
    ackDate: string;
    /** 'MockGenerated' marks locally-fabricated identifiers that were never filed with the IRP. */
    status: 'Generated' | 'MockGenerated';
    record?: EInvoiceComplianceRecord;
};

export type EWayBillGenerateResult = {
    eWayBillNo: string;
    eWayBillDate: string;
    status: 'Generated' | 'MockGenerated';
    record?: EInvoiceComplianceRecord;
};

export type EInvoiceCancelResult = {
    irn: string;
    cancelDate: string;
    status: 'Cancelled';
    record?: EInvoiceComplianceRecord;
};

export type EWayBillCancelResult = {
    eWayBillNo: string;
    cancelDate: string;
    status: 'Cancelled';
    record?: EInvoiceComplianceRecord;
};

/**
 * Generate an IRN. In 'live' mode the request is proxied through the app's own
 * server (which holds the GSP credentials) and ANY failure throws loudly —
 * a failed GSP call must never silently degrade to fabricated legal
 * documents. Mock mode returns distinctly-marked sandbox data.
 */
export async function generateEInvoice(
    transaction: Transaction,
    mode: EInvoiceMode = 'mock',
    provider?: GspProviderId
): Promise<EInvoiceGenerateResult> {
    if (!isEInvoiceEligible(transaction)) {
        throw new Error('E-Invoice (IRN) is not applicable for Composition scheme supplies, B2C invoices, or non-sale/return documents.');
    }

    if (mode === 'live') {
        const result = await api.generateEInvoiceProxy(transaction, provider);
        if (!isValidIrn(result.irn)) throw new Error('GSP returned invalid IRN format');
        if (!isValidAckNo(String(result.ackNo))) throw new Error('GSP returned invalid Ack No format');
        return {
            irn: result.irn,
            ackNo: String(result.ackNo),
            ackDate: result.ackDate,
            status: 'Generated',
            record: result.record,
        };
    }

    // Explicit mock/sandbox path — clearly flagged, never mixed with real filings.
    await new Promise(r => setTimeout(r, 400));

    const irn = generateHash(`${transaction.id}-${transaction.invoiceNumber || ''}-${transaction.total}`);
    const ackNo = String(Date.now()).slice(-12);
    const ackDate = new Date().toISOString();

    if (!isValidIrn(irn)) throw new Error('Generated IRN failed validation');
    if (!isValidAckNo(ackNo)) throw new Error('Generated Ack No failed validation');

    return { irn, ackNo, ackDate, status: 'MockGenerated' };
}

/**
 * Cancel an IRN within 24 hours with mandatory NIC reason code and remarks.
 */
export async function cancelEInvoice(
    params: {
        transactionId: string;
        irn: string;
        ackDate?: string | null;
        reasonCode: string;
        remarks: string;
    },
    mode: EInvoiceMode = 'mock',
    provider?: GspProviderId
): Promise<EInvoiceCancelResult> {
    if (!params.reasonCode.trim()) throw new Error('Cancellation reason code is required.');
    if (!params.remarks.trim()) throw new Error('Cancellation remarks are required.');

    const windowStatus = getCancellationWindowStatus(params.ackDate);
    if (!windowStatus.canCancel) {
        throw new Error('IRN can only be cancelled within 24 hours of generation.');
    }

    if (mode === 'live') {
        const result = await api.cancelEInvoiceProxy({
            transactionId: params.transactionId,
            irn: params.irn,
            ackDate: params.ackDate ?? undefined,
            reasonCode: params.reasonCode,
            remarks: params.remarks.trim(),
            provider,
        });
        return {
            irn: result.irn,
            cancelDate: result.cancelDate,
            status: 'Cancelled',
            record: result.record,
        };
    }

    await new Promise(r => setTimeout(r, 250));
    return {
        irn: params.irn,
        cancelDate: new Date().toISOString(),
        status: 'Cancelled',
    };
}

/**
 * Generate an E-Way Bill. Same contract as generateEInvoice: live mode fails
 * loudly through the server proxy; mock mode is explicitly requested.
 */
export async function generateEWayBill(
    transaction: Transaction,
    mode: EInvoiceMode = 'mock',
    provider?: GspProviderId
): Promise<EWayBillGenerateResult> {
    if (mode === 'live') {
        const result = await api.generateEWayBillProxy(transaction, provider);
        if (!isValidEWayBillNo(String(result.eWayBillNo))) throw new Error('GSP returned invalid E-Way Bill No');
        return {
            eWayBillNo: String(result.eWayBillNo),
            eWayBillDate: result.eWayBillDate,
            status: 'Generated',
            record: result.record,
        };
    }

    await new Promise(r => setTimeout(r, 300));

    const eWayBillNo = String(100000000000 + (Date.now() % 900000000000)).slice(0, 12);
    const eWayBillDate = new Date().toISOString();

    if (!isValidEWayBillNo(eWayBillNo)) throw new Error('Generated E-Way Bill No failed validation');

    return { eWayBillNo, eWayBillDate, status: 'MockGenerated' };
}

/**
 * Cancel an E-Way Bill within 24 hours with mandatory reason code and remarks.
 */
export async function cancelEWayBill(
    params: {
        transactionId: string;
        eWayBillNo: string;
        eWayBillDate?: string | null;
        reasonCode: string;
        remarks: string;
    },
    mode: EInvoiceMode = 'mock',
    provider?: GspProviderId
): Promise<EWayBillCancelResult> {
    if (!params.reasonCode.trim()) throw new Error('Cancellation reason code is required.');
    if (!params.remarks.trim()) throw new Error('Cancellation remarks are required.');

    const windowStatus = getCancellationWindowStatus(params.eWayBillDate);
    if (!windowStatus.canCancel) {
        throw new Error('E-Way Bill can only be cancelled within 24 hours of generation.');
    }

    if (mode === 'live') {
        const result = await api.cancelEWayBillProxy({
            transactionId: params.transactionId,
            eWayBillNo: params.eWayBillNo,
            eWayBillDate: params.eWayBillDate ?? undefined,
            reasonCode: params.reasonCode,
            remarks: params.remarks.trim(),
            provider,
        });
        return {
            eWayBillNo: result.eWayBillNo,
            cancelDate: result.cancelDate,
            status: 'Cancelled',
            record: result.record,
        };
    }

    await new Promise(r => setTimeout(r, 200));
    return {
        eWayBillNo: params.eWayBillNo,
        cancelDate: new Date().toISOString(),
        status: 'Cancelled',
    };
}

/**
 * The e-invoicing mandate applies by aggregate annual TURNOVER (configured per
 * firm in Settings), not per-invoice value — so any eligible B2B invoice or
 * credit note from a mandate-covered firm needs an IRN.
 */
export function requiresEInvoice(transaction: Transaction, mandateApplied = false): boolean {
    return isEInvoiceRequired(transaction, mandateApplied);
}

/**
 * E-Way Bills apply to non-quotation Sale/Return goods movements when
 * consignment value is at least ₹50,000 or the movement is interstate.
 */
export function requiresEWayBill(transaction: Transaction): boolean {
    if (isNonSaleStatus(transaction.status)) return false;
    if (transaction.type !== 'Sale' && transaction.type !== 'Return') return false;
    return Math.abs(transaction.total) >= 50000 || Boolean(transaction.isInterstate);
}
