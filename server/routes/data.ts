import { Request, Response } from 'express';
import {
    getData,
    getAllData,
    getAllDataVersions,
    setBulkData,
    clearAllData,
    putDataStrict,
    patchDataCollection,
    createDataSnapshot,
    listBackups,
    backupDatabase,
    normalizeImportedPeriodClose,
    replacePeriodClosesByType,
    clearAllPeriodCloses,
    runImmediateTransaction,
    type PeriodCloseType,
    type PeriodCloseInput,
} from '../db.js';
import { appendAuditLog } from './audit.js';
import type { EntityPatchOp, PatchDataOptions } from '../../utils/dataPatchTypes.js';
import { broadcastDataReset, broadcastDataVersions, broadcastPeriodCloses } from './events.js';
import { STAFF_READABLE_KEYS, sanitizeConfigForStaff } from '../staffAccess.js';
import { PeriodLockedError, assertPeriodOpen, periodLockedBody } from '../services/periodLocks.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';
import { mergeInvoiceNumbering, validateInvoiceNumberingSettings } from '../../utils/invoiceNumbering.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';

const CLOSE_IMPORT_KEYS: Record<string, PeriodCloseType> = {
    dailyCloses: 'daily',
    monthlyCloses: 'monthly',
    yearlyCloses: 'yearly',
};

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

const NON_PATCHABLE_KEYS = new Set(['config', 'notificationSyncKey']);

/** Bills are recorded by /api/checkout; patching may only attach e-invoice / e-way bill results. */
const PATCHABLE_TRANSACTION_FIELDS = new Set([
    'id', 'eInvoiceIrn', 'eInvoiceAckNo', 'eInvoiceAckDate', 'eInvoiceStatus',
    'eWayBillNo', 'eWayBillDate', 'eWayBillStatus',
]);

function isAllowedTransactionPatch(op: EntityPatchOp): boolean {
    return op.op === 'upsert'
        && op.merge === true
        && op.precondition?.exists === true
        && Object.keys(op.value).every(field => PATCHABLE_TRANSACTION_FIELDS.has(field));
}

export function getAllDataHandler(req: Request, res: Response): void {
    // Bulk boot payload: collections plus their OCC versions under a reserved
    // key (imports whitelist ALLOWED_KEYS, so __versions is never persisted).
    const allData = getAllData();
    const allVersions = getAllDataVersions();

    if (req.user?.role === 'admin') {
        res.json({ ...allData, __versions: allVersions });
        return;
    }

    const filteredData: Record<string, unknown> = {};
    const filteredVersions: Record<string, number> = {};
    for (const [key, value] of Object.entries(allData)) {
        if (!STAFF_READABLE_KEYS.has(key)) continue;
        filteredData[key] = key === 'config' ? sanitizeConfigForStaff(value) : value;
        if (key in allVersions) {
            filteredVersions[key] = allVersions[key];
        }
    }
    res.json({ ...filteredData, __versions: filteredVersions });
}

export function getDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }
    if (req.user?.role !== 'admin' && !STAFF_READABLE_KEYS.has(key)) {
        res.status(403).json({ error: 'Admin access required' });
        return;
    }
    const envelope = getData(key);
    if (!envelope) {
        res.status(404).json({ error: 'Key not found' });
        return;
    }
    const data = req.user?.role !== 'admin' && key === 'config'
        ? sanitizeConfigForStaff(envelope.value)
        : envelope.value;
    res.json({ data, version: envelope.version });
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

    try {
        assertPeriodOpen(key, getData(key)?.value, value);
    } catch (err) {
        if (!(err instanceof PeriodLockedError)) throw err;
        const current = getData(key);
        res.status(423).json({ ...periodLockedBody(err), version: current?.version, data: current?.value });
        return;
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
        broadcastDataVersions({ [key]: result.version });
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

    broadcastDataVersions({ [key]: result.version });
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

function isValidPatchOp(op: unknown): op is EntityPatchOp {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
    const rec = op as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) return false;
    if (rec.op === 'upsert') {
        return rec.value !== null && typeof rec.value === 'object' && !Array.isArray(rec.value);
    }
    if (rec.op === 'delete') {
        return true;
    }
    if (rec.op === 'delta') {
        return typeof rec.field === 'string' && rec.field.length > 0 && typeof rec.delta === 'number' && Number.isFinite(rec.delta);
    }
    return false;
}

export function patchDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }
    if (NON_PATCHABLE_KEYS.has(key)) {
        res.status(400).json({ error: `Key "${key}" does not support entity-level patching` });
        return;
    }

    const body = req.body as { operations?: unknown; options?: PatchDataOptions };
    if (!body || typeof body !== 'object' || !Array.isArray(body.operations) || body.operations.length === 0) {
        res.status(400).json({ error: 'Patch request requires a non-empty operations array' });
        return;
    }

    for (const op of body.operations) {
        if (!isValidPatchOp(op)) {
            res.status(400).json({ error: 'Invalid patch operation in operations array' });
            return;
        }
        if (key === 'transactions' && !isAllowedTransactionPatch(op)) {
            res.status(400).json({ error: 'Only e-invoice and e-way bill details can be patched on a transaction. Use /api/checkout to edit a bill.' });
            return;
        }
    }

    try {
        const result = patchDataCollection(
            key,
            body.operations as EntityPatchOp[],
            body.options,
            (previous, next) => assertPeriodOpen(key, previous, next),
        );
        if (!result.ok) {
            res.status(409).json(result);
            return;
        }
        broadcastDataVersions({ [key]: result.version });
        res.json(result);
    } catch (err) {
        if (err instanceof PeriodLockedError) {
            const current = getData(key);
            res.status(423).json({ ...periodLockedBody(err), version: current?.version, data: current?.value });
            return;
        }
        console.error(`[patch:${key}] failed:`, err instanceof Error ? err.message : err);
        res.status(400).json({ error: err instanceof Error ? err.message : 'Patch failed' });
    }
}

export function bulkImportHandler(req: Request, res: Response): void {
    const data = req.body as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        res.status(400).json({ error: 'Invalid import payload' });
        return;
    }

    const filtered: Record<string, unknown> = {};
    const closeImports: Partial<Record<PeriodCloseType, PeriodCloseInput[]>> = {};
    const importedKeys: string[] = [];

    for (const [key, value] of Object.entries(data)) {
        if (ALLOWED_KEYS.has(key)) {
            filtered[key] = value;
            importedKeys.push(key);
        } else if (key in CLOSE_IMPORT_KEYS && Array.isArray(value)) {
            const periodType = CLOSE_IMPORT_KEYS[key];
            closeImports[periodType] = value
                .map(item => normalizeImportedPeriodClose(periodType, item))
                .filter((item): item is PeriodCloseInput => item !== null);
            importedKeys.push(key);
        }
    }

    if (importedKeys.length === 0) {
        res.status(400).json({ error: 'No valid data keys in import' });
        return;
    }

    // Safety net: snapshot current books (including period closes) before overwriting anything.
    const snapshotKey = createDataSnapshot(`pre-import by ${req.user?.username ?? 'unknown'}`);

    runImmediateTransaction(() => {
        setBulkData(filtered);
        for (const [periodType, rows] of Object.entries(closeImports) as Array<[PeriodCloseType, PeriodCloseInput[]]>) {
            replacePeriodClosesByType(periodType, rows);
        }
    });
    broadcastDataVersions(getAllDataVersions());
    broadcastPeriodCloses();

    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_IMPORT',
        entityType: 'AppData',
        entityId: importedKeys.join(','),
        details: `Imported ${importedKeys.length} collection(s); prior state saved to ${snapshotKey}`,
    });

    res.json({ ok: true, imported: importedKeys, snapshotKey });
}

export function resetDataHandler(req: Request, res: Response): void {
    const { confirmText } = req.body as { confirmText?: string };
    if (confirmText !== 'RESET') {
        res.status(400).json({ error: 'Reset requires confirmText "RESET" in the request body.' });
        return;
    }

    const snapshotKey = createDataSnapshot(`pre-reset by ${req.user?.username ?? 'unknown'}`);
    runImmediateTransaction(() => {
        clearAllData();
        clearAllPeriodCloses();
    });
    broadcastDataReset();

    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_RESET',
        entityType: 'AppData',
        details: `All collections and period closes cleared; prior state saved to ${snapshotKey}`,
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
