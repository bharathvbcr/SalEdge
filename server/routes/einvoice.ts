import { Request, Response } from 'express';
import {
    getData,
    getEInvoiceRecord,
    upsertEInvoiceRecordWithAudit,
    type AuditEntryInput,
    type DbEInvoiceRecord,
    type EInvoiceErrorRecord,
} from '../db.js';
import { getSecret } from './secrets.js';
import {
    getGspAdapter,
    isValidGspProvider,
    GspAdapterError,
    IRN_REGEX,
    EWAY_BILL_REGEX,
    VALID_IRN_CANCEL_REASON_CODES,
    VALID_EWAY_CANCEL_REASON_CODES,
    type GspNormalizedError,
    type GspProviderId,
    type GspTransportFn,
} from '../services/gsp/index.js';
import { isEInvoiceEligible } from '../../utils/gstCompliance.js';
import type { Transaction } from '../../types.js';

const CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;

let transportOverrideForTest: GspTransportFn | undefined;
export function setGspTransportForTest(transport?: GspTransportFn): void {
    transportOverrideForTest = transport;
}

export interface SerializedEInvoiceRecord {
    transactionId: string;
    irn: string | null;
    ackNo: string | null;
    ackDate: string | null;
    eInvoiceStatus: string;
    eWayBillNo: string | null;
    eWayBillDate: string | null;
    eWayBillStatus: string;
    cancelReasonCode: string | null;
    cancelRemarks: string | null;
    cancelledAt: string | null;
    eWayCancelReasonCode: string | null;
    eWayCancelRemarks: string | null;
    eWayCancelledAt: string | null;
    gspProvider: string | null;
    lastError: EInvoiceErrorRecord | null;
    errorHistory: EInvoiceErrorRecord[];
    createdAt: string;
    updatedAt: string;
}

export function serializeEInvoiceRecord(row: DbEInvoiceRecord): SerializedEInvoiceRecord {
    let lastError: EInvoiceErrorRecord | null = null;
    if (row.last_error_details) {
        try {
            lastError = JSON.parse(row.last_error_details) as EInvoiceErrorRecord;
        } catch {
            if (row.last_error_code || row.last_error_message) {
                lastError = {
                    code: row.last_error_code ?? 'GSP_ERROR',
                    message: row.last_error_message ?? 'Unknown GSP error',
                    timestamp: row.last_error_at ?? row.updated_at,
                };
            }
        }
    } else if (row.last_error_code || row.last_error_message) {
        lastError = {
            code: row.last_error_code ?? 'GSP_ERROR',
            message: row.last_error_message ?? 'Unknown GSP error',
            timestamp: row.last_error_at ?? row.updated_at,
        };
    }

    let errorHistory: EInvoiceErrorRecord[] = [];
    if (row.error_history) {
        try {
            const parsed = JSON.parse(row.error_history);
            if (Array.isArray(parsed)) errorHistory = parsed as EInvoiceErrorRecord[];
        } catch {
            errorHistory = [];
        }
    }

    return {
        transactionId: row.transaction_id,
        irn: row.irn,
        ackNo: row.ack_no,
        ackDate: row.ack_date,
        eInvoiceStatus: row.e_invoice_status,
        eWayBillNo: row.e_way_bill_no,
        eWayBillDate: row.e_way_bill_date,
        eWayBillStatus: row.e_way_bill_status,
        cancelReasonCode: row.cancel_reason_code,
        cancelRemarks: row.cancel_remarks,
        cancelledAt: row.cancelled_at,
        eWayCancelReasonCode: row.eway_cancel_reason_code,
        eWayCancelRemarks: row.eway_cancel_remarks,
        eWayCancelledAt: row.eway_cancelled_at,
        gspProvider: row.gsp_provider,
        lastError,
        errorHistory,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function resolveProvider(requestedProvider: unknown): GspProviderId {
    if (isValidGspProvider(requestedProvider)) {
        return requestedProvider;
    }
    const config = getData<{ preferences?: { eInvoiceGspProvider?: string } }>('config')?.value;
    const configured = config?.preferences?.eInvoiceGspProvider;
    if (isValidGspProvider(configured)) {
        return configured;
    }
    return 'generic';
}

function buildAuditEntry(
    req: Request,
    transactionId: string,
    details: string,
    snapshotObj?: Record<string, unknown>
): AuditEntryInput {
    return {
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'staff',
        action: 'EINVOICE',
        entityType: 'Transaction',
        entityId: transactionId,
        details: details.slice(0, 2000),
        snapshot: snapshotObj ? JSON.stringify(snapshotObj).slice(0, 20_000) : undefined,
    };
}

function toErrorRecord(err: unknown, provider: GspProviderId, operation: string): { normalized: GspNormalizedError; httpStatus: number } {
    if (err instanceof GspAdapterError) {
        return {
            normalized: { ...err.normalized, operation: err.normalized.operation ?? operation },
            httpStatus: err.httpStatus,
        };
    }
    const message = err instanceof Error ? err.message : 'Unexpected GSP error.';
    return {
        normalized: {
            code: 'GSP_ERROR',
            message,
            provider,
            operation,
            timestamp: new Date().toISOString(),
        },
        httpStatus: 502,
    };
}

function isWithin24Hours(issuedAtIso: string | null | undefined): boolean {
    if (!issuedAtIso) return true; // allow GSP to decide when timestamp wasn't recorded
    const issuedMs = Date.parse(issuedAtIso);
    if (Number.isNaN(issuedMs)) return true;
    return Date.now() - issuedMs <= CANCEL_WINDOW_MS;
}

/**
 * POST /api/einvoice/generate
 * Generates an IRN via the configured GSP adapter and atomically records both
 * the compliance ledger row and an audit_log entry in SQLite.
 */
export async function generateEInvoiceHandler(req: Request, res: Response): Promise<void> {
    const rawTx = req.body?.transaction as (Partial<Transaction> & Record<string, unknown>) | undefined;
    if (rawTx && typeof rawTx === 'object') {
        const checkTx = {
            taxRegime: rawTx.taxRegime ?? 'Regular',
            type: rawTx.type ?? 'Sale',
            status: rawTx.status ?? 'Paid',
        };
        if (!isEInvoiceEligible(checkTx)) {
            res.status(400).json({
                error: 'E-Invoice (IRN) is not applicable for Composition scheme supplies or non-sale documents.',
            });
            return;
        }
    }

    const apiKey = getSecret('eInvoiceApiKey');
    const gspUrl = getSecret('eInvoiceGspUrl');

    if (!apiKey || !gspUrl) {
        res.status(400).json({ error: 'E-invoice is not configured. Set the GSP URL and API key in Settings.' });
        return;
    }

    const transaction = rawTx;
    if (!transaction || typeof transaction !== 'object') {
        res.status(400).json({ error: 'transaction object is required' });
        return;
    }

    const transactionId = String(transaction.id ?? '').trim();
    if (!transactionId) {
        res.status(400).json({ error: 'transaction.id is required' });
        return;
    }

    const provider = resolveProvider(req.body?.provider);
    const adapter = getGspAdapter(provider);

    try {
        const result = await adapter.generateEInvoice(
            { gspUrl, apiKey, provider, transport: transportOverrideForTest },
            transaction
        );

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                irn: result.irn,
                ackNo: result.ackNo,
                ackDate: result.ackDate,
                eInvoiceStatus: 'Generated',
                gspProvider: provider,
                clearLastError: true,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Generated live E-Invoice IRN ${result.irn} (Ack ${result.ackNo}) via ${provider}`,
                { operation: 'generate_einvoice', provider, irn: result.irn, ackNo: result.ackNo, ackDate: result.ackDate }
            )
        );

        res.json({
            irn: result.irn,
            ackNo: result.ackNo,
            ackDate: result.ackDate,
            provider,
            record: serializeEInvoiceRecord(record),
        });
    } catch (err) {
        const { normalized, httpStatus } = toErrorRecord(err, provider, 'generate_einvoice');
        const existing = getEInvoiceRecord(transactionId);
        const nextStatus = existing?.e_invoice_status === 'Generated' ? 'Generated' : 'Failed';

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                eInvoiceStatus: nextStatus,
                gspProvider: provider,
                error: normalized,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Live E-Invoice generation failed via ${provider} [${normalized.code}]: ${normalized.message}`,
                { operation: 'generate_einvoice', provider, error: normalized }
            )
        );

        res.status(httpStatus).json({
            error: normalized.message,
            errorCode: normalized.code,
            gspError: normalized,
            record: serializeEInvoiceRecord(record),
        });
    }
}

/**
 * POST /api/einvoice/ewaybill
 * Generates an E-Way Bill via the configured GSP adapter and atomically records
 * both the compliance ledger row and an audit_log entry in SQLite.
 */
export async function generateEWayBillHandler(req: Request, res: Response): Promise<void> {
    const apiKey = getSecret('eInvoiceApiKey');
    const gspUrl = getSecret('eInvoiceGspUrl');

    if (!apiKey || !gspUrl) {
        res.status(400).json({ error: 'E-invoice is not configured. Set the GSP URL and API key in Settings.' });
        return;
    }

    const transaction = req.body?.transaction as Record<string, unknown> | undefined;
    if (!transaction || typeof transaction !== 'object') {
        res.status(400).json({ error: 'transaction object is required' });
        return;
    }

    const transactionId = String(transaction.id ?? '').trim();
    if (!transactionId) {
        res.status(400).json({ error: 'transaction.id is required' });
        return;
    }

    const provider = resolveProvider(req.body?.provider);
    const adapter = getGspAdapter(provider);

    try {
        const result = await adapter.generateEWayBill(
            { gspUrl, apiKey, provider, transport: transportOverrideForTest },
            transaction
        );

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                eWayBillNo: result.eWayBillNo,
                eWayBillDate: result.eWayBillDate,
                eWayBillStatus: 'Generated',
                gspProvider: provider,
                clearLastError: true,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Generated live E-Way Bill ${result.eWayBillNo} via ${provider}`,
                { operation: 'generate_ewaybill', provider, eWayBillNo: result.eWayBillNo, eWayBillDate: result.eWayBillDate }
            )
        );

        res.json({
            eWayBillNo: result.eWayBillNo,
            eWayBillDate: result.eWayBillDate,
            provider,
            record: serializeEInvoiceRecord(record),
        });
    } catch (err) {
        const { normalized, httpStatus } = toErrorRecord(err, provider, 'generate_ewaybill');
        const existing = getEInvoiceRecord(transactionId);
        const nextStatus = existing?.e_way_bill_status === 'Generated' ? 'Generated' : 'Failed';

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                eWayBillStatus: nextStatus,
                gspProvider: provider,
                error: normalized,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Live E-Way Bill generation failed via ${provider} [${normalized.code}]: ${normalized.message}`,
                { operation: 'generate_ewaybill', provider, error: normalized }
            )
        );

        res.status(httpStatus).json({
            error: normalized.message,
            errorCode: normalized.code,
            gspError: normalized,
            record: serializeEInvoiceRecord(record),
        });
    }
}

/**
 * POST /api/einvoice/cancel
 * Cancels an active IRN within the 24-hour NIC window with mandatory reason code
 * and remarks, atomically updating the ledger and audit_log.
 */
export async function cancelEInvoiceHandler(req: Request, res: Response): Promise<void> {
    const apiKey = getSecret('eInvoiceApiKey');
    const gspUrl = getSecret('eInvoiceGspUrl');

    if (!apiKey || !gspUrl) {
        res.status(400).json({ error: 'E-invoice is not configured. Set the GSP URL and API key in Settings.' });
        return;
    }

    const body = req.body as {
        transactionId?: string;
        irn?: string;
        ackDate?: string;
        reasonCode?: string;
        remarks?: string;
        provider?: string;
    };

    const transactionId = String(body.transactionId ?? '').trim();
    const reasonCode = String(body.reasonCode ?? '').trim();
    const remarks = String(body.remarks ?? '').trim();

    if (!transactionId) {
        res.status(400).json({ error: 'transactionId is required' });
        return;
    }
    if (!VALID_IRN_CANCEL_REASON_CODES.has(reasonCode)) {
        res.status(400).json({ error: 'Valid NIC cancel reasonCode (1-4) is required.' });
        return;
    }
    if (!remarks || remarks.length > 100) {
        res.status(400).json({ error: 'Cancellation remarks are required (1-100 characters).' });
        return;
    }

    const existing = getEInvoiceRecord(transactionId);
    const irn = existing?.irn || String(body.irn ?? '').trim();
    const ackDate = existing?.ack_date || body.ackDate;

    if (!irn || !IRN_REGEX.test(irn)) {
        res.status(400).json({ error: 'A valid generated IRN is required to cancel.' });
        return;
    }
    if (existing?.e_invoice_status === 'Cancelled') {
        res.status(409).json({ error: 'E-Invoice IRN is already cancelled.' });
        return;
    }
    if (!isWithin24Hours(ackDate)) {
        res.status(400).json({
            error: 'IRN can only be cancelled within 24 hours of generation per NIC rules.',
            errorCode: 'CANCEL_WINDOW_EXPIRED',
        });
        return;
    }

    const provider = resolveProvider(body.provider ?? existing?.gsp_provider);
    const adapter = getGspAdapter(provider);

    try {
        const result = await adapter.cancelEInvoice(
            { gspUrl, apiKey, provider, transport: transportOverrideForTest },
            { transactionId, irn, reasonCode, remarks }
        );

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                irn,
                ackDate: ackDate ?? null,
                eInvoiceStatus: 'Cancelled',
                cancelReasonCode: reasonCode,
                cancelRemarks: remarks,
                cancelledAt: result.cancelDate,
                gspProvider: provider,
                clearLastError: true,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Cancelled live E-Invoice IRN ${irn} (Reason ${reasonCode}: ${remarks}) via ${provider}`,
                { operation: 'cancel_einvoice', provider, irn, reasonCode, remarks, cancelDate: result.cancelDate }
            )
        );

        res.json({
            irn: result.irn,
            cancelDate: result.cancelDate,
            status: 'Cancelled',
            provider,
            record: serializeEInvoiceRecord(record),
        });
    } catch (err) {
        const { normalized, httpStatus } = toErrorRecord(err, provider, 'cancel_einvoice');
        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                irn,
                eInvoiceStatus: existing?.e_invoice_status ?? 'Generated',
                gspProvider: provider,
                error: normalized,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Live E-Invoice cancellation failed via ${provider} [${normalized.code}]: ${normalized.message}`,
                { operation: 'cancel_einvoice', provider, irn, reasonCode, remarks, error: normalized }
            )
        );

        res.status(httpStatus).json({
            error: normalized.message,
            errorCode: normalized.code,
            gspError: normalized,
            record: serializeEInvoiceRecord(record),
        });
    }
}

/**
 * POST /api/einvoice/ewaybill/cancel
 * Cancels an active E-Way Bill within the 24-hour NIC window with mandatory
 * reason code and remarks, atomically updating the ledger and audit_log.
 */
export async function cancelEWayBillHandler(req: Request, res: Response): Promise<void> {
    const apiKey = getSecret('eInvoiceApiKey');
    const gspUrl = getSecret('eInvoiceGspUrl');

    if (!apiKey || !gspUrl) {
        res.status(400).json({ error: 'E-invoice is not configured. Set the GSP URL and API key in Settings.' });
        return;
    }

    const body = req.body as {
        transactionId?: string;
        eWayBillNo?: string;
        eWayBillDate?: string;
        reasonCode?: string;
        remarks?: string;
        provider?: string;
    };

    const transactionId = String(body.transactionId ?? '').trim();
    const reasonCode = String(body.reasonCode ?? '').trim();
    const remarks = String(body.remarks ?? '').trim();

    if (!transactionId) {
        res.status(400).json({ error: 'transactionId is required' });
        return;
    }
    if (!VALID_EWAY_CANCEL_REASON_CODES.has(reasonCode)) {
        res.status(400).json({ error: 'Valid E-Way Bill cancel reasonCode (1-4) is required.' });
        return;
    }
    if (!remarks || remarks.length > 100) {
        res.status(400).json({ error: 'Cancellation remarks are required (1-100 characters).' });
        return;
    }

    const existing = getEInvoiceRecord(transactionId);
    const eWayBillNo = existing?.e_way_bill_no || String(body.eWayBillNo ?? '').trim();
    const eWayBillDate = existing?.e_way_bill_date || body.eWayBillDate;

    if (!eWayBillNo || !EWAY_BILL_REGEX.test(eWayBillNo)) {
        res.status(400).json({ error: 'A valid generated E-Way Bill number is required to cancel.' });
        return;
    }
    if (existing?.e_way_bill_status === 'Cancelled') {
        res.status(409).json({ error: 'E-Way Bill is already cancelled.' });
        return;
    }
    if (!isWithin24Hours(eWayBillDate)) {
        res.status(400).json({
            error: 'E-Way Bill can only be cancelled within 24 hours of generation.',
            errorCode: 'CANCEL_WINDOW_EXPIRED',
        });
        return;
    }

    const provider = resolveProvider(body.provider ?? existing?.gsp_provider);
    const adapter = getGspAdapter(provider);

    try {
        const result = await adapter.cancelEWayBill(
            { gspUrl, apiKey, provider, transport: transportOverrideForTest },
            { transactionId, eWayBillNo, reasonCode, remarks }
        );

        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                eWayBillNo,
                eWayBillDate: eWayBillDate ?? null,
                eWayBillStatus: 'Cancelled',
                eWayCancelReasonCode: reasonCode,
                eWayCancelRemarks: remarks,
                eWayCancelledAt: result.cancelDate,
                gspProvider: provider,
                clearLastError: true,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Cancelled live E-Way Bill ${eWayBillNo} (Reason ${reasonCode}: ${remarks}) via ${provider}`,
                { operation: 'cancel_ewaybill', provider, eWayBillNo, reasonCode, remarks, cancelDate: result.cancelDate }
            )
        );

        res.json({
            eWayBillNo: result.eWayBillNo,
            cancelDate: result.cancelDate,
            status: 'Cancelled',
            provider,
            record: serializeEInvoiceRecord(record),
        });
    } catch (err) {
        const { normalized, httpStatus } = toErrorRecord(err, provider, 'cancel_ewaybill');
        const { record } = upsertEInvoiceRecordWithAudit(
            transactionId,
            {
                eWayBillNo,
                eWayBillStatus: existing?.e_way_bill_status ?? 'Generated',
                gspProvider: provider,
                error: normalized,
            },
            buildAuditEntry(
                req,
                transactionId,
                `Live E-Way Bill cancellation failed via ${provider} [${normalized.code}]: ${normalized.message}`,
                { operation: 'cancel_ewaybill', provider, eWayBillNo, reasonCode, remarks, error: normalized }
            )
        );

        res.status(httpStatus).json({
            error: normalized.message,
            errorCode: normalized.code,
            gspError: normalized,
            record: serializeEInvoiceRecord(record),
        });
    }
}

/**
 * GET /api/einvoice/status/:transactionId
 * Returns authoritative server-side compliance status, cancellation metadata,
 * and structured NIC error history for a transaction.
 */
export function getEInvoiceStatusHandler(req: Request, res: Response): void {
    const transactionId = String(req.params.transactionId ?? '').trim();
    if (!transactionId) {
        res.status(400).json({ error: 'transactionId parameter is required' });
        return;
    }

    const row = getEInvoiceRecord(transactionId);
    if (!row) {
        res.json({ found: false, record: null });
        return;
    }

    res.json({
        found: true,
        record: serializeEInvoiceRecord(row),
    });
}
