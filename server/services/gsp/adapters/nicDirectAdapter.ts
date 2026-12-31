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

async function callNicEndpoint(
    ctx: GspRequestContext,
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
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                timeoutMs: ctx.timeoutMs,
            })
            : await secureGspRequest({
                url,
                method: 'POST',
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

        const rec = asRecord(res.bodyJson);
        if (rec.Status === 0 || rec.status === 0 || rec.Status === '0') {
            const normalized = normalize(res.status, rec, operation);
            throw new GspAdapterError(normalized, 422);
        }

        // NIC Direct wraps success fields under `Data` (object or JSON string)
        if (typeof rec.Data === 'string') {
            try {
                return asRecord(JSON.parse(rec.Data));
            } catch {
                return rec;
            }
        }
        if (rec.Data && typeof rec.Data === 'object') {
            return asRecord(rec.Data);
        }
        return rec;
    } catch (err) {
        if (err instanceof GspAdapterError) throw err;
        if (err instanceof UrlValidationError) {
            throw new GspAdapterError({
                code: 'SSRF_BLOCKED',
                message: err.message,
                provider: 'nic-direct',
                operation,
                timestamp: new Date().toISOString(),
            }, 400);
        }
        throw new GspAdapterError({
            code: 'GSP_NETWORK_ERROR',
            message: `Could not reach NIC IRP endpoint${err instanceof Error ? `: ${err.message}` : '.'}`,
            provider: 'nic-direct',
            operation,
            timestamp: new Date().toISOString(),
        }, 502);
    }
}

export const nicDirectGspAdapter: GspAdapter = {
    id: 'nic-direct',
    label: 'NIC Direct IRP (v1.03)',
    description: 'NIC E-Invoice Portal Direct API schema (/eicore/dec/v1.03/Invoice, Status/Data/ErrorDetails envelopes).',

    normalizeError(status: number, body: unknown, operation?: string): GspNormalizedError {
        return normalizeGspError('nic-direct', status, body, operation);
    },

    async generateEInvoice(ctx, transaction): Promise<GspGenerateEInvoiceResult> {
        const data = await callNicEndpoint(
            ctx,
            '/eicore/dec/v1.03/Invoice',
            { Version: '1.1', transaction },
            'generate_einvoice',
            this.normalizeError.bind(this)
        );
        const irn = String(data.Irn ?? data.irn ?? '');
        const ackNo = String(data.AckNo ?? data.ackNo ?? '');
        const ackDate = String(data.AckDt ?? data.ackDate ?? new Date().toISOString());

        if (!IRN_REGEX.test(irn)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'NIC IRP returned an invalid IRN format.',
                provider: 'nic-direct',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }
        if (!ACK_NO_REGEX.test(ackNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'NIC IRP returned an invalid Ack No format.',
                provider: 'nic-direct',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { irn, ackNo, ackDate };
    },

    async cancelEInvoice(ctx, input: GspCancelEInvoiceInput): Promise<GspCancelEInvoiceResult> {
        const data = await callNicEndpoint(
            ctx,
            '/eicore/dec/v1.03/Invoice/Cancel',
            {
                Irn: input.irn,
                CnlRsn: input.reasonCode,
                CnlRem: input.remarks,
            },
            'cancel_einvoice',
            this.normalizeError.bind(this)
        );
        return {
            irn: String(data.Irn ?? data.irn ?? input.irn),
            cancelDate: String(data.CancelDate ?? data.cancelDate ?? new Date().toISOString()),
        };
    },

    async generateEWayBill(ctx, transaction): Promise<GspGenerateEWayBillResult> {
        const data = await callNicEndpoint(
            ctx,
            '/eiewb/dec/v1.03/ewaybill',
            { transaction },
            'generate_ewaybill',
            this.normalizeError.bind(this)
        );
        const eWayBillNo = String(data.EwbNo ?? data.eWayBillNo ?? '');
        const eWayBillDate = String(data.EwbDt ?? data.eWayBillDate ?? new Date().toISOString());

        if (!EWAY_BILL_REGEX.test(eWayBillNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'NIC IRP returned an invalid E-Way Bill number.',
                provider: 'nic-direct',
                operation: 'generate_ewaybill',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { eWayBillNo, eWayBillDate };
    },

    async cancelEWayBill(ctx, input: GspCancelEWayBillInput): Promise<GspCancelEWayBillResult> {
        const data = await callNicEndpoint(
            ctx,
            '/eiewb/dec/v1.03/ewaybill/cancel',
            {
                ewbNo: Number(input.eWayBillNo) || input.eWayBillNo,
                cancelRsnCode: Number(input.reasonCode) || input.reasonCode,
                cancelRmrk: input.remarks,
            },
            'cancel_ewaybill',
            this.normalizeError.bind(this)
        );
        return {
            eWayBillNo: String(data.ewayBillNo ?? data.EwbNo ?? input.eWayBillNo),
            cancelDate: String(data.cancelDate ?? data.CancelDate ?? new Date().toISOString()),
        };
    },
};
