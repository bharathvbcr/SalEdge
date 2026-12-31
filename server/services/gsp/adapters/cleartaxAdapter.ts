import { normalizeGspError } from '../errorNormalizer.js';
import { validateGspUrlSyntax, UrlValidationError } from '../../../security/urlValidation.js';
import { secureGspRequest } from '../transport.js';
import {
    ACK_NO_REGEX,
    EWAY_BILL_REGEX,
    GspAdapter,
    GspAdapterError,
    GspCancelEInvoiceInput,
    GspCancelEInvoiceResult,
    GspCancelEWayBillInput,
    GspCancelEWayBillResult,
    GspGenerateEInvoiceResult,
    GspGenerateEWayBillResult,
    GspNormalizedError,
    GspRequestContext,
    IRN_REGEX,
} from '../types.js';

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

async function callClearTax(
    ctx: GspRequestContext,
    method: 'POST' | 'PUT',
    path: string,
    payload: unknown,
    operation: string,
    normalize: (status: number, body: unknown, op: string) => GspNormalizedError
): Promise<Record<string, unknown>> {
    const base = ctx.gspUrl.replace(/\/$/, '');
    const url = `${base}${path}`;
    const headers: Record<string, string> = {
        Authorization: `Bearer ${ctx.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
    };

    try {
        if (ctx.transport) {
            validateGspUrlSyntax(url);
        }
        const res = ctx.transport
            ? await ctx.transport({
                url,
                method,
                headers,
                body: JSON.stringify(payload),
                timeoutMs: ctx.timeoutMs,
            })
            : await secureGspRequest({
                url,
                method,
                headers,
                body: JSON.stringify(payload),
                timeoutMs: ctx.timeoutMs,
            });

        const parsed = res.bodyJson ?? res.bodyText;
        if (res.status < 200 || res.status >= 300) {
            const normalized = normalize(res.status, parsed, operation);
            const httpStatus = res.status >= 400 && res.status < 500 ? 422 : 502;
            throw new GspAdapterError(normalized, httpStatus);
        }

        // ClearTax frequently returns an array with one document response object
        const first = Array.isArray(res.bodyJson) ? res.bodyJson[0] : res.bodyJson;
        const rec = asRecord(first);
        const govt = asRecord(rec.govt_response);

        const failed =
            rec.document_status === 'IRN_FAILED' ||
            rec.document_status === 'FAILED' ||
            govt.Success === 'N' ||
            govt.Success === false ||
            govt.Success === 0;

        if (failed) {
            const normalized = normalize(res.status, rec, operation);
            throw new GspAdapterError(normalized, 422);
        }

        return Object.keys(govt).length > 0 ? govt : rec;
    } catch (err) {
        if (err instanceof GspAdapterError) throw err;
        if (err instanceof UrlValidationError) {
            throw new GspAdapterError({
                code: 'SSRF_BLOCKED',
                message: err.message,
                provider: 'cleartax',
                operation,
                timestamp: new Date().toISOString(),
            }, 400);
        }
        throw new GspAdapterError({
            code: 'GSP_NETWORK_ERROR',
            message: `Could not reach ClearTax GSP endpoint${err instanceof Error ? `: ${err.message}` : '.'}`,
            provider: 'cleartax',
            operation,
            timestamp: new Date().toISOString(),
        }, 502);
    }
}

export const cleartaxGspAdapter: GspAdapter = {
    id: 'cleartax',
    label: 'ClearTax GSP (v2)',
    description: 'ClearTax E-Invoicing REST API (/einv/v2/eInvoice/*, govt_response envelopes).',

    normalizeError(status: number, body: unknown, operation?: string): GspNormalizedError {
        return normalizeGspError('cleartax', status, body, operation);
    },

    async generateEInvoice(ctx, transaction): Promise<GspGenerateEInvoiceResult> {
        const data = await callClearTax(
            ctx,
            'PUT',
            '/einv/v2/eInvoice/generate',
            [{ transaction }],
            'generate_einvoice',
            this.normalizeError.bind(this)
        );
        const irn = String(data.Irn ?? data.irn ?? '');
        const ackNo = String(data.AckNo ?? data.ackNo ?? '');
        const ackDate = String(data.AckDt ?? data.ackDate ?? new Date().toISOString());

        if (!IRN_REGEX.test(irn)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'ClearTax returned an invalid IRN format.',
                provider: 'cleartax',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }
        if (!ACK_NO_REGEX.test(ackNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'ClearTax returned an invalid Ack No format.',
                provider: 'cleartax',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { irn, ackNo, ackDate };
    },

    async cancelEInvoice(ctx, input: GspCancelEInvoiceInput): Promise<GspCancelEInvoiceResult> {
        const data = await callClearTax(
            ctx,
            'PUT',
            '/einv/v2/eInvoice/cancel',
            [
                {
                    irn: input.irn,
                    CnlRsn: input.reasonCode,
                    CnlRem: input.remarks,
                },
            ],
            'cancel_einvoice',
            this.normalizeError.bind(this)
        );
        return {
            irn: String(data.Irn ?? data.irn ?? input.irn),
            cancelDate: String(data.CancelDate ?? data.cancelDate ?? new Date().toISOString()),
        };
    },

    async generateEWayBill(ctx, transaction): Promise<GspGenerateEWayBillResult> {
        const data = await callClearTax(
            ctx,
            'POST',
            '/einv/v2/eInvoice/ewaybill',
            [{ transaction }],
            'generate_ewaybill',
            this.normalizeError.bind(this)
        );
        const eWayBillNo = String(data.EwbNo ?? data.eWayBillNo ?? '');
        const eWayBillDate = String(data.EwbDt ?? data.eWayBillDate ?? new Date().toISOString());

        if (!EWAY_BILL_REGEX.test(eWayBillNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'ClearTax returned an invalid E-Way Bill number.',
                provider: 'cleartax',
                operation: 'generate_ewaybill',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { eWayBillNo, eWayBillDate };
    },

    async cancelEWayBill(ctx, input: GspCancelEWayBillInput): Promise<GspCancelEWayBillResult> {
        const data = await callClearTax(
            ctx,
            'POST',
            '/einv/v2/eInvoice/ewaybill/cancel',
            {
                ewbNo: input.eWayBillNo,
                cancelRsnCode: input.reasonCode,
                cancelRmrk: input.remarks,
            },
            'cancel_ewaybill',
            this.normalizeError.bind(this)
        );
        return {
            eWayBillNo: String(data.ewbNo ?? data.EwbNo ?? input.eWayBillNo),
            cancelDate: String(data.cancelDate ?? data.CancelDate ?? new Date().toISOString()),
        };
    },
};
