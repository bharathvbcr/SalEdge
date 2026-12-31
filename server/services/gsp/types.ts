export type GspProviderId = 'generic' | 'nic-direct' | 'cleartax';

export interface GspProviderInfo {
    id: GspProviderId;
    label: string;
    description: string;
}

export interface GspNormalizedError {
    code: string;
    message: string;
    httpStatus?: number;
    provider: GspProviderId;
    operation?: string;
    details?: Array<{ code: string; message: string }>;
    timestamp: string;
}

export class GspAdapterError extends Error {
    readonly normalized: GspNormalizedError;
    readonly httpStatus: number;

    constructor(normalized: GspNormalizedError, httpStatus = 422) {
        super(normalized.message);
        this.name = 'GspAdapterError';
        this.normalized = normalized;
        this.httpStatus = httpStatus;
    }
}

export interface GspTransportResponse {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    bodyText: string;
    bodyJson: unknown;
}

export type GspTransportFn = (request: {
    url: string;
    method: 'POST' | 'PUT' | 'GET';
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
}) => Promise<GspTransportResponse>;

export interface GspRequestContext {
    gspUrl: string;
    apiKey: string;
    provider: GspProviderId;
    timeoutMs?: number;
    /** Optional transport override for unit/integration testing. */
    transport?: GspTransportFn;
}

export interface GspGenerateEInvoiceResult {
    irn: string;
    ackNo: string;
    ackDate: string;
}

export interface GspCancelEInvoiceInput {
    transactionId: string;
    irn: string;
    reasonCode: string;
    remarks: string;
}

export interface GspCancelEInvoiceResult {
    irn: string;
    cancelDate: string;
}

export interface GspGenerateEWayBillResult {
    eWayBillNo: string;
    eWayBillDate: string;
}

export interface GspCancelEWayBillInput {
    transactionId: string;
    eWayBillNo: string;
    reasonCode: string;
    remarks: string;
}

export interface GspCancelEWayBillResult {
    eWayBillNo: string;
    cancelDate: string;
}

export interface GspAdapter {
    readonly id: GspProviderId;
    readonly label: string;
    readonly description: string;
    generateEInvoice(ctx: GspRequestContext, transaction: Record<string, unknown>): Promise<GspGenerateEInvoiceResult>;
    cancelEInvoice(ctx: GspRequestContext, input: GspCancelEInvoiceInput): Promise<GspCancelEInvoiceResult>;
    generateEWayBill(ctx: GspRequestContext, transaction: Record<string, unknown>): Promise<GspGenerateEWayBillResult>;
    cancelEWayBill(ctx: GspRequestContext, input: GspCancelEWayBillInput): Promise<GspCancelEWayBillResult>;
    normalizeError(status: number, body: unknown, operation?: string): GspNormalizedError;
}

export const IRN_REGEX = /^[a-f0-9]{64}$/i;
export const EWAY_BILL_REGEX = /^\d{12}$/;
export const ACK_NO_REGEX = /^\d{1,15}$/;

export const VALID_IRN_CANCEL_REASON_CODES = new Set(['1', '2', '3', '4']);
export const VALID_EWAY_CANCEL_REASON_CODES = new Set(['1', '2', '3', '4']);
