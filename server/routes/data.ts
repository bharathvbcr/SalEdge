import { Request, Response } from 'express';
import {
    getData,
    getAllData,
    getAllDataVersions,
    setBulkData,
    clearAllData,
    putDataStrict,
    patchDataCollection,
    commitTransactionAtomic,
    createDataSnapshot,
    listBackups,
    backupDatabase,
} from '../db.js';
import { appendAuditLog } from './audit.js';
import type { CommitTransactionRequest, EntityPatchOp, PatchDataOptions } from '../../utils/dataPatchTypes.js';
import { broadcastDataVersions } from './events.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';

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
    }

    try {
        const result = patchDataCollection(key, body.operations as EntityPatchOp[], body.options);
        if (!result.ok) {
            res.status(409).json(result);
            return;
        }
        broadcastDataVersions({ [key]: result.version });
        res.json(result);
    } catch (err) {
        console.error(`[patch:${key}] failed:`, err instanceof Error ? err.message : err);
        res.status(400).json({ error: err instanceof Error ? err.message : 'Patch failed' });
    }
}

export function commitTransactionHandler(req: Request, res: Response): void {
    const body = req.body as Partial<CommitTransactionRequest> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Invalid transaction commit payload' });
        return;
    }
    if (body.mode !== 'create' && body.mode !== 'update') {
        res.status(400).json({ error: 'Transaction commit mode must be "create" or "update"' });
        return;
    }
    const tx = body.transaction;
    if (!tx || typeof tx !== 'object' || Array.isArray(tx) || !Array.isArray(tx.items)) {
        res.status(400).json({ error: 'Transaction payload with items array is required' });
        return;
    }
    if (typeof tx.id !== 'string' || !tx.id.trim()) {
        tx.id = `TRN${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    }

    if (
        body.mode === 'create' &&
        typeof tx.firmId === 'string' &&
        (tx.taxRegime === 'Regular' || tx.taxRegime === 'Composition')
    ) {
        const configEnvelope = getData('config');
        const storedConfig = configEnvelope?.value as Partial<AppConfig> | undefined;
        const firms = Array.isArray(storedConfig?.firms) ? (storedConfig.firms as Firm[]) : [];
        const firm = firms.find(f => f.id === tx.firmId);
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

    const result = commitTransactionAtomic({
        mode: body.mode,
        transaction: tx,
        productNames: body.productNames,
        expectedStock: body.expectedStock,
        convertedFromQuotationId: typeof body.convertedFromQuotationId === 'string' && body.convertedFromQuotationId.trim()
            ? body.convertedFromQuotationId.trim()
            : undefined,
    });

    if (!result.ok) {
        res.status(409).json(result);
        return;
    }

    broadcastDataVersions(Object.fromEntries(
        Object.entries(result.collections).filter(([, c]) => c.version > 0).map(([k, c]) => [k, c.version]),
    ));
    res.json(result);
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
    broadcastDataVersions(getAllDataVersions());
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
    broadcastDataVersions(getAllDataVersions());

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
