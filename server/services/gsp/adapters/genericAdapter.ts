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

async function postJson(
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
        if (rec.status === 0 || rec.Status === 0 || rec.success === false) {
            const normalized = normalize(res.status, rec, operation);
            throw new GspAdapterError(normalized, 422);
        }

        return rec;
    } catch (err) {
        if (err instanceof GspAdapterError) throw err;
        if (err instanceof UrlValidationError) {
            throw new GspAdapterError(
                {
                    code: 'SSRF_BLOCKED',
                    message: err.message,
                    provider: ctx.provider,
                    operation,
                    timestamp: new Date().toISOString(),
                },
                400
            );
        }
        throw new GspAdapterError(
            {
                code: 'GSP_NETWORK_ERROR',
                message: `Could not reach the GSP endpoint${err instanceof Error ? `: ${err.message}` : '.'}`,
                provider: ctx.provider,
                operation,
                timestamp: new Date().toISOString(),
            },
            502
        );
    }
}

export const genericGspAdapter: GspAdapter = {
    id: 'generic',
    label: 'Custom REST Gateway (Generic)',
    description: 'Standard SalEdge REST proxy format (/einvoice/generate, /einvoice/cancel, /ewaybill/generate, /ewaybill/cancel).',

    normalizeError(status: number, body: unknown, operation?: string): GspNormalizedError {
        return normalizeGspError('generic', status, body, operation);
    },

    async generateEInvoice(ctx, transaction): Promise<GspGenerateEInvoiceResult> {
        const data = await postJson(ctx, '/einvoice/generate', { transaction }, 'generate_einvoice', this.normalizeError.bind(this));
        const irn = String(data.irn ?? data.Irn ?? '');
        const ackNo = String(data.ackNo ?? data.AckNo ?? '');
        const ackDate = String(data.ackDate ?? data.AckDt ?? new Date().toISOString());

        if (!IRN_REGEX.test(irn)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'GSP returned an invalid IRN format.',
                provider: 'generic',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }
        if (!ACK_NO_REGEX.test(ackNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'GSP returned an invalid Ack No format.',
                provider: 'generic',
                operation: 'generate_einvoice',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { irn, ackNo, ackDate };
    },

    async cancelEInvoice(ctx, input: GspCancelEInvoiceInput): Promise<GspCancelEInvoiceResult> {
        const data = await postJson(
            ctx,
            '/einvoice/cancel',
            {
                transactionId: input.transactionId,
                irn: input.irn,
                cancelReason: input.reasonCode,
                cancelRemarks: input.remarks,
            },
            'cancel_einvoice',
            this.normalizeError.bind(this)
        );
        return {
            irn: String(data.irn ?? data.Irn ?? input.irn),
            cancelDate: String(data.cancelDate ?? data.CancelDate ?? new Date().toISOString()),
        };
    },

    async generateEWayBill(ctx, transaction): Promise<GspGenerateEWayBillResult> {
        const data = await postJson(ctx, '/ewaybill/generate', { transaction }, 'generate_ewaybill', this.normalizeError.bind(this));
        const eWayBillNo = String(data.eWayBillNo ?? data.EwbNo ?? '');
        const eWayBillDate = String(data.eWayBillDate ?? data.EwbDt ?? new Date().toISOString());

        if (!EWAY_BILL_REGEX.test(eWayBillNo)) {
            throw new GspAdapterError({
                code: 'INVALID_RESPONSE',
                message: 'GSP returned an invalid E-Way Bill number.',
                provider: 'generic',
                operation: 'generate_ewaybill',
                timestamp: new Date().toISOString(),
            }, 502);
        }

        return { eWayBillNo, eWayBillDate };
    },

    async cancelEWayBill(ctx, input: GspCancelEWayBillInput): Promise<GspCancelEWayBillResult> {
        const data = await postJson(
            ctx,
            '/ewaybill/cancel',
            {
                transactionId: input.transactionId,
                eWayBillNo: input.eWayBillNo,
                cancelReason: input.reasonCode,
                cancelRemarks: input.remarks,
            },
            'cancel_ewaybill',
            this.normalizeError.bind(this)
        );
        return {
            eWayBillNo: String(data.eWayBillNo ?? data.ewbNo ?? input.eWayBillNo),
            cancelDate: String(data.cancelDate ?? data.CancelDate ?? new Date().toISOString()),
        };
    },
};
