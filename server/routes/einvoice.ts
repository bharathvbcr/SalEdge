import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { createSecretsRoutes } from './secrets.js';
import { UrlValidationError, validateGspUrl, type DnsLookupFn } from '../security/urlValidation.js';
import { isEInvoiceEligible } from '../../utils/gstCompliance.js';
import type { Transaction } from '../../types.js';

const IRN_REGEX = /^[a-f0-9]{64}$/i;
const EWAY_BILL_REGEX = /^\d{12}$/;
const ACK_NO_REGEX = /^\d{1,15}$/;

interface GspAuditSpec {
    successAction: string;
    failureAction: string;
    entityType: string;
    formatSuccess: (payload: Record<string, unknown>) => string;
}

function extractTransactionId(transaction: Record<string, unknown>): string | undefined {
    const candidate = transaction.id ?? transaction.invoiceNumber;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim().slice(0, 256) : undefined;
}

export interface EInvoiceRouteDeps {
    db?: DbStore;
    getSecret: (name: string) => Promise<string | undefined>;
    fetchImpl?: typeof fetch;
    resolveDns?: DnsLookupFn;
}

export function createEInvoiceRoutes(deps: EInvoiceRouteDeps) {
    const db = deps.db ?? getDefaultDb();
    const fetchFn = deps.fetchImpl ?? globalThis.fetch;

    /**
     * Server-side proxy to the configured GSP. The API key and endpoint never
     * reach the browser. Failures are returned loudly — no mock fallback here.
     */
    async function proxyGsp(
        req: Request,
        res: Response,
        path: string,
        validate: (payload: Record<string, unknown>) => string | null,
        auditSpec: GspAuditSpec,
    ): Promise<void> {
        let apiKey: string | undefined;
        let gspUrl: string | undefined;
        try {
            apiKey = await deps.getSecret('eInvoiceApiKey');
            gspUrl = await deps.getSecret('eInvoiceGspUrl');
            if (gspUrl) await validateGspUrl(gspUrl, { resolveDns: deps.resolveDns });
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message, code: err.code });
                return;
            }
            console.error('[einvoice] Could not read GSP credentials:', err instanceof Error ? err.message : err);
            res.status(500).json({ error: 'Could not read the stored GSP credentials.' });
            return;
        }

        if (!apiKey || !gspUrl) {
            res.status(400).json({ error: 'E-invoice is not configured. Set the GSP URL and API key in Settings.' });
            return;
        }

        const transaction = req.body?.transaction as Record<string, unknown> | undefined;
        if (!transaction || typeof transaction !== 'object') {
            res.status(400).json({ error: 'transaction object is required' });
            return;
        }

        const logOutcome = (action: string, details: string) => db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'staff',
            source: 'server',
            action,
            entityType: auditSpec.entityType,
            entityId: extractTransactionId(transaction),
            details,
        });

        try {
            const base = gspUrl.replace(/\/$/, '');
            const upstream = await fetchFn(`${base}${path}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ transaction }),
                redirect: 'error',
                signal: AbortSignal.timeout(30_000),
            });

            if (!upstream.ok) {
                const detail = await upstream.text().catch(() => upstream.statusText);
                console.error(`[einvoice] GSP ${path} failed (${upstream.status}):`, detail.slice(0, 500));
                logOutcome(auditSpec.failureAction, `GSP rejected request (HTTP ${upstream.status})`);
                res.status(502).json({ error: `GSP rejected the request (${upstream.status}).` });
                return;
            }

            const payload = await upstream.json() as Record<string, unknown>;
            const invalid = validate(payload);
            if (invalid) {
                logOutcome(auditSpec.failureAction, `GSP returned invalid response: ${invalid}`);
                res.status(502).json({ error: `GSP returned an invalid response: ${invalid}` });
                return;
            }

            logOutcome(auditSpec.successAction, auditSpec.formatSuccess(payload));
            res.json(payload);
        } catch (err) {
            console.error('[einvoice] GSP call failed:', err instanceof Error ? err.message : err);
            logOutcome(auditSpec.failureAction, 'GSP endpoint unreachable');
            res.status(502).json({ error: 'Could not reach the GSP endpoint. Check connectivity and configuration.' });
        }
    }

    function generateEInvoiceHandler(req: Request, res: Response): void {
        const transaction = req.body?.transaction as Partial<Transaction> | undefined;
        if (transaction && typeof transaction === 'object') {
            const checkTx = {
                taxRegime: transaction.taxRegime ?? 'Regular',
                type: transaction.type ?? 'Sale',
                status: transaction.status ?? 'Paid',
                customerGst: transaction.customerGst,
            };
            if (!isEInvoiceEligible(checkTx)) {
                res.status(400).json({
                    error: 'E-Invoice (IRN) is not applicable for Composition scheme supplies, B2C invoices, or non-sale/return documents.',
                });
                return;
            }
        }

        void proxyGsp(req, res, '/einvoice/generate', payload => {
            if (!IRN_REGEX.test(String(payload.irn ?? ''))) return 'invalid IRN format';
            if (!ACK_NO_REGEX.test(String(payload.ackNo ?? ''))) return 'invalid Ack No format';
            return null;
        }, {
            successAction: 'EINVOICE_GENERATED',
            failureAction: 'EINVOICE_FAILED',
            entityType: 'Transaction',
            formatSuccess: payload => `Generated E-Invoice IRN ${String(payload.irn).slice(0, 16)}… (Ack ${String(payload.ackNo)})`,
        });
    }

    function generateEWayBillHandler(req: Request, res: Response): void {
        void proxyGsp(req, res, '/ewaybill/generate', payload => {
            if (!EWAY_BILL_REGEX.test(String(payload.eWayBillNo ?? ''))) return 'invalid E-Way Bill number';
            return null;
        }, {
            successAction: 'EWAYBILL_GENERATED',
            failureAction: 'EWAYBILL_FAILED',
            entityType: 'Transaction',
            formatSuccess: payload => `Generated E-Way Bill ${String(payload.eWayBillNo)}`,
        });
    }

    return {
        generateEInvoiceHandler,
        generateEWayBillHandler,
    };
}

export function generateEInvoiceHandler(req: Request, res: Response): void {
    const { getSecret } = createSecretsRoutes(getDefaultDb());
    createEInvoiceRoutes({ getSecret }).generateEInvoiceHandler(req, res);
}
