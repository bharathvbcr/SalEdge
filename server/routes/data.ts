import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';

export const ALLOWED_KEYS = new Set([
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
    'dailyCloses',
    'monthlyCloses',
    'yearlyCloses',
    'heldBills',
    'productTypes',
    'suppliers',
    'customerProfiles',
    'config',
    'appNotifications',
    'notificationSyncKey',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeConfigValue(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    const preferences = value.preferences;
    if (!isPlainObject(preferences)) return value;
    const aiSettings = preferences.aiSettings;
    if (!isPlainObject(aiSettings) || !('geminiApiKey' in aiSettings)) return value;

    const { geminiApiKey: _stripped, ...cleanAiSettings } = aiSettings;
    return {
        ...value,
        preferences: {
            ...preferences,
            aiSettings: cleanAiSettings,
        },
    };
}

function sanitizeDataValue(key: string, value: unknown): unknown {
    return key === 'config' ? sanitizeConfigValue(value) : value;
}

export function createDataRoutes(db: DbStore = getDefaultDb()) {
    function getAllDataHandler(_req: Request, res: Response): void {
        // Bulk boot payload: collections plus their OCC versions under a reserved
        // key (imports whitelist ALLOWED_KEYS, so __versions is never persisted).
        const allData = db.getAllData();
        if ('config' in allData) {
            allData.config = sanitizeConfigValue(allData.config);
        }
        res.json({ ...allData, __versions: db.getAllDataVersions() });
    }

    function getDataHandler(req: Request, res: Response): void {
        const { key } = req.params;
        if (!ALLOWED_KEYS.has(key)) {
            res.status(400).json({ error: 'Invalid data key' });
            return;
        }
        const envelope = db.getData(key);
        if (!envelope) {
            res.status(404).json({ error: 'Key not found' });
            return;
        }
        res.json({ data: sanitizeDataValue(key, envelope.value), version: envelope.version });
    }

    function putDataHandler(req: Request, res: Response): void {
        const { key } = req.params;
        if (!ALLOWED_KEYS.has(key)) {
            res.status(400).json({ error: 'Invalid data key' });
            return;
        }

        const body = req.body as { value?: unknown; version?: number; data?: unknown };
        const rawValue = body.value !== undefined ? body.value : body;
        const value = sanitizeDataValue(key, rawValue);

        if (key === 'transactions' && Array.isArray(value)) {
            const existingEnvelope = db.getData('transactions');
            const existingTransactions = Array.isArray(existingEnvelope?.value)
                ? (existingEnvelope.value as Array<Partial<Transaction>>)
                : [];
            const existingIds = new Set<string>(
                existingTransactions
                    .map(t => (t && typeof t === 'object' && typeof t.id === 'string' ? t.id : ''))
                    .filter(Boolean)
            );

            const configEnvelope = db.getData('config');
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
            const current = db.getData(key);
            res.status(409).json({
                error: 'Version required to save data. Refetch and retry.',
                version: current?.version ?? 0,
                data: current ? sanitizeDataValue(key, current.value) : undefined,
            });
            return;
        }

        const result = db.putDataStrict(key, value, body.version);
        if (!result.ok) {
            const current = db.getData(key);
            res.status(409).json({
                error: 'Data was modified by another user. Please refresh.',
                version: result.version,
                data: current ? sanitizeDataValue(key, current.value) : undefined,
            });
            return;
        }

        db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            source: 'server',
            action: 'DATA_UPDATE',
            entityType: 'AppData',
            entityId: key,
            details: `${result.version === 1 ? 'Created' : 'Updated'} collection ${key} (v${result.version})`,
        });

        res.json({ ok: true, version: result.version });
    }

    function bulkImportHandler(req: Request, res: Response): void {
        const data = req.body as Record<string, unknown>;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            res.status(400).json({ error: 'Invalid import payload' });
            return;
        }

        const filtered: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data)) {
            if (ALLOWED_KEYS.has(key)) {
                filtered[key] = sanitizeDataValue(key, value);
            }
        }

        if (Object.keys(filtered).length === 0) {
            res.status(400).json({ error: 'No valid data keys in import' });
            return;
        }

        const expectedVersionsRaw = data.expectedVersions;
        if (!expectedVersionsRaw || typeof expectedVersionsRaw !== 'object' || Array.isArray(expectedVersionsRaw)) {
            const currentVersions = db.getAllDataVersions();
            const conflicts = Object.keys(filtered).map(key => ({
                key,
                expected: undefined,
                actual: currentVersions[key] ?? 0,
            }));
            res.status(409).json({
                error: 'Expected versions are required for bulk import. Please refresh and retry.',
                conflicts,
                versions: currentVersions,
            });
            return;
        }

        const expectedVersions = expectedVersionsRaw as Record<string, number>;
        const currentVersions = db.getAllDataVersions();
        const preConflicts = Object.keys(filtered)
            .map(key => {
                const actual = currentVersions[key] ?? 0;
                const expected = Object.prototype.hasOwnProperty.call(expectedVersions, key)
                    ? expectedVersions[key]
                    : undefined;
                if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0 || expected !== actual) {
                    return { key, expected, actual };
                }
                return null;
            })
            .filter((c): c is { key: string; expected: number | undefined; actual: number } => c !== null);

        if (preConflicts.length > 0) {
            res.status(409).json({
                error: 'Data was modified by another user. Please refresh and retry the import.',
                conflicts: preConflicts,
                versions: currentVersions,
            });
            return;
        }

        // Safety net: snapshot current books before overwriting anything.
        const snapshotKey = db.createDataSnapshot(`pre-import by ${req.user?.username ?? 'unknown'}`);

        const result = db.setBulkDataStrict(filtered, expectedVersions);
        if (result.ok === false) {
            res.status(409).json({
                error: 'Data was modified by another user. Please refresh and retry the import.',
                conflicts: result.conflicts,
                versions: db.getAllDataVersions(),
            });
            return;
        }

        db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'DATA_IMPORT',
            entityType: 'AppData',
            entityId: Object.keys(filtered).join(','),
            details: `Imported ${Object.keys(filtered).length} collection(s); prior state saved to ${snapshotKey}`,
        });

        res.json({ ok: true, imported: Object.keys(filtered), versions: result.versions, snapshotKey });
    }

    function resetDataHandler(req: Request, res: Response): void {
        const { confirmText } = req.body as { confirmText?: string };
        if (confirmText !== 'RESET') {
            res.status(400).json({ error: 'Reset requires confirmText "RESET" in the request body.' });
            return;
        }

        const snapshotKey = db.createDataSnapshot(`pre-reset by ${req.user?.username ?? 'unknown'}`);
        db.clearAllData();

        db.appendAuditLog({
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

    async function createBackupHandler(req: Request, res: Response): Promise<void> {
        try {
            const file = await db.backupDatabase();
            db.appendAuditLog({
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

    function listBackupsHandler(_req: Request, res: Response): void {
        res.json({ backups: db.listBackups() });
    }

    return {
        getAllDataHandler,
        getDataHandler,
        putDataHandler,
        bulkImportHandler,
        resetDataHandler,
        createBackupHandler,
        listBackupsHandler,
    };
}

export function putDataHandler(req: Request, res: Response): void {
    createDataRoutes(getDefaultDb()).putDataHandler(req, res);
}
