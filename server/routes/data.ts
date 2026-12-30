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
    findBlockingPeriodClose,
    normalizeImportedPeriodClose,
    replacePeriodClosesByType,
    clearAllPeriodCloses,
    type PeriodCloseType,
    type PeriodCloseInput,
    type PeriodCloseLockInfo,
} from '../db.js';
import { appendAuditLog } from './audit.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';

const LOCKED_COLLECTION_KEYS = new Set([
    'transactions',
    'expenses',
    'purchases',
    'paymentVouchers',
]);

const CLOSE_IMPORT_KEYS: Record<string, PeriodCloseType> = {
    dailyCloses: 'daily',
    monthlyCloses: 'monthly',
    yearlyCloses: 'yearly',
};

function findCollectionPeriodLock(key: string, prevValue: unknown, nextValue: unknown): PeriodCloseLockInfo | null {
    if (!LOCKED_COLLECTION_KEYS.has(key)) return null;

    const prevItems = Array.isArray(prevValue) ? prevValue : [];
    const nextItems = Array.isArray(nextValue) ? nextValue : [];
    const isFirmScoped = key !== 'expenses';

    const toRecord = (item: unknown): Record<string, unknown> | null =>
        item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;

    const prevById = new Map<string, Record<string, unknown>>();
    const unkeyedChecks: Array<{ date: string; firmId?: string }> = [];

    for (const raw of prevItems) {
        const rec = toRecord(raw);
        if (!rec) continue;
        if (typeof rec.id === 'string' && rec.id) {
            prevById.set(rec.id, rec);
        } else if (typeof rec.date === 'string') {
            unkeyedChecks.push({
                date: rec.date,
                firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
            });
        }
    }

    const checks: Array<{ date: string; firmId?: string }> = [...unkeyedChecks];
    const seenNextIds = new Set<string>();

    for (const raw of nextItems) {
        const rec = toRecord(raw);
        if (!rec) continue;
        const id = typeof rec.id === 'string' && rec.id ? rec.id : null;
        if (!id) {
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
            continue;
        }
        seenNextIds.add(id);
        const prev = prevById.get(id);
        if (!prev) {
            // Created item
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
        } else if (JSON.stringify(prev) !== JSON.stringify(rec)) {
            // Modified item: check both old and new date/firm
            if (typeof prev.date === 'string') {
                checks.push({
                    date: prev.date,
                    firmId: isFirmScoped && typeof prev.firmId === 'string' ? prev.firmId : undefined,
                });
            }
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
        }
    }

    // Deleted items
    for (const [id, prev] of prevById.entries()) {
        if (!seenNextIds.has(id) && typeof prev.date === 'string') {
            checks.push({
                date: prev.date,
                firmId: isFirmScoped && typeof prev.firmId === 'string' ? prev.firmId : undefined,
            });
        }
    }

    const checkedKeys = new Set<string>();
    for (const check of checks) {
        const dedupeKey = `${check.date.slice(0, 10)}|${check.firmId ?? ''}`;
        if (checkedKeys.has(dedupeKey)) continue;
        checkedKeys.add(dedupeKey);
        const lock = findBlockingPeriodClose(check.date, check.firmId);
        if (lock) return lock;
    }

    return null;
}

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

    if (LOCKED_COLLECTION_KEYS.has(key)) {
        const current = getData(key);
        const lock = findCollectionPeriodLock(key, current?.value, value);
        if (lock) {
            const scopeDesc = lock.firmId ? `, firm ${lock.firmId}` : '';
            res.status(423).json({
                error: `Cannot modify ${key}: period is locked by ${lock.periodType} close (${lock.periodKey}${scopeDesc}).`,
                locked: true,
                lock,
                key,
                version: current?.version,
                data: current?.value,
            });
            return;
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

    res.json({ ok: true, version: result.version });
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

    if (Object.keys(filtered).length > 0) {
        setBulkData(filtered);
    }
    for (const [periodType, rows] of Object.entries(closeImports) as Array<[PeriodCloseType, PeriodCloseInput[]]>) {
        replacePeriodClosesByType(periodType, rows);
    }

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
    clearAllData();
    clearAllPeriodCloses();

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
