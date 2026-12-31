import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { InventoryItem } from '../types.js';
import type {
    ConflictItem,
    EntityPatchOp,
    EntityPrecondition,
    PatchDataConflictResponse,
    PatchDataOptions,
    PatchDataResponse,
} from '../utils/dataPatchTypes.js';
import {
    clampSerialStock,
    isSerialInInventory,
    isSerialTrackedItem,
    normalizeSerial,
} from '../utils/serialNumbers.js';
import { normalizeInventoryRecords } from '../utils/domainCommands.js';
import type { AuditEntryInput, DbStore, WorkspaceId } from './db.js';

export type PeriodCloseType = 'daily' | 'monthly' | 'yearly';

export interface DbPeriodCloseRow {
    id: string;
    period_type: PeriodCloseType;
    period_key: string;
    firm_scope: string;
    firm_id: string | null;
    snapshot_json: string;
    monthly_breakdown_json: string | null;
    expected_cash: number | null;
    counted_cash: number | null;
    counted_upi: number | null;
    counted_card: number | null;
    variance: number | null;
    notes: string | null;
    closed_by_user_id: number | null;
    closed_by_username: string | null;
    closed_by_role: string | null;
    closed_at: string;
}

export interface PeriodCloseInput {
    id?: string;
    periodType: PeriodCloseType;
    periodKey: string;
    firmId?: string | null;
    snapshot: Record<string, unknown>;
    monthlyBreakdown?: unknown[];
    expectedCash?: number | null;
    countedCash?: number | null;
    countedUpi?: number | null;
    countedCard?: number | null;
    variance?: number | null;
    notes?: string | null;
    closedByUserId?: number | null;
    closedByUsername?: string | null;
    closedByRole?: string | null;
    closedAt?: string;
}

export interface PeriodCloseLockInfo {
    id: string;
    periodType: PeriodCloseType;
    periodKey: string;
    firmId?: string;
    firmScope: string;
    closedAt: string;
}

export const DEFAULT_SALE_QUEUE_CLAIM_TTL_MS = 5 * 60 * 1000;

export interface SaleQueueRow {
    id: number;
    inventory_item_id: string;
    firm_id: string;
    scanned_code: string;
    label: string;
    serial_number: string | null;
    serial_normalized: string | null;
    scanned_by_user_id: number;
    scanned_by_username: string;
    scanned_by_display_name: string;
    status: 'pending' | 'claimed';
    claim_token: string | null;
    claimed_by_user_id: number | null;
    claimed_by_username: string | null;
    claimed_at: string | null;
    created_at: string;
}

export interface AddSaleQueueItemInput {
    inventoryItemId: string;
    firmId: string;
    scannedCode: string;
    label: string;
    serialNumber?: string;
    scannedByUserId: number;
    scannedByUsername: string;
    scannedByDisplayName: string;
}

export function normalizeFirmScopeDb(firmId?: string | null): { firmScope: string; firmId: string | null } {
    if (!firmId || typeof firmId !== 'string') {
        return { firmScope: 'all', firmId: null };
    }
    const trimmed = firmId.trim();
    if (!trimmed || trimmed === 'all') {
        return { firmScope: 'all', firmId: null };
    }
    return { firmScope: trimmed, firmId: trimmed };
}

function generatePeriodCloseId(periodType: PeriodCloseType): string {
    const prefix = periodType === 'daily' ? 'DC' : periodType === 'monthly' ? 'MC' : 'YC';
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function serializePeriodCloseRow(row: DbPeriodCloseRow): Record<string, unknown> {
    const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
    const base: Record<string, unknown> = {
        id: row.id,
        snapshot,
        closedAt: row.closed_at,
    };
    if (row.firm_id) base.firmId = row.firm_id;
    if (row.notes !== null && row.notes !== undefined && row.notes !== '') base.notes = row.notes;

    if (row.period_type === 'daily') {
        const daily: Record<string, unknown> = {
            ...base,
            date: row.period_key,
            expectedCash: row.expected_cash ?? 0,
            countedCash: row.counted_cash ?? 0,
            variance: row.variance ?? 0,
        };
        if (row.counted_upi !== null && row.counted_upi !== undefined) daily.countedUpi = row.counted_upi;
        if (row.counted_card !== null && row.counted_card !== undefined) daily.countedCard = row.counted_card;
        return daily;
    }

    if (row.period_type === 'monthly') {
        const [yearStr, monthStr] = row.period_key.split('-');
        return {
            ...base,
            year: Number(yearStr),
            month: Number(monthStr),
        };
    }

    return {
        ...base,
        year: Number(row.period_key),
        monthlyBreakdown: row.monthly_breakdown_json ? JSON.parse(row.monthly_breakdown_json) : [],
    };
}

export function normalizeImportedPeriodClose(periodType: PeriodCloseType, raw: unknown): PeriodCloseInput | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const snapshot = (obj.snapshot && typeof obj.snapshot === 'object' && !Array.isArray(obj.snapshot))
        ? (obj.snapshot as Record<string, unknown>)
        : { revenue: 0, expenses: 0, grossProfit: 0, netProfit: 0, transactionCount: 0 };

    let periodKey = '';
    if (periodType === 'daily') {
        if (typeof obj.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.date.trim())) return null;
        periodKey = obj.date.trim();
    } else if (periodType === 'monthly') {
        const year = Number(obj.year);
        const month = Number(obj.month);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
        if (!Number.isInteger(month) || month < 1 || month > 12) return null;
        periodKey = `${year}-${String(month).padStart(2, '0')}`;
    } else {
        const year = Number(obj.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
        periodKey = String(year);
    }

    return {
        id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined,
        periodType,
        periodKey,
        firmId: typeof obj.firmId === 'string' ? obj.firmId : undefined,
        snapshot,
        monthlyBreakdown: Array.isArray(obj.monthlyBreakdown) ? obj.monthlyBreakdown : undefined,
        expectedCash: typeof obj.expectedCash === 'number' && Number.isFinite(obj.expectedCash) ? obj.expectedCash : null,
        countedCash: typeof obj.countedCash === 'number' && Number.isFinite(obj.countedCash) ? obj.countedCash : null,
        countedUpi: typeof obj.countedUpi === 'number' && Number.isFinite(obj.countedUpi) ? obj.countedUpi : null,
        countedCard: typeof obj.countedCard === 'number' && Number.isFinite(obj.countedCard) ? obj.countedCard : null,
        variance: typeof obj.variance === 'number' && Number.isFinite(obj.variance) ? obj.variance : null,
        notes: typeof obj.notes === 'string' && obj.notes.trim() ? obj.notes.trim() : null,
        closedAt: typeof obj.closedAt === 'string' && obj.closedAt.trim() ? obj.closedAt.trim() : new Date().toISOString(),
    };
}

function extractDateKeysDb(dateStr: string): { dateKey: string; monthKey: string; yearKey: string } | null {
    const trimmed = dateStr.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (match) {
        const month = Number(match[2]);
        const day = Number(match[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return {
                dateKey: `${match[1]}-${match[2]}-${match[3]}`,
                monthKey: `${match[1]}-${match[2]}`,
                yearKey: match[1],
            };
        }
        return null;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    const iso = parsed.toISOString();
    return {
        dateKey: iso.slice(0, 10),
        monthKey: iso.slice(0, 7),
        yearKey: iso.slice(0, 4),
    };
}

function normalizeQueueSerial(serial?: string | null): { serialNumber: string | null; serialNormalized: string | null } {
    const trimmed = serial?.trim() ?? '';
    if (!trimmed) return { serialNumber: null, serialNormalized: null };
    return { serialNumber: trimmed, serialNormalized: trimmed.toLowerCase() };
}

function checkEntityPrecondition(
    key: string,
    id: string,
    precondition: EntityPrecondition | undefined,
    existing: Record<string, unknown> | undefined
): { conflict: ConflictItem; code: PatchDataConflictResponse['code'] } | null {
    if (!precondition) return null;

    if (precondition.exists === true && !existing) {
        return {
            code: 'ENTITY_NOT_FOUND',
            conflict: {
                entityId: id,
                key,
                reason: `Item "${id}" no longer exists on the server.`,
                expected: { exists: true },
                actual: { exists: false },
                serverRecord: null,
            },
        };
    }

    if (precondition.exists === false && existing) {
        return {
            code: 'PRECONDITION_FAILED',
            conflict: {
                entityId: id,
                key,
                reason: `Item "${id}" already exists on the server.`,
                expected: { exists: false },
                actual: { exists: true },
                serverRecord: existing,
            },
        };
    }

    if (precondition.fields) {
        if (!existing) {
            return {
                code: 'ENTITY_NOT_FOUND',
                conflict: {
                    entityId: id,
                    key,
                    reason: `Item "${id}" no longer exists on the server.`,
                    expected: precondition.fields,
                    actual: null,
                    serverRecord: null,
                },
            };
        }
        for (const [field, expected] of Object.entries(precondition.fields)) {
            if (existing[field] !== expected) {
                return {
                    code: 'PRECONDITION_FAILED',
                    conflict: {
                        entityId: id,
                        key,
                        reason: `Item "${id}" field "${field}" changed on another device (expected ${String(expected)}, server has ${String(existing[field])}).`,
                        expected,
                        actual: existing[field],
                        serverRecord: existing,
                    },
                };
            }
        }
    }

    if (precondition.minField) {
        if (!existing) {
            return {
                code: 'ENTITY_NOT_FOUND',
                conflict: {
                    entityId: id,
                    key,
                    reason: `Item "${id}" no longer exists on the server.`,
                    expected: precondition.minField,
                    actual: null,
                    serverRecord: null,
                },
            };
        }
        const { field, min } = precondition.minField;
        const actual = existing[field];
        if (typeof actual !== 'number' || actual < min) {
            return {
                code: field === 'stock' ? 'INSUFFICIENT_STOCK' : 'PRECONDITION_FAILED',
                conflict: {
                    entityId: id,
                    key,
                    reason: `Item "${id}" has insufficient ${field} (available: ${String(actual ?? 0)}, required: ${min}).`,
                    expected: min,
                    actual,
                    serverRecord: existing,
                },
            };
        }
    }

    return null;
}

/** Collections that callers see as arrays but which live in `period_closes`. */
export const CLOSE_COLLECTION_TYPES: Record<string, PeriodCloseType> = {
    dailyCloses: 'daily',
    monthlyCloses: 'monthly',
    yearlyCloses: 'yearly',
};

export const LEDGER_SCHEMA = `
    CREATE TABLE IF NOT EXISTS invoice_sequences (
        workspace TEXT NOT NULL,
        firm_id TEXT NOT NULL,
        financial_year TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace, firm_id, financial_year, doc_type)
    );
    CREATE TABLE IF NOT EXISTS issued_invoice_numbers (
        workspace TEXT NOT NULL,
        firm_id TEXT NOT NULL,
        financial_year TEXT NOT NULL,
        invoice_number TEXT NOT NULL,
        transaction_id TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace, firm_id, financial_year, invoice_number)
    );
    CREATE TABLE IF NOT EXISTS period_closes (
        workspace TEXT NOT NULL,
        id TEXT NOT NULL,
        period_type TEXT NOT NULL CHECK (period_type IN ('daily', 'monthly', 'yearly')),
        period_key TEXT NOT NULL,
        firm_scope TEXT NOT NULL DEFAULT 'all',
        firm_id TEXT,
        snapshot_json TEXT NOT NULL,
        monthly_breakdown_json TEXT,
        expected_cash REAL,
        counted_cash REAL,
        counted_upi REAL,
        counted_card REAL,
        variance REAL,
        notes TEXT,
        closed_by_user_id INTEGER,
        closed_by_username TEXT,
        closed_by_role TEXT,
        closed_at TEXT NOT NULL,
        PRIMARY KEY (workspace, id),
        UNIQUE (workspace, period_type, period_key, firm_scope)
    );
    CREATE TABLE IF NOT EXISTS mobile_sale_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace TEXT NOT NULL,
        inventory_item_id TEXT NOT NULL,
        firm_id TEXT NOT NULL,
        scanned_code TEXT NOT NULL,
        label TEXT NOT NULL,
        serial_number TEXT,
        serial_normalized TEXT,
        scanned_by_user_id INTEGER NOT NULL,
        scanned_by_username TEXT NOT NULL,
        scanned_by_display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        claim_token TEXT,
        claimed_by_user_id INTEGER,
        claimed_by_username TEXT,
        claimed_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (workspace, inventory_item_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_sale_queue_serial
        ON mobile_sale_queue(workspace, serial_normalized)
        WHERE serial_normalized IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_mobile_sale_queue_status_claim
        ON mobile_sale_queue(status, claim_token);
`;

/**
 * Entity patches, period closes, the mobile sale queue and invoice numbering.
 * Every table row belongs to one workspace; calls address the ACTIVE one.
 */
export function createLedgerStore({ requireDb, store }: {
    requireDb: () => Database.Database;
    store: () => DbStore;
}) {
    const active = (): WorkspaceId => store().getActiveWorkspace();

    // ---------------------------------------------------------------------------
    // Atomic entity-level patches and multi-key transaction commits
    // ---------------------------------------------------------------------------

    function patchDataCollection(
        key: string,
        operations: EntityPatchOp[],
        options?: PatchDataOptions,
        /** Runs inside the transaction before the write; throwing rolls the patch back. */
        beforeWrite?: (previous: unknown[], next: unknown[]) => void
    ): PatchDataResponse | PatchDataConflictResponse {
        const run = requireDb().transaction((): PatchDataResponse | PatchDataConflictResponse => {
            const envelope = store().getData<unknown>(key);
            if (envelope && !Array.isArray(envelope.value)) {
                throw new Error(`Collection "${key}" is not an array and cannot be patched`);
            }

            const originalItems = (envelope?.value as Record<string, unknown>[] | undefined) ?? [];
            const currentVersion = envelope?.version ?? 0;
            let working: Record<string, unknown>[] = [...originalItems];

            const conflicts: ConflictItem[] = [];
            let conflictCode: PatchDataConflictResponse['code'] = 'PRECONDITION_FAILED';
            const updatedMap = new Map<string, Record<string, unknown>>();
            const deletedIds: string[] = [];

            for (const op of operations) {
                const idx = working.findIndex(
                    r => r !== null && typeof r === 'object' && (r as Record<string, unknown>).id === op.id
                );
                const existing = idx >= 0 ? working[idx] : undefined;

                const preCheck = checkEntityPrecondition(key, op.id, op.precondition, existing);
                if (preCheck) {
                    if (conflicts.length === 0) conflictCode = preCheck.code;
                    conflicts.push(preCheck.conflict);
                    continue;
                }

                if (op.op === 'upsert') {
                    const nextRecord: Record<string, unknown> =
                        op.merge && existing
                            ? { ...existing, ...op.value, id: op.id }
                            : { ...op.value, id: op.id };

                    if (key === 'inventory') {
                        const invRecord = nextRecord as unknown as InventoryItem;
                        if (typeof invRecord.serialNumber === 'string') {
                            invRecord.serialNumber = normalizeSerial(invRecord.serialNumber);
                        }
                        if (typeof invRecord.stock !== 'number' || !Number.isFinite(invRecord.stock) || invRecord.stock < 0) {
                            if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                            conflicts.push({
                                entityId: op.id,
                                key,
                                reason: `Stock quantity for "${op.id}" cannot be negative.`,
                                expected: '>= 0',
                                actual: invRecord.stock,
                                serverRecord: existing ?? null,
                            });
                            continue;
                        }
                        if (isSerialTrackedItem(invRecord)) {
                            if (invRecord.stock > 1) {
                                if (conflicts.length === 0) conflictCode = 'PRECONDITION_FAILED';
                                conflicts.push({
                                    entityId: op.id,
                                    key,
                                    reason: `Serial-tracked battery "${invRecord.serialNumber}" can only have stock 0 or 1.`,
                                    expected: 1,
                                    actual: invRecord.stock,
                                    serverRecord: existing ?? null,
                                });
                                continue;
                            }
                            if (
                                invRecord.stock > 0 &&
                                isSerialInInventory(invRecord.serialNumber, working as unknown as InventoryItem[], undefined, op.id)
                            ) {
                                if (conflicts.length === 0) conflictCode = 'DUPLICATE_SERIAL';
                                const existingSerial = (working as unknown as InventoryItem[]).find(
                                    i => i.id !== op.id && i.serialNumber?.toLowerCase() === invRecord.serialNumber.toLowerCase() && i.stock > 0
                                );
                                conflicts.push({
                                    entityId: op.id,
                                    key,
                                    reason: `Serial "${invRecord.serialNumber}" is already in stock.`,
                                    expected: 'unique serial',
                                    actual: invRecord.serialNumber,
                                    serverRecord: existingSerial ?? existing ?? null,
                                });
                                continue;
                            }
                        }
                    }

                    if (idx >= 0) {
                        working[idx] = nextRecord;
                    } else if (op.prepend) {
                        working.unshift(nextRecord);
                    } else {
                        working.push(nextRecord);
                    }
                    updatedMap.set(op.id, nextRecord);
                } else if (op.op === 'delete') {
                    if (idx >= 0) {
                        working.splice(idx, 1);
                        deletedIds.push(op.id);
                        updatedMap.delete(op.id);
                    }
                } else if (op.op === 'delta') {
                    if (!existing) {
                        if (conflicts.length === 0) conflictCode = 'ENTITY_NOT_FOUND';
                        conflicts.push({
                            entityId: op.id,
                            key,
                            reason: `Item "${op.id}" was not found on the server.`,
                            serverRecord: null,
                        });
                        continue;
                    }
                    const currentVal = typeof existing[op.field] === 'number' ? (existing[op.field] as number) : 0;
                    let nextVal = currentVal + op.delta;

                    if (key === 'inventory' && op.field === 'stock') {
                        const invExisting = existing as unknown as InventoryItem;
                        if (nextVal < 0) {
                            if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                            conflicts.push({
                                entityId: op.id,
                                key,
                                reason: `Insufficient stock for "${invExisting.serialNumber || op.id}" (available: ${currentVal}, requested change: ${op.delta}).`,
                                expected: Math.abs(op.delta),
                                actual: currentVal,
                                serverRecord: existing,
                            });
                            continue;
                        }
                        if (isSerialTrackedItem(invExisting)) {
                            if (op.delta > 0 && currentVal >= 1) {
                                if (conflicts.length === 0) conflictCode = 'PRECONDITION_FAILED';
                                conflicts.push({
                                    entityId: op.id,
                                    key,
                                    reason: `Serial "${invExisting.serialNumber}" is already in stock.`,
                                    expected: 0,
                                    actual: currentVal,
                                    serverRecord: existing,
                                });
                                continue;
                            }
                            nextVal = clampSerialStock(nextVal);
                        }
                    }

                    if (op.min !== undefined && nextVal < op.min) {
                        if (conflicts.length === 0) {
                            conflictCode = op.field === 'stock' ? 'INSUFFICIENT_STOCK' : 'PRECONDITION_FAILED';
                        }
                        conflicts.push({
                            entityId: op.id,
                            key,
                            reason: `Cannot reduce ${op.field} for "${op.id}" below ${op.min} (current: ${currentVal}, delta: ${op.delta}).`,
                            expected: op.min,
                            actual: currentVal,
                            serverRecord: existing,
                        });
                        continue;
                    }

                    if (op.max !== undefined && nextVal > op.max) {
                        if (conflicts.length === 0) conflictCode = 'PRECONDITION_FAILED';
                        conflicts.push({
                            entityId: op.id,
                            key,
                            reason: `Cannot increase ${op.field} for "${op.id}" above ${op.max} (current: ${currentVal}, delta: ${op.delta}).`,
                            expected: op.max,
                            actual: currentVal,
                            serverRecord: existing,
                        });
                        continue;
                    }

                    const nextRecord = { ...existing, [op.field]: nextVal };
                    working[idx] = nextRecord;
                    updatedMap.set(op.id, nextRecord);
                }
            }

            if (conflicts.length > 0) {
                return {
                    ok: false,
                    error: conflicts.map(c => c.reason).join(' '),
                    code: conflictCode,
                    conflicts,
                    version: currentVersion,
                    data: originalItems,
                };
            }

            if (key === 'inventory') {
                working = normalizeInventoryRecords(working as unknown as InventoryItem[]) as unknown as Record<string, unknown>[];
            }

            if (options?.maxLength && options.maxLength > 0 && working.length > options.maxLength) {
                working = working.slice(0, options.maxLength);
            }

            beforeWrite?.(originalItems, working);
            const saved = store().setData(key, working);
            return {
                ok: true,
                key,
                version: saved.version,
                data: working,
                updatedRecords: [...updatedMap.values()],
                deletedIds,
            };
        });

        return run.immediate();
    }

    // ---------------------------------------------------------------------------
    // Normalized period closes & constant-time lock lookups
    // ---------------------------------------------------------------------------

    function listPeriodCloses(
        filters?: { periodType?: PeriodCloseType; firmId?: string },
        workspace: WorkspaceId = active(),
    ): DbPeriodCloseRow[] {
        const clauses: string[] = ['workspace = ?'];
        const params: unknown[] = [workspace];

        if (filters?.periodType) {
            clauses.push('period_type = ?');
            params.push(filters.periodType);
        }
        if (filters?.firmId !== undefined) {
            const { firmScope } = normalizeFirmScopeDb(filters.firmId);
            clauses.push('firm_scope = ?');
            params.push(firmScope);
        }

        const where = `WHERE ${clauses.join(' AND ')}`;
        return requireDb().prepare(`
            SELECT * FROM period_closes
            ${where}
            ORDER BY closed_at DESC, period_key DESC
        `).all(...params) as DbPeriodCloseRow[];
    }

    function getPeriodCloseById(id: string, workspace: WorkspaceId = active()): DbPeriodCloseRow | undefined {
        return requireDb().prepare('SELECT * FROM period_closes WHERE workspace = ? AND id = ?').get(workspace, id) as DbPeriodCloseRow | undefined;
    }

    function getPeriodCloseByKey(
        periodType: PeriodCloseType,
        periodKey: string,
        firmScope: string,
        workspace: WorkspaceId = active(),
    ): DbPeriodCloseRow | undefined {
        return requireDb().prepare(`
            SELECT * FROM period_closes
            WHERE workspace = ? AND period_type = ? AND period_key = ? AND firm_scope = ?
        `).get(workspace, periodType, periodKey, firmScope) as DbPeriodCloseRow | undefined;
    }

    function upsertPeriodCloseRowInternal(input: PeriodCloseInput, workspace: WorkspaceId = active()): { row: DbPeriodCloseRow; created: boolean; previous?: DbPeriodCloseRow } {
        const { firmScope, firmId } = normalizeFirmScopeDb(input.firmId);
        const existing = getPeriodCloseByKey(input.periodType, input.periodKey, firmScope, workspace);
        const now = input.closedAt || new Date().toISOString();
        const snapshotJson = JSON.stringify(input.snapshot);
        const monthlyBreakdownJson = input.periodType === 'yearly'
            ? JSON.stringify(input.monthlyBreakdown ?? [])
            : null;

        if (existing) {
            requireDb().prepare(`
                UPDATE period_closes
                SET firm_id = ?,
                    snapshot_json = ?,
                    monthly_breakdown_json = ?,
                    expected_cash = ?,
                    counted_cash = ?,
                    counted_upi = ?,
                    counted_card = ?,
                    variance = ?,
                    notes = ?,
                    closed_by_user_id = ?,
                    closed_by_username = ?,
                    closed_by_role = ?,
                    closed_at = ?
                WHERE workspace = ? AND id = ?
            `).run(
                firmId,
                snapshotJson,
                monthlyBreakdownJson,
                input.expectedCash ?? null,
                input.countedCash ?? null,
                input.countedUpi ?? null,
                input.countedCard ?? null,
                input.variance ?? null,
                input.notes ?? null,
                input.closedByUserId ?? null,
                input.closedByUsername ?? null,
                input.closedByRole ?? null,
                now,
                workspace,
                existing.id
            );
            return { row: getPeriodCloseById(existing.id, workspace)!, created: false, previous: existing };
        }

        const id = input.id || generatePeriodCloseId(input.periodType);
        requireDb().prepare(`
            INSERT INTO period_closes (
                workspace, id, period_type, period_key, firm_scope, firm_id,
                snapshot_json, monthly_breakdown_json,
                expected_cash, counted_cash, counted_upi, counted_card, variance,
                notes, closed_by_user_id, closed_by_username, closed_by_role, closed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            workspace,
            id,
            input.periodType,
            input.periodKey,
            firmScope,
            firmId,
            snapshotJson,
            monthlyBreakdownJson,
            input.expectedCash ?? null,
            input.countedCash ?? null,
            input.countedUpi ?? null,
            input.countedCard ?? null,
            input.variance ?? null,
            input.notes ?? null,
            input.closedByUserId ?? null,
            input.closedByUsername ?? null,
            input.closedByRole ?? null,
            now
        );

        return { row: getPeriodCloseById(id, workspace)!, created: true };
    }

    function upsertPeriodCloseWithAudit(
        input: PeriodCloseInput,
        buildAudit: (ctx: { row: DbPeriodCloseRow; created: boolean; previous?: DbPeriodCloseRow }) => AuditEntryInput
    ): { row: DbPeriodCloseRow; created: boolean; auditId: number } {
        const tx = requireDb().transaction(() => {
            const result = upsertPeriodCloseRowInternal(input);
            const auditId = store().appendAuditLog(buildAudit(result));
            return { row: result.row, created: result.created, auditId };
        });
        return tx();
    }

    function deletePeriodCloseWithAudit(
        id: string,
        buildAudit: (row: DbPeriodCloseRow) => AuditEntryInput
    ): { deleted: DbPeriodCloseRow | null; auditId?: number } {
        const tx = requireDb().transaction(() => {
            const existing = getPeriodCloseById(id);
            if (!existing) return { deleted: null };
            requireDb().prepare('DELETE FROM period_closes WHERE workspace = ? AND id = ?').run(active(), id);
            const auditId = store().appendAuditLog(buildAudit(existing));
            return { deleted: existing, auditId };
        });
        return tx();
    }

    /**
     * Constant-time indexed lock check against `period_closes`.
     * - When `firmId` is provided: checks closes for `firm_scope IN ('all', firmId)`.
     * - When `firmId` is omitted/null (e.g. `Expense`): checks closes for ANY firm.
     */
    function findBlockingPeriodClose(dateStr: string, firmId?: string | null): PeriodCloseLockInfo | null {
        if (!dateStr || typeof dateStr !== 'string') return null;
        const keys = extractDateKeysDb(dateStr);
        if (!keys) return null;

        const { firmScope, firmId: normalizedFirmId } = normalizeFirmScopeDb(firmId);
        const candidates: Array<{ periodType: PeriodCloseType; periodKey: string }> = [
            { periodType: 'daily', periodKey: keys.dateKey },
            { periodType: 'monthly', periodKey: keys.monthKey },
            { periodType: 'yearly', periodKey: keys.yearKey },
        ];

        if (normalizedFirmId) {
            const stmt = requireDb().prepare(`
                SELECT id, period_type, period_key, firm_scope, firm_id, closed_at
                FROM period_closes
                WHERE workspace = ? AND period_type = ? AND period_key = ? AND firm_scope IN ('all', ?)
                LIMIT 1
            `);
            for (const candidate of candidates) {
                const row = stmt.get(active(), candidate.periodType, candidate.periodKey, firmScope) as
                    | { id: string; period_type: PeriodCloseType; period_key: string; firm_scope: string; firm_id: string | null; closed_at: string }
                    | undefined;
                if (row) {
                    return {
                        id: row.id,
                        periodType: row.period_type,
                        periodKey: row.period_key,
                        firmId: row.firm_id ?? undefined,
                        firmScope: row.firm_scope,
                        closedAt: row.closed_at,
                    };
                }
            }
            return null;
        }

        const stmtAnyFirm = requireDb().prepare(`
            SELECT id, period_type, period_key, firm_scope, firm_id, closed_at
            FROM period_closes
            WHERE workspace = ? AND period_type = ? AND period_key = ?
            LIMIT 1
        `);
        for (const candidate of candidates) {
            const row = stmtAnyFirm.get(active(), candidate.periodType, candidate.periodKey) as
                | { id: string; period_type: PeriodCloseType; period_key: string; firm_scope: string; firm_id: string | null; closed_at: string }
                | undefined;
            if (row) {
                return {
                    id: row.id,
                    periodType: row.period_type,
                    periodKey: row.period_key,
                    firmId: row.firm_id ?? undefined,
                    firmScope: row.firm_scope,
                    closedAt: row.closed_at,
                };
            }
        }
        return null;
    }

    function getPeriodCloseCollections(workspace: WorkspaceId = active()): {
        dailyCloses: Record<string, unknown>[];
        monthlyCloses: Record<string, unknown>[];
        yearlyCloses: Record<string, unknown>[];
    } {
        const rows = listPeriodCloses(undefined, workspace);
        const dailyCloses: Record<string, unknown>[] = [];
        const monthlyCloses: Record<string, unknown>[] = [];
        const yearlyCloses: Record<string, unknown>[] = [];

        for (const row of rows) {
            const serialized = serializePeriodCloseRow(row);
            if (row.period_type === 'daily') dailyCloses.push(serialized);
            else if (row.period_type === 'monthly') monthlyCloses.push(serialized);
            else yearlyCloses.push(serialized);
        }

        return { dailyCloses, monthlyCloses, yearlyCloses };
    }

    function replacePeriodClosesByType(
        periodType: PeriodCloseType,
        inputs: PeriodCloseInput[],
        workspace: WorkspaceId = active(),
    ): number {
        const tx = requireDb().transaction(() => {
            requireDb().prepare('DELETE FROM period_closes WHERE workspace = ? AND period_type = ?').run(workspace, periodType);
            for (const input of inputs) {
                upsertPeriodCloseRowInternal(input, workspace);
            }
            return inputs.length;
        });
        return tx();
    }

    /** Loads closes kept as plain arrays (exports, snapshots, older builds) into the table. */
    function replacePeriodCloseCollections(data: Record<string, unknown>, workspace: WorkspaceId = active()): void {
        for (const [key, periodType] of Object.entries(CLOSE_COLLECTION_TYPES)) {
            const raw = data[key];
            replacePeriodClosesByType(
                periodType,
                (Array.isArray(raw) ? raw : [])
                    .map(item => normalizeImportedPeriodClose(periodType, item))
                    .filter((item): item is PeriodCloseInput => item !== null),
                workspace,
            );
        }
    }

    /** Older builds saved closes as ordinary collections; move them into the table once. */
    function migrateLegacyCloseCollections(): void {
        for (const workspace of ['live', 'demo'] as const) {
            for (const [key, periodType] of Object.entries(CLOSE_COLLECTION_TYPES)) {
                const stored = store().getData(`${workspace}:${key}`)?.value;
                if (stored === undefined) continue;
                requireDb().transaction(() => {
                    for (const item of Array.isArray(stored) ? stored : []) {
                        const input = normalizeImportedPeriodClose(periodType, item);
                        if (input) upsertPeriodCloseRowInternal(input, workspace);
                    }
                    requireDb().prepare('DELETE FROM app_data WHERE key = ?').run(`${workspace}:${key}`);
                })();
            }
        }
    }

    /** Empties the tables a workspace keeps outside app_data. */
    function clearLedgerTables(workspace: WorkspaceId = active()): void {
        for (const table of ['period_closes', 'mobile_sale_queue', 'invoice_sequences', 'issued_invoice_numbers']) {
            requireDb().prepare(`DELETE FROM ${table} WHERE workspace = ?`).run(workspace);
        }
    }
    // ---------------------------------------------------------------------------
    // Mobile-to-desktop sale queue (atomic per-item records + claim locking)
    // ---------------------------------------------------------------------------

    function releaseExpiredSaleQueueClaims(ttlMs = DEFAULT_SALE_QUEUE_CLAIM_TTL_MS, nowMs = Date.now()): number {
        const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_SALE_QUEUE_CLAIM_TTL_MS;
        const cutoffIso = new Date(nowMs - effectiveTtl).toISOString();
        const result = requireDb().prepare(`
            UPDATE mobile_sale_queue
            SET status = 'pending',
                claim_token = NULL,
                claimed_by_user_id = NULL,
                claimed_by_username = NULL,
                claimed_at = NULL
            WHERE status = 'claimed'
              AND claimed_at IS NOT NULL
              AND claimed_at <= ?
        `).run(cutoffIso);
        return result.changes;
    }

    function listSaleQueue(ttlMs = DEFAULT_SALE_QUEUE_CLAIM_TTL_MS): SaleQueueRow[] {
        releaseExpiredSaleQueueClaims(ttlMs);
        return requireDb().prepare(`
            SELECT * FROM mobile_sale_queue
            WHERE workspace = ?
            ORDER BY created_at ASC, id ASC
        `).all(active()) as SaleQueueRow[];
    }

    function addSaleQueueItem(
        input: AddSaleQueueItemInput,
        ttlMs = DEFAULT_SALE_QUEUE_CLAIM_TTL_MS
    ): { ok: true; item: SaleQueueRow } | { ok: false; error: 'duplicate'; existing: SaleQueueRow } {
        const insertTx = requireDb().transaction((payload: AddSaleQueueItemInput) => {
            releaseExpiredSaleQueueClaims(ttlMs);
            const { serialNumber, serialNormalized } = normalizeQueueSerial(payload.serialNumber);

            const existing = (serialNormalized
                ? requireDb().prepare(`
                    SELECT * FROM mobile_sale_queue
                    WHERE workspace = ? AND (inventory_item_id = ? OR serial_normalized = ?)
                    LIMIT 1
                `).get(active(), payload.inventoryItemId, serialNormalized)
                : requireDb().prepare(`
                    SELECT * FROM mobile_sale_queue
                    WHERE workspace = ? AND inventory_item_id = ?
                    LIMIT 1
                `).get(active(), payload.inventoryItemId)) as SaleQueueRow | undefined;

            if (existing) {
                return { ok: false as const, error: 'duplicate' as const, existing };
            }

            const now = new Date().toISOString();
            const result = requireDb().prepare(`
                INSERT INTO mobile_sale_queue (
                    workspace, inventory_item_id, firm_id, scanned_code, label, serial_number, serial_normalized,
                    scanned_by_user_id, scanned_by_username, scanned_by_display_name,
                    status, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
            `).run(
                active(),
                payload.inventoryItemId,
                payload.firmId,
                payload.scannedCode,
                payload.label,
                serialNumber,
                serialNormalized,
                payload.scannedByUserId,
                payload.scannedByUsername,
                payload.scannedByDisplayName,
                now
            );

            const created = requireDb().prepare('SELECT * FROM mobile_sale_queue WHERE id = ?').get(Number(result.lastInsertRowid)) as SaleQueueRow;
            return { ok: true as const, item: created };
        });

        return insertTx(input);
    }

    function removeSaleQueueItem(inventoryItemId: string): { removed: boolean; item?: SaleQueueRow } {
        const removeTx = requireDb().transaction((itemId: string) => {
            const existing = requireDb().prepare(`
                SELECT * FROM mobile_sale_queue
                WHERE workspace = ? AND inventory_item_id = ? AND status = 'pending'
                LIMIT 1
            `).get(active(), itemId) as SaleQueueRow | undefined;

            if (!existing) {
                return { removed: false as const };
            }

            requireDb().prepare(`DELETE FROM mobile_sale_queue WHERE id = ?`).run(existing.id);
            return { removed: true as const, item: existing };
        });

        return removeTx(inventoryItemId);
    }

    function clearSaleQueue(options: { includeClaimed?: boolean } = {}): number {
        if (options.includeClaimed) {
            return requireDb().prepare(`DELETE FROM mobile_sale_queue WHERE workspace = ?`).run(active()).changes;
        }
        return requireDb().prepare(`DELETE FROM mobile_sale_queue WHERE workspace = ? AND status = 'pending'`).run(active()).changes;
    }

    function claimSaleQueue(
        user: { userId: number; username: string },
        options: { claimToken?: string; inventoryItemIds?: string[]; ttlMs?: number } = {}
    ): { claimToken: string; items: SaleQueueRow[] } {
        const claimTx = requireDb().transaction(() => {
            releaseExpiredSaleQueueClaims(options.ttlMs ?? DEFAULT_SALE_QUEUE_CLAIM_TTL_MS);

            const filterIds = options.inventoryItemIds?.map(id => id.trim()).filter(Boolean) ?? [];
            let pendingRows: SaleQueueRow[];

            if (filterIds.length > 0) {
                const placeholders = filterIds.map(() => '?').join(', ');
                pendingRows = requireDb().prepare(`
                    SELECT * FROM mobile_sale_queue
                    WHERE workspace = ? AND status = 'pending' AND inventory_item_id IN (${placeholders})
                    ORDER BY created_at ASC, id ASC
                `).all(active(), ...filterIds) as SaleQueueRow[];
            } else {
                pendingRows = requireDb().prepare(`
                    SELECT * FROM mobile_sale_queue
                    WHERE workspace = ? AND status = 'pending'
                    ORDER BY created_at ASC, id ASC
                `).all(active()) as SaleQueueRow[];
            }

            if (pendingRows.length === 0) {
                return { claimToken: '', items: [] as SaleQueueRow[] };
            }

            const claimToken = options.claimToken?.trim() || crypto.randomUUID();
            const now = new Date().toISOString();
            const ids = pendingRows.map(r => r.id);
            const idPlaceholders = ids.map(() => '?').join(', ');

            requireDb().prepare(`
                UPDATE mobile_sale_queue
                SET status = 'claimed',
                    claim_token = ?,
                    claimed_by_user_id = ?,
                    claimed_by_username = ?,
                    claimed_at = ?
                WHERE id IN (${idPlaceholders}) AND status = 'pending'
            `).run(claimToken, user.userId, user.username, now, ...ids);

            const claimedRows = requireDb().prepare(`
                SELECT * FROM mobile_sale_queue
                WHERE claim_token = ?
                ORDER BY created_at ASC, id ASC
            `).all(claimToken) as SaleQueueRow[];

            return { claimToken, items: claimedRows };
        });

        return claimTx();
    }

    function releaseSaleQueue(claimToken: string): { releasedCount: number; items: SaleQueueRow[] } {
        const releaseTx = requireDb().transaction((token: string) => {
            const claimed = requireDb().prepare(`
                SELECT * FROM mobile_sale_queue
                WHERE status = 'claimed' AND claim_token = ?
                ORDER BY created_at ASC, id ASC
            `).all(token) as SaleQueueRow[];

            if (claimed.length === 0) {
                return { releasedCount: 0, items: [] as SaleQueueRow[] };
            }

            const result = requireDb().prepare(`
                UPDATE mobile_sale_queue
                SET status = 'pending',
                    claim_token = NULL,
                    claimed_by_user_id = NULL,
                    claimed_by_username = NULL,
                    claimed_at = NULL
                WHERE status = 'claimed' AND claim_token = ?
            `).run(token);

            return { releasedCount: result.changes, items: claimed };
        });

        return releaseTx(claimToken);
    }

    function completeSaleQueue(claimToken: string): { removedCount: number } {
        const result = requireDb().prepare(`
            DELETE FROM mobile_sale_queue
            WHERE claim_token = ?
        `).run(claimToken);
        return { removedCount: result.changes };
    }

    /** Drop queued scans for batteries that have just been sold out, whoever claimed them. */
    function removeSoldSaleQueueItems(inventoryItemIds: string[]): number {
        const remove = requireDb().prepare('DELETE FROM mobile_sale_queue WHERE workspace = ? AND inventory_item_id = ?');
        return inventoryItemIds.reduce((removed, id) => removed + remove.run(active(), id).changes, 0);
    }

    // ---------------------------------------------------------------------------
    // Invoice numbering (GST Rule 46: one consecutive series per firm and year)
    // ---------------------------------------------------------------------------

    /** The transaction a number was issued to, or undefined when it is free. */
    function findIssuedInvoiceNumber(firmId: string, financialYear: string, invoiceNumber: string): string | undefined {
        const row = requireDb().prepare(`
            SELECT transaction_id FROM issued_invoice_numbers
            WHERE workspace = ? AND firm_id = ? AND financial_year = ? AND UPPER(invoice_number) = ?
        `).get(active(), firmId, financialYear, invoiceNumber.trim().toUpperCase()) as { transaction_id: string } | undefined;
        return row?.transaction_id;
    }

    /** Re-saving the same document keeps its existing reservation. */
    function reserveInvoiceNumber(entry: {
        firmId: string; financialYear: string; invoiceNumber: string; transactionId: string; docType: string;
    }): void {
        requireDb().prepare(`
            INSERT INTO issued_invoice_numbers (
                workspace, firm_id, financial_year, invoice_number, transaction_id, doc_type, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace, firm_id, financial_year, invoice_number) DO NOTHING
        `).run(
            active(), entry.firmId, entry.financialYear, entry.invoiceNumber,
            entry.transactionId, entry.docType, new Date().toISOString(),
        );
    }

    function getInvoiceSequence(firmId: string, financialYear: string, docType: string): number {
        const row = requireDb().prepare(`
            SELECT last_seq FROM invoice_sequences
            WHERE workspace = ? AND firm_id = ? AND financial_year = ? AND doc_type = ?
        `).get(active(), firmId, financialYear, docType) as { last_seq: number } | undefined;
        return row?.last_seq ?? 0;
    }

    function setInvoiceSequence(firmId: string, financialYear: string, docType: string, lastSeq: number): void {
        requireDb().prepare(`
            INSERT INTO invoice_sequences (workspace, firm_id, financial_year, doc_type, last_seq, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace, firm_id, financial_year, doc_type) DO UPDATE SET
                last_seq = excluded.last_seq,
                updated_at = excluded.updated_at
        `).run(active(), firmId, financialYear, docType, lastSeq, new Date().toISOString());
    }

    /**
     * Runs a synchronous callback inside a SQLite BEGIN IMMEDIATE transaction,
     * serializing concurrent writers and rolling back every change on throw.
     */
    function runImmediateTransaction<T>(fn: () => T): T {
        return requireDb().transaction(fn).immediate();
    }

    return {
        runImmediateTransaction,
        patchDataCollection,
        listPeriodCloses,
        getPeriodCloseById,
        getPeriodCloseByKey,
        upsertPeriodCloseWithAudit,
        deletePeriodCloseWithAudit,
        findBlockingPeriodClose,
        getPeriodCloseCollections,
        replacePeriodClosesByType,
        replacePeriodCloseCollections,
        migrateLegacyCloseCollections,
        clearLedgerTables,
        releaseExpiredSaleQueueClaims,
        listSaleQueue,
        addSaleQueueItem,
        removeSaleQueueItem,
        clearSaleQueue,
        claimSaleQueue,
        releaseSaleQueue,
        completeSaleQueue,
        removeSoldSaleQueueItems,
        findIssuedInvoiceNumber,
        reserveInvoiceNumber,
        getInvoiceSequence,
        setInvoiceSequence,
    };
}

export type LedgerStore = ReturnType<typeof createLedgerStore>;
