import { Request, Response } from 'express';
import {
    getActiveWorkspace,
    getWorkspaceMeta,
    setWorkspaceMeta,
    getWorkspaceData,
    getAllWorkspaceData,
    getAllWorkspaceDataVersions,
    setBulkWorkspaceData,
    clearWorkspaceData,
    putWorkspaceDataStrict,
    createWorkspaceSnapshot,
    listBackups,
    backupDatabase,
    type WorkspaceId,
} from '../db.js';
import { appendAuditLog } from './audit.js';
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
    'dailyCloses',
    'monthlyCloses',
    'yearlyCloses',
]);

export function getAllDataHandler(_req: Request, res: Response): void {
    const workspace = getActiveWorkspace();
    // Bulk boot payload: collections plus their OCC versions and active workspace
    // under reserved keys (imports whitelist ALLOWED_KEYS, so metadata is never persisted).
    res.json({
        ...getAllWorkspaceData(workspace),
        __versions: getAllWorkspaceDataVersions(workspace),
        __workspace: workspace,
    });
}

export function getDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }
    const workspace = getActiveWorkspace();
    const envelope = getWorkspaceData(workspace, key);
    if (!envelope) {
        res.status(404).json({ error: 'Key not found' });
        return;
    }
    res.json({ data: envelope.value, version: envelope.version, workspace });
}

export function putDataHandler(req: Request, res: Response): void {
    const { key } = req.params;
    if (!ALLOWED_KEYS.has(key)) {
        res.status(400).json({ error: 'Invalid data key' });
        return;
    }

    const activeWorkspace = getActiveWorkspace();
    const body = req.body as { value?: unknown; version?: number; data?: unknown; workspace?: WorkspaceId };
    const requestedWorkspace = (req.headers?.['x-workspace-id'] as string | undefined) || body.workspace;
    if (requestedWorkspace && requestedWorkspace !== activeWorkspace) {
        res.status(409).json({
            error: `Workspace changed to "${activeWorkspace}". Reloading latest workspace data.`,
            code: 'workspace_mismatch',
            workspace: activeWorkspace,
        });
        return;
    }

    const value = body.value !== undefined ? body.value : body;

    if (key === 'transactions' && Array.isArray(value)) {
        const existingEnvelope = getWorkspaceData(activeWorkspace, 'transactions');
        const existingTransactions = Array.isArray(existingEnvelope?.value)
            ? (existingEnvelope.value as Array<Partial<Transaction>>)
            : [];
        const existingIds = new Set<string>(
            existingTransactions
                .map(t => (t && typeof t === 'object' && typeof t.id === 'string' ? t.id : ''))
                .filter(Boolean)
        );

        const configEnvelope = getWorkspaceData(activeWorkspace, 'config');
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
        const result = putWorkspaceDataStrict(activeWorkspace, key, value);
        if (!result.ok) {
            const current = getWorkspaceData(activeWorkspace, key);
            res.status(409).json({
                error: 'Version required to modify existing data. Refetch and retry.',
                version: result.version,
                data: current?.value,
                workspace: activeWorkspace,
            });
            return;
        }
        res.json({ ok: true, version: result.version, workspace: activeWorkspace });
        return;
    }

    const result = putWorkspaceDataStrict(activeWorkspace, key, value, body.version);
    if (!result.ok) {
        const current = getWorkspaceData(activeWorkspace, key);
        res.status(409).json({
            error: 'Data was modified by another user. Please refresh.',
            version: result.version,
            data: current?.value,
            workspace: activeWorkspace,
        });
        return;
    }

    res.json({ ok: true, version: result.version, workspace: activeWorkspace });
}

export function bulkImportHandler(req: Request, res: Response): void {
    const data = req.body as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        res.status(400).json({ error: 'Invalid import payload' });
        return;
    }

    const activeWorkspace = getActiveWorkspace();
    if (activeWorkspace === 'live' && data.__workspace === 'demo') {
        res.status(400).json({
            error: 'Cannot import a Demo Sandbox snapshot into Live Books.',
        });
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

    // Safety net: snapshot current active workspace books before overwriting anything.
    const snapshotKey = createWorkspaceSnapshot(activeWorkspace, `pre-import by ${req.user?.username ?? 'unknown'}`);

    setBulkWorkspaceData(activeWorkspace, filtered);
    if (activeWorkspace === 'live' && filtered.config && typeof filtered.config === 'object') {
        const firms = (filtered.config as { firms?: unknown[] }).firms;
        if (Array.isArray(firms) && firms.length > 0 && !getWorkspaceMeta().provisioned) {
            setWorkspaceMeta({ provisioned: true, provisionedAt: new Date().toISOString() });
        }
    }

    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_IMPORT',
        entityType: 'AppData',
        entityId: `${activeWorkspace}:${Object.keys(filtered).join(',')}`,
        details: `Imported ${Object.keys(filtered).length} collection(s) into ${activeWorkspace}; prior state saved to ${snapshotKey}`,
    });

    res.json({ ok: true, workspace: activeWorkspace, imported: Object.keys(filtered), snapshotKey });
}

export function resetDataHandler(req: Request, res: Response): void {
    const { confirmText } = req.body as { confirmText?: string };
    if (confirmText !== 'RESET') {
        res.status(400).json({ error: 'Reset requires confirmText "RESET" in the request body.' });
        return;
    }

    const activeWorkspace = getActiveWorkspace();
    const snapshotKey = createWorkspaceSnapshot(activeWorkspace, `pre-reset by ${req.user?.username ?? 'unknown'}`);
    clearWorkspaceData(activeWorkspace);

    if (activeWorkspace === 'live') {
        setWorkspaceMeta({
            provisioned: false,
            provisionedAt: undefined,
            setupChecklistDismissed: false,
        });
    }

    appendAuditLog({
        userId: req.user?.userId,
        username: req.user?.username ?? 'unknown',
        role: req.user?.role ?? 'system',
        action: 'DATA_RESET',
        entityType: 'AppData',
        entityId: activeWorkspace,
        details: `Cleared all collections in ${activeWorkspace} workspace; prior state saved to ${snapshotKey}`,
    });

    res.json({ ok: true, workspace: activeWorkspace, snapshotKey, status: getWorkspaceMeta() });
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
