import { Request, Response } from 'express';
import {
    getData,
    getAllData,
    getAllDataVersions,
    setBulkData,
    clearAllData,
    putDataStrict,
    createDataSnapshot,
    listBackups,
    backupDatabase,
} from '../db.js';
import { appendAuditLog } from './audit.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';
import { mergeInvoiceNumbering, validateInvoiceNumberingSettings } from '../../utils/invoiceNumbering.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';

const ALLOWED_KEYS = new Set([
    'inventory',
    'scrapInventory',
    'serviceJobs',
    'transactions',
    'warrantyLogs',
    'expenses',
    'inventoryLogs',
    'purchases',
    'purchaseInvoiceQueue',
    'paymentVouchers',
    'heldBills',
    'productTypes',
    'suppliers',
    'customerProfiles',
    'config',
    'appNotifications',
    'notificationSyncKey',
]);

export function getAllDataHandler(_req: Request, res: Response): void {
    // Bulk boot payload: collections plus their OCC versions under a reserved
    // key (imports whitelist ALLOWED_KEYS, so __versions is never persisted).
    res.json({ ...getAllData(), __versions: getAllDataVersions() });
}

export function getDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }
    const envelope = getData(key);
    if (!envelope) {
        res.status(404).json({ error: 'Key not found' });
        return;
    }
    res.json({ data: envelope.value, version: envelope.version });
}

export function putDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }

    const body = req.body as { value?: unknown; version?: number; data?: unknown };
    const value = body.value !== undefined ? body.value : body;

    // Validate GST Rule 46 invoice numbering whenever config is persisted, and
    // record an immutable audit trail entry for any firm numbering changes.
    let changedNumberingFirms: Array<{ firmId: string; firmName: string; summary: string }> = [];
    if (key === 'config' && value && typeof value === 'object') {
        const nextConfig = value as Partial<AppConfig>;
        const prevConfig = getData<AppConfig>('config')?.value;
        const nextFirms: Firm[] = Array.isArray(nextConfig.firms) ? nextConfig.firms : [];

        for (const firm of nextFirms) {
            if (!firm?.financials?.invoiceNumbering) continue;
            const validation = validateInvoiceNumberingSettings(firm.financials.invoiceNumbering);
            if (!validation.valid) {
                res.status(400).json({
                    error: `Invalid invoice numbering for ${firm.shopDetails?.name || firm.id}: ${validation.errors[0]}`,
                    details: validation.errors,
                });
                return;
            }

            const prevFirm = prevConfig?.firms?.find(f => f.id === firm.id);
            const prevMerged = mergeInvoiceNumbering(prevFirm?.financials?.invoiceNumbering, firm.id);
            const nextMerged = mergeInvoiceNumbering(firm.financials.invoiceNumbering, firm.id);
            if (JSON.stringify(prevMerged) !== JSON.stringify(nextMerged)) {
                if (req.user?.role !== 'admin') {
                    res.status(403).json({ error: 'Only admins can modify firm invoice numbering settings.' });
                    return;
                }
                changedNumberingFirms.push({
                    firmId: firm.id,
                    firmName: firm.shopDetails?.name || firm.id,
                    summary: `FY=${nextMerged.fyFormat}, sep="${nextMerged.separator}", TI=${validation.previews.taxInvoice}, BOS=${validation.previews.billOfSupply}, CN=${validation.previews.creditNote}, QTN=${validation.previews.quotation}`,
                });
            }
        }
    }

    if (key === 'transactions' && Array.isArray(value)) {
        const existingEnvelope = getData('transactions');
        const existingTransactions = Array.isArray(existingEnvelope?.value)
            ? (existingEnvelope.value as Array<Partial<Transaction>>)
            : [];
        const existingIds = new Set<string>(
            existingTransactions
                .map(t => (t && typeof t === 'object' && typeof t.id === 'string' ? t.id : ''))
                .filter(Boolean)
        );

        const configEnvelope = getData('config');
        const storedConfig = configEnvelope?.value as Partial<AppConfig> | undefined;
        const firms = Array.isArray(storedConfig?.firms) ? (storedConfig.firms as Firm[]) : [];
        const firmsById = new Map<string, Firm>(firms.map(f => [f.id, f]));

        for (const rawTx of value) {
            if (!rawTx || typeof rawTx !== 'object') continue;
            const tx = rawTx as Partial<Transaction>;
            // Grandfather existing historical transaction IDs so legacy databases
            // and edits to unrelated fields never break.
            if (typeof tx.id === 'string' && existingIds.has(tx.id)) continue;

            if (typeof tx.firmId !== 'string' || (tx.taxRegime !== 'Regular' && tx.taxRegime !== 'Composition')) {
                continue;
            }

            const firm = firmsById.get(tx.firmId);
            const validation = validateTransactionGstCompliance(
                {
                    firmId: tx.firmId,
                    taxRegime: tx.taxRegime,
                    customerGst: tx.customerGst,
                    placeOfSupply: tx.placeOfSupply,
                    isInterstate: tx.isInterstate,
                    type: tx.type ?? 'Sale',
                    status: tx.status ?? 'Paid',
                },
                firm
            );

            if (!validation.valid) {
                res.status(400).json({
                    error: validation.error,
                    code: validation.code,
                    transactionId: tx.id,
                });
                return;
            }
        }
    }

    if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 0) {
        // Optimistic concurrency is mandatory: a write without the current
        // version may only create a brand-new key.
        const result = putDataStrict(key, value);
        if (!result.ok) {
            const current = getData(key);
            res.status(409).json({
                error: 'Version required to modify existing data. Refetch and retry.',
                version: result.version,
                data: current?.value,
            });
            return;
        }
        for (const change of changedNumberingFirms) {
            appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'admin',
                action: 'UPDATE',
                entityType: 'Config',
                entityId: change.firmId,
                details: `Updated invoice numbering for ${change.firmName}: ${change.summary}`,
            });
        }
        res.json({ ok: true, version: result.version });
        return;
    }

    const result = putDataStrict(key, value, body.version);
    if (!result.ok) {
        const current = getData(key);
        res.status(409).json({
            error: 'Data was modified by another user. Please refresh.',
            version: result.version,
            data: current?.value,
        });
        return;
    }

    for (const change of changedNumberingFirms) {
        appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'admin',
            action: 'UPDATE',
            entityType: 'Config',
            entityId: change.firmId,
            details: `Updated invoice numbering for ${change.firmName}: ${change.summary}`,
        });
    }

    res.json({ ok: true, version: result.version });
}

export function bulkImportHandler(req: Request, res: Response): void {
    const data = req.body as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        res.status(400).json({ error: 'Invalid import payload' });
        return;
    }

    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
        if (ALLOWED_KEYS.has(key)) {
            filtered[key] = value;
        }
    }

    if (Object.keys(filtered).length === 0) {
        res.status(400).json({ error: 'No valid data keys in import' });
        return;
    }

    // Safety net: snapshot current books before overwriting anything.
    const snapshotKey = createDataSnapshot(`pre-import by ${req.user?.username ?? 'unknown'}`);

    setBulkData(filtered);
    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_IMPORT',
        entityType: 'AppData',
        entityId: Object.keys(filtered).join(','),
        details: `Imported ${Object.keys(filtered).length} collection(s); prior state saved to ${snapshotKey}`,
    });

    res.json({ ok: true, imported: Object.keys(filtered), snapshotKey });
}

export function resetDataHandler(req: Request, res: Response): void {
    const { confirmText } = req.body as { confirmText?: string };
    if (confirmText !== 'RESET') {
        res.status(400).json({ error: 'Reset requires confirmText "RESET" in the request body.' });
        return;
    }

    const snapshotKey = createDataSnapshot(`pre-reset by ${req.user?.username ?? 'unknown'}`);
    clearAllData();

    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_RESET',
        entityType: 'AppData',
        details: `All collections cleared; prior state saved to ${snapshotKey}`,
    });

    res.json({ ok: true, snapshotKey });
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

export async function createBackupHandler(req: Request, res: Response): Promise<void> {
    try {
        const file = await backupDatabase();
        appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'BACKUP_CREATED',
            entityType: 'Database',
            details: file,
        });
        res.status(201).json({ ok: true, file });
    } catch (err) {
        console.error('[backup] failed:', err instanceof Error ? err.message : err);
        res.status(500).json({ error: 'Backup failed' });
    }
}

export function listBackupsHandler(_req: Request, res: Response): void {
    res.json({ backups: listBackups() });
}
