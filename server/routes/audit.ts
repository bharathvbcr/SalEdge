import { Request, Response } from 'express';
import {
    getDefaultDb,
    type AuditLogFilters,
    type AuditSource,
    type DbStore,
} from '../db.js';
import { escapeCsvCell } from '../../utils/exportEscaping.js';

const MAX_SNAPSHOT_LENGTH = 200_000;

export const ALLOWED_CLIENT_ACTIONS = new Set([
    'DELETE',
    'UPDATE',
    'CREATE',
    'CANCEL',
    'RESTORE',
    'EINVOICE',
    'STOCK_REVERSAL',
]);

function parseFilters(query: Request['query']): AuditLogFilters {
    const filters: AuditLogFilters = {};
    if (typeof query.action === 'string' && query.action.trim()) {
        filters.action = query.action.trim();
    }
    if (query.source === 'server' || query.source === 'client') {
        filters.source = query.source as AuditSource;
    }
    if (typeof query.username === 'string' && query.username.trim()) {
        filters.username = query.username.trim();
    }
    if (typeof query.search === 'string' && query.search.trim()) {
        filters.search = query.search.trim();
    }
    return filters;
}

export function createAuditRoutes(db: DbStore = getDefaultDb()) {
    /**
     * Client-forwarded audit entry. Identity is stamped from the verified session —
     * client-supplied user fields and server-only actions are rejected/ignored.
     */
    function createAuditHandler(req: Request, res: Response): void {
        const body = req.body as Record<string, unknown> | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            res.status(400).json({ error: 'Invalid audit payload' });
            return;
        }

        if (typeof body.action !== 'string' || !ALLOWED_CLIENT_ACTIONS.has(body.action)) {
            res.status(400).json({
                error: `action must be one of: ${[...ALLOWED_CLIENT_ACTIONS].join(', ')}`,
            });
            return;
        }

        for (const field of ['entityType', 'entityId', 'details', 'snapshot'] as const) {
            const val = body[field];
            if (val !== undefined && val !== null && typeof val !== 'string') {
                res.status(400).json({ error: `${field} must be a string` });
                return;
            }
        }

        const entityType = typeof body.entityType === 'string' ? body.entityType.slice(0, 128) : undefined;
        const entityId = typeof body.entityId === 'string' ? body.entityId.slice(0, 256) : undefined;
        const sandboxNote = db.getActiveWorkspace() === 'demo' ? '[Demo Sandbox] ' : '';
        const details = typeof body.details === 'string' ? `${sandboxNote}${body.details}`.slice(0, 2000) : sandboxNote.trim() || undefined;
        const snapshot = typeof body.snapshot === 'string' ? body.snapshot.slice(0, MAX_SNAPSHOT_LENGTH) : undefined;

        const id = db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'staff',
            source: 'client',
            action: body.action,
            entityType,
            entityId,
            details,
            snapshot,
        });

        res.status(201).json({ ok: true, id });
    }

    /** Admin-only paginated & filtered read of the immutable server-side audit trail. */
    function listAuditHandler(req: Request, res: Response): void {
        const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 1000);
        const offset = Math.max(Number(req.query.offset) || 0, 0);
        const filters = parseFilters(req.query);

        const { rows, total } = db.listAuditLogsFiltered({ limit, offset, filters });
        const entries = rows.map(row => ({
            id: `SRV-${row.id}`,
            seq: row.id,
            date: row.ts,
            action: row.action,
            source: row.source,
            entityType: row.entity_type,
            entityId: row.entity_id,
            userRole: row.role,
            username: row.username,
            details: row.details,
            hasSnapshot: Boolean(row.has_snapshot),
            prevHash: row.prev_hash,
            entryHash: row.entry_hash,
        }));

        res.json({ entries, total, limit, offset });
    }

    /** Admin-only streaming verification of the audit_log SHA-256 hash chain. */
    function verifyAuditHandler(_req: Request, res: Response): void {
        const result = db.verifyAuditChain();
        res.json(result);
    }

    /** Admin-only streaming export of audit_log as CSV or JSONL with hash links. */
    function exportAuditHandler(req: Request, res: Response): void {
        const rawFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'jsonl';
        if (rawFormat !== 'csv' && rawFormat !== 'jsonl') {
            res.status(400).json({ error: 'format must be "csv" or "jsonl"' });
            return;
        }

        const filters = parseFilters(req.query);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `saledge-audit-log-${stamp}.${rawFormat}`;

        res.setHeader(
            'Content-Type',
            rawFormat === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        );
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

        let exportedCount = 0;

        if (rawFormat === 'csv') {
            res.write('id,ts,userId,username,role,source,action,entityType,entityId,details,prevHash,entryHash\n');
            for (const row of db.iterateAuditLogs(filters)) {
                const line = [
                    row.id,
                    row.ts,
                    row.user_id ?? '',
                    row.username,
                    row.role,
                    row.source,
                    row.action,
                    row.entity_type ?? '',
                    row.entity_id ?? '',
                    row.details ?? '',
                    row.prev_hash ?? '',
                    row.entry_hash ?? '',
                ].map(escapeCsvCell).join(',') + '\n';
                res.write(line);
                exportedCount += 1;
            }
        } else {
            for (const row of db.iterateAuditLogs(filters)) {
                const record = {
                    id: row.id,
                    ts: row.ts,
                    userId: row.user_id,
                    username: row.username,
                    role: row.role,
                    source: row.source,
                    action: row.action,
                    entityType: row.entity_type,
                    entityId: row.entity_id,
                    details: row.details,
                    snapshot: row.snapshot,
                    prevHash: row.prev_hash,
                    entryHash: row.entry_hash,
                };
                res.write(JSON.stringify(record) + '\n');
                exportedCount += 1;
            }
        }

        const filterSummary = Object.entries(filters)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');

        db.appendAuditLog({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'admin',
            source: 'server',
            action: 'AUDIT_EXPORTED',
            entityType: 'AuditLog',
            entityId: rawFormat,
            details: `Exported ${exportedCount} audit entr${exportedCount === 1 ? 'y' : 'ies'} as ${rawFormat.toUpperCase()}${filterSummary ? ` (${filterSummary})` : ''}`,
        });

        res.end();
    }

    /** Admin-only lazy fetch of a single audit entry including its raw JSON snapshot. */
    function getAuditSnapshotHandler(req: Request, res: Response): void {
        const rawId = String(req.params.id ?? '').trim();
        const numericStr = rawId.startsWith('SRV-') ? rawId.slice(4) : rawId;
        const numericId = Number(numericStr);

        if (!Number.isInteger(numericId) || numericId <= 0) {
            res.status(400).json({ error: 'Invalid audit log id' });
            return;
        }

        const row = db.getAuditLogById(numericId);
        if (!row) {
            res.status(404).json({ error: 'Audit log entry not found' });
            return;
        }

        res.json({
            id: `SRV-${row.id}`,
            date: row.ts,
            action: row.action,
            entityType: row.entity_type,
            entityId: row.entity_id,
            userRole: row.role,
            username: row.username,
            details: row.details,
            snapshot: typeof row.snapshot === 'string' ? row.snapshot : null,
        });
    }

    return {
        createAuditHandler,
        listAuditHandler,
        getAuditSnapshotHandler,
        verifyAuditHandler,
        exportAuditHandler,
    };
}
