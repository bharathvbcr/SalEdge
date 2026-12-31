import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { stripConfigSecrets } from '../security/configSecrets.js';
import { validateTransactionGstCompliance } from '../../utils/gstCompliance.js';
import { mapDataKeysToCacheDomains } from '../services/ai/ragChunks.js';
import { semanticLayerInvalidate, type SemanticInvalidateRequest } from '../services/ai/semanticLayerClient.js';
import { getActiveSemanticLayerUrl } from '../services/ai/semanticLayerProcess.js';
import type { AppConfig, Firm, Transaction } from '../../types.js';

type SemanticInvalidateHook = (req: SemanticInvalidateRequest) => Promise<unknown>;
let semanticInvalidateHook: SemanticInvalidateHook | null = null;

/** Test hook to observe or stub semantic cache invalidation calls. */
export function setSemanticInvalidateHook(hook: SemanticInvalidateHook | null): void {
    semanticInvalidateHook = hook;
}

/** Drops cached AI answers built from data that just changed. Call it after every committed write. */
export function triggerSemanticCacheInvalidation(keys: string[] | 'ALL'): void {
    if (process.env.SEMANTIC_LAYER_ENABLED === 'false') return;
    const payload: SemanticInvalidateRequest =
        keys === 'ALL'
            ? { all: true }
            : { domains: mapDataKeysToCacheDomains(keys) };

    if (!payload.all && (!payload.domains || payload.domains.length === 0)) {
        return;
    }

    const promise = semanticInvalidateHook
        ? semanticInvalidateHook(payload)
        : semanticLayerInvalidate(getActiveSemanticLayerUrl(), payload, 1500);

    // Best-effort and non-blocking: semantic layer downtime must never block ERP writes.
    void Promise.resolve(promise).catch(() => {
        // intentionally swallowed
    });
}

export const ALLOWED_KEYS = new Set([
    'inventory',
    'scrapInventory',
    'standbyBatteries',
    'serviceJobs',
    'transactions',
    'warrantyLogs',
    'warrantyClaims',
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
    'customers',
    'customerProfiles',
    'config',
    'appNotifications',
    'notificationSyncKey',
    'reminderLogs',
]);

function sanitizeDataValue(key: string, value: unknown): unknown {
    return key === 'config' ? stripConfigSecrets(value) : value;
}

export function createDataRoutes(db: DbStore = getDefaultDb()) {
    /**
     * Live books that already have a firm (import, snapshot restore) must not be
     * sent back to the setup wizard.
     */
    function markProvisionedIfConfigured(): void {
        const meta = db.getWorkspaceMeta();
        if (meta.provisioned || meta.activeMode !== 'live') return;
        const firms = (db.getData<Partial<AppConfig>>('config')?.value)?.firms;
        if (Array.isArray(firms) && firms.length > 0) {
            db.setWorkspaceMeta({ provisioned: true, provisionedAt: new Date().toISOString() });
        }
    }

    function getAllDataHandler(_req: Request, res: Response): void {
        // Bulk boot payload: collections plus their OCC versions and workspace under
        // reserved keys (imports whitelist ALLOWED_KEYS, so neither is ever persisted).
        const allData = db.getAllData();
        if ('config' in allData) {
            allData.config = stripConfigSecrets(allData.config);
        }
        res.json({ ...allData, __versions: db.getAllDataVersions(), __workspace: db.getActiveWorkspace() });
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
        res.json({ data: sanitizeDataValue(key, envelope.value), version: envelope.version, workspace: db.getActiveWorkspace() });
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

        triggerSemanticCacheInvalidation([key]);
        res.json({ ok: true, version: result.version });
    }

    function bulkImportHandler(req: Request, res: Response): void {
        const data = req.body as Record<string, unknown>;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            res.status(400).json({ error: 'Invalid import payload' });
            return;
        }

        if (data.__workspace === 'demo' && db.getActiveWorkspace() === 'live') {
            res.status(400).json({ error: 'Cannot import Demo Sandbox data into Live Books.' });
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

        triggerSemanticCacheInvalidation(Object.keys(filtered));
        markProvisionedIfConfigured();
        const workspace = db.getActiveWorkspace();

        db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'DATA_IMPORT',
            entityType: 'AppData',
            entityId: Object.keys(filtered).join(','),
            details: `Imported ${Object.keys(filtered).length} collection(s) into ${workspace}; prior state saved to ${snapshotKey}`,
        });

        res.json({ ok: true, workspace, imported: Object.keys(filtered), versions: result.versions, snapshotKey });
    }

    function resetDataHandler(req: Request, res: Response): void {
        const { confirmText } = req.body as { confirmText?: string };
        if (confirmText !== 'RESET') {
            res.status(400).json({ error: 'Reset requires confirmText "RESET" in the request body.' });
            return;
        }

        const snapshotKey = db.createDataSnapshot(`pre-reset by ${req.user?.username ?? 'unknown'}`);
        db.clearAllData();
        triggerSemanticCacheInvalidation('ALL');

        // Clean live books start over with the company setup wizard.
        const workspace = db.getActiveWorkspace();
        if (workspace === 'live') {
            db.setWorkspaceMeta({ provisioned: false, provisionedAt: undefined, setupChecklistDismissed: false });
        }

        db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'DATA_RESET',
            entityType: 'AppData',
            entityId: workspace,
            details: `All ${workspace} collections cleared; prior state saved to ${snapshotKey}`,
        });

        res.json({ ok: true, workspace, snapshotKey, status: db.getWorkspaceMeta() });
    }

    // ---------------------------------------------------------------------------
    // Pre-reset snapshots
    // ---------------------------------------------------------------------------

    function listSnapshotsHandler(_req: Request, res: Response): void {
        res.json({ snapshots: db.listDataSnapshots() });
    }

    function restoreSnapshotHandler(req: Request, res: Response): void {
        const key = req.params.key;
        const actor = req.user?.username ?? 'unknown';
        const result = db.restoreDataSnapshot(key, ALLOWED_KEYS, actor);
        if (result.ok === false) {
            res.status(result.status).json({ error: result.error });
            return;
        }

        triggerSemanticCacheInvalidation('ALL');
        markProvisionedIfConfigured();

        db.appendAuditLog({
            source: 'server',
            userId: req.user?.userId,
            username: actor,
            role: req.user?.role ?? 'system',
            action: 'SNAPSHOT_RESTORED',
            entityType: 'AppData',
            entityId: key,
            details: `Restored ${result.restoredCollections.length} collection(s) from ${key}; prior state saved to ${result.safetySnapshotKey}`,
        });

        res.json(result);
    }

    // ---------------------------------------------------------------------------
    // Backups & staged cold restore
    // ---------------------------------------------------------------------------

    async function createBackupHandler(req: Request, res: Response): Promise<void> {
        try {
            const name = path.basename(await db.backupDatabase('manual'));
            const manifest = db.readBackupManifest();
            db.appendAuditLog({
                source: 'server',
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'system',
                action: 'BACKUP_CREATED',
                entityType: 'Database',
                entityId: name,
                details: `Created backup ${name}`,
            });
            res.status(201).json({
                ok: true,
                file: name,
                backup: manifest.entries[name] ?? null,
                exportStatus: manifest.exportStatus,
            });
        } catch (err) {
            console.error('[backup] failed:', err instanceof Error ? err.message : err);
            res.status(500).json({ error: 'Backup failed' });
        }
    }

    function listBackupsHandler(_req: Request, res: Response): void {
        res.json(db.getBackupStatus());
    }

    function downloadBackupHandler(req: Request, res: Response): void {
        const name = req.params.name;
        const resolved = db.resolveBackupFilePath(name);
        if (!resolved) {
            res.status(400).json({ error: 'Invalid backup filename' });
            return;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
            res.status(404).json({ error: 'Backup file not found' });
            return;
        }

        const manifest = db.readBackupManifest();
        const sha256 = manifest.entries[name]?.sha256;

        db.appendAuditLog({
            source: 'server',
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'BACKUP_DOWNLOADED',
            entityType: 'Database',
            entityId: name,
            details: `Downloaded backup ${name}`,
        });

        res.setHeader('Content-Type', 'application/x-sqlite3');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        if (sha256) {
            res.setHeader('X-Backup-SHA256', sha256);
        }
        res.sendFile(resolved, { dotfiles: 'allow' });
    }

    function stageRestoreHandler(req: Request, res: Response): void {
        const name = req.params.name;
        const actor = req.user?.username ?? 'unknown';
        const result = db.stageBackupRestore(name, actor);
        if (result.ok === false) {
            res.status(result.status).json({ error: result.error });
            return;
        }

        db.appendAuditLog({
            source: 'server',
            userId: req.user?.userId,
            username: actor,
            role: req.user?.role ?? 'system',
            action: 'BACKUP_RESTORE_STAGED',
            entityType: 'Database',
            entityId: name,
            details: `Staged cold restore from ${name} (sha256: ${result.pendingRestore.sha256.slice(0, 12)}…)`,
        });

        res.json({
            ok: true,
            pendingRestore: result.pendingRestore,
            message: 'Restore staged. Restart the server to apply the database restore.',
        });
    }

    return {
        getAllDataHandler,
        getDataHandler,
        putDataHandler,
        bulkImportHandler,
        resetDataHandler,
        createBackupHandler,
        listBackupsHandler,
        listSnapshotsHandler,
        restoreSnapshotHandler,
        downloadBackupHandler,
        stageRestoreHandler,
    };
}

export function putDataHandler(req: Request, res: Response): void {
    createDataRoutes(getDefaultDb()).putDataHandler(req, res);
}
