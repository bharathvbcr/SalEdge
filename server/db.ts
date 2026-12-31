import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { hashPassword } from './passwords.js';
import type { InventoryItem, InventoryLog, ScrapItem, Transaction, WarrantyLog } from '../types.js';
import type {
    CommitTransactionConflictResponse,
    CommitTransactionRequest,
    CommitTransactionResponse,
    ConflictItem,
    EntityPatchOp,
    EntityPrecondition,
    PatchDataConflictResponse,
    PatchDataOptions,
    PatchDataResponse,
    TransactionCollections,
} from '../utils/dataPatchTypes.js';
import {
    clampSerialStock,
    findDuplicateSerials,
    isSerialInInventory,
    isSerialTrackedItem,
    normalizeSerial,
    parseTransactionSerials,
} from '../utils/serialNumbers.js';
import { computeWarrantyEnds } from '../utils/warrantyDates.js';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../utils/transactionStatus.js';

const DATA_DIR = process.env.BSMS_DATA_DIR
    ? path.resolve(process.env.BSMS_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
const DB_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, 'bsms.sqlite');
const LEGACY_STORE_PATH = path.join(DATA_DIR, 'store.json');
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MAX_BACKUPS = 10;
const MAX_SNAPSHOTS = 5;

export interface DbUser {
    id: number;
    username: string;
    password_hash: string;
    display_name: string;
    role: 'admin' | 'staff';
    is_active: number;
    created_at: string;
    must_change_password?: number;
}

interface LegacyStoreFile {
    users: DbUser[];
    data: Record<string, unknown>;
    nextUserId: number;
}

let db: Database.Database;

export function initDb(): void {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            display_name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'staff',
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_data (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            user_id INTEGER,
            username TEXT NOT NULL,
            role TEXT NOT NULL,
            action TEXT NOT NULL,
            entity_type TEXT,
            entity_id TEXT,
            details TEXT,
            snapshot TEXT
        );
    `);

    // Append-only enforcement at the database level: no UPDATE or DELETE can ever succeed.
    db.exec(`
        CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
    `);

    migrateSchema();
    migrateFromLegacyJson();
}

function migrateSchema(): void {
    const columns = (db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[]).map(c => c.name);
    if (!columns.includes('must_change_password')) {
        db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
    }
}

function migrateFromLegacyJson(): void {
    const marker = getDataRaw('_migrated_from_json');
    if (marker) return;
    if (!fs.existsSync(LEGACY_STORE_PATH)) return;

    try {
        const store = JSON.parse(fs.readFileSync(LEGACY_STORE_PATH, 'utf-8')) as LegacyStoreFile;

        for (const user of store.users || []) {
            const existing = getUserByUsername(user.username);
            if (!existing) {
                db.prepare(`
                    INSERT INTO users (username, password_hash, display_name, role, is_active, created_at)
                    VALUES (?, ?, ?, ?, 1, ?)
                `).run(user.username, user.password_hash, user.display_name, user.role, user.created_at);
            }
        }

        for (const [key, value] of Object.entries(store.data || {})) {
            setData(key, value);
        }

        setData('_migrated_from_json', { at: new Date().toISOString(), source: 'store.json' });
        fs.renameSync(LEGACY_STORE_PATH, `${LEGACY_STORE_PATH}.bak`);
        console.log('Migrated legacy store.json to SQLite');
    } catch (err) {
        console.error('Legacy JSON migration failed:', err);
    }
}

function getDataRaw(key: string): unknown | null {
    const row = db.prepare('SELECT value FROM app_data WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value);
}

export function getUserByUsername(username: string): DbUser | undefined {
    return db.prepare('SELECT * FROM users WHERE username = ?').get(username) as DbUser | undefined;
}

export function getUserById(id: number): DbUser | undefined {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as DbUser | undefined;
}

export function listUsers(): DbUser[] {
    return db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as DbUser[];
}

export function countUsers(): number {
    const row = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
    return row.c;
}

export function createUser(
    username: string,
    password: string,
    displayName: string,
    role: 'admin' | 'staff' = 'staff'
): DbUser {
    const now = new Date().toISOString();
    const result = db.prepare(`
        INSERT INTO users (username, password_hash, display_name, role, is_active, created_at)
        VALUES (?, ?, ?, ?, 1, ?)
    `).run(username, hashPassword(password), displayName, role, now);

    return getUserById(Number(result.lastInsertRowid))!;
}

/** Low-level password replacement (value must already be hashed). */
export function updateUserPassword(id: number, passwordHash: string): void {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
}

export function clearMustChangePasswordFlag(id: number): void {
    db.prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(id);
}

export function updateUser(
    id: number,
    updates: { displayName?: string; role?: 'admin' | 'staff'; isActive?: boolean; password?: string }
): DbUser | undefined {
    const user = getUserById(id);
    if (!user) return undefined;

    const displayName = updates.displayName ?? user.display_name;
    const role = updates.role ?? user.role;
    const isActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : user.is_active;

    if (updates.password) {
        // Admin-set passwords force a change on next login.
        db.prepare(`
            UPDATE users SET display_name = ?, role = ?, is_active = ?, password_hash = ?, must_change_password = 1 WHERE id = ?
        `).run(displayName, role, isActive, hashPassword(updates.password), id);
    } else {
        db.prepare(`
            UPDATE users SET display_name = ?, role = ?, is_active = ? WHERE id = ?
        `).run(displayName, role, isActive, id);
    }

    return getUserById(id);
}

// ---------------------------------------------------------------------------
// Key-value application data
// ---------------------------------------------------------------------------

export type DataEnvelope<T = unknown> = { value: T; version: number };

export function getData<T = unknown>(key: string): DataEnvelope<T> | null {
    const row = db.prepare('SELECT value, version FROM app_data WHERE key = ?').get(key) as
        | { value: string; version: number }
        | undefined;
    if (!row) return null;
    return { value: JSON.parse(row.value) as T, version: row.version };
}

export function setData(
    key: string,
    value: unknown,
    expectedVersion?: number
): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
    const now = new Date().toISOString();
    const json = JSON.stringify(value);

    if (expectedVersion !== undefined) {
        const result = db.prepare(`
            UPDATE app_data SET value = ?, version = version + 1, updated_at = ?
            WHERE key = ? AND version = ?
        `).run(json, now, key, expectedVersion);

        if (result.changes === 0) {
            const current = db.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                | { version: number }
                | undefined;
            return { ok: false, version: current?.version ?? 0, error: 'version_conflict' };
        }
        return { ok: true, version: expectedVersion + 1 };
    }

    db.prepare(`
        INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            version = app_data.version + 1,
            updated_at = excluded.updated_at
    `).run(key, json, now);

    const row = db.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as { version: number };
    return { ok: true, version: row.version };
}

/**
 * Strict optimistic-concurrency write used by the public API:
 * - With an expectedVersion: conditional update, rejected on mismatch.
 * - Without one: may only CREATE the key. Overwriting an existing key without
 *   its current version is rejected as a conflict.
 */
export function putDataStrict(
    key: string,
    value: unknown,
    expectedVersion?: number
): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
    if (expectedVersion !== undefined) {
        const now = new Date().toISOString();
        const json = JSON.stringify(value);
        const result = db.prepare(`
            UPDATE app_data SET value = ?, version = version + 1, updated_at = ?
            WHERE key = ? AND version = ?
        `).run(json, now, key, expectedVersion);

        if (result.changes === 0) {
            const current = db.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                | { version: number }
                | undefined;
            return { ok: false, version: current?.version ?? 0, error: 'version_conflict' };
        }
        return { ok: true, version: expectedVersion + 1 };
    }

    const exists = db.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
        | { version: number }
        | undefined;
    if (exists) {
        return { ok: false, version: exists.version, error: 'version_conflict' };
    }

    const created = setData(key, value);
    return created;
}

// ---------------------------------------------------------------------------
// Atomic entity-level patches and multi-key transaction commits
// ---------------------------------------------------------------------------

const MAX_INVENTORY_LOGS = 1000;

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

function normalizeInventoryArray(items: InventoryItem[]): InventoryItem[] {
    return items
        .map(item => (isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item))
        .filter(item => item.stock > 0 || isSerialTrackedItem(item));
}

export function patchDataCollection(
    key: string,
    operations: EntityPatchOp[],
    options?: PatchDataOptions
): PatchDataResponse | PatchDataConflictResponse {
    const run = db.transaction((): PatchDataResponse | PatchDataConflictResponse => {
        const envelope = getData<unknown>(key);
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
            working = normalizeInventoryArray(working as unknown as InventoryItem[]) as unknown as Record<string, unknown>[];
        }

        if (options?.maxLength && options.maxLength > 0 && working.length > options.maxLength) {
            working = working.slice(0, options.maxLength);
        }

        const saved = setData(key, working);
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

function buildWarrantyLogsForTransaction(transaction: Transaction, nowMs: number): WarrantyLog[] {
    const logs: WarrantyLog[] = [];
    let counter = 0;
    for (const item of transaction.items) {
        if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = parseTransactionSerials(item.serialNumbers);
            for (const serial of serials) {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0
                );
                logs.push({
                    id: `WTY-${nowMs}-${counter++}`,
                    transactionId: transaction.id,
                    inventoryId: item.id,
                    productName: item.name,
                    serialNumber: serial,
                    customerName: transaction.customerName,
                    customerPhone: transaction.customerPhone || '',
                    saleDate: transaction.date,
                    saleCategory: transaction.saleCategory,
                    vehicleNumber: transaction.vehicleNumber,
                    vehicleModel: transaction.vehicleModel,
                    guaranteePeriodMonths: item.guaranteePeriodMonths || 0,
                    guaranteeEndDate,
                    warrantyPeriodMonths: item.warrantyPeriodMonths || 0,
                    warrantyEndDate,
                });
            }
        }
    }
    return logs;
}

export function commitTransactionAtomic(
    payload: CommitTransactionRequest
): CommitTransactionResponse | CommitTransactionConflictResponse {
    const run = db.transaction((): CommitTransactionResponse | CommitTransactionConflictResponse => {
        const txEnv = getData<Transaction[]>('transactions');
        const invEnv = getData<InventoryItem[]>('inventory');
        const logsEnv = getData<InventoryLog[]>('inventoryLogs');
        const wtyEnv = getData<WarrantyLog[]>('warrantyLogs');
        const scrapEnv = getData<ScrapItem[]>('scrapInventory');

        const transactions = Array.isArray(txEnv?.value) ? [...txEnv.value] : [];
        const inventory = Array.isArray(invEnv?.value) ? [...invEnv.value] : [];
        const inventoryLogs = Array.isArray(logsEnv?.value) ? [...logsEnv.value] : [];
        const warrantyLogs = Array.isArray(wtyEnv?.value) ? [...wtyEnv.value] : [];
        const scrapInventory = Array.isArray(scrapEnv?.value) ? [...scrapEnv.value] : [];

        const txVersion = txEnv?.version ?? 0;
        const invVersion = invEnv?.version ?? 0;
        const logsVersion = logsEnv?.version ?? 0;
        const wtyVersion = wtyEnv?.version ?? 0;
        const scrapVersion = scrapEnv?.version ?? 0;

        const currentCollections = (): TransactionCollections => ({
            transactions: { data: transactions, version: txVersion },
            inventory: { data: inventory, version: invVersion },
            inventoryLogs: { data: inventoryLogs, version: logsVersion },
            warrantyLogs: { data: warrantyLogs, version: wtyVersion },
            scrapInventory: { data: scrapInventory, version: scrapVersion },
        });

        const tx = payload.transaction;
        const mode = payload.mode;
        const productNames = payload.productNames ?? {};
        const conflicts: ConflictItem[] = [];
        let conflictCode: CommitTransactionConflictResponse['code'] = 'INSUFFICIENT_STOCK';

        // Validate serial uniqueness within the transaction's own line items.
        if (!isNonSaleStatus(tx.status)) {
            const allSerials = tx.items
                .filter(i => !i.isCustom && !i.isBuyback)
                .flatMap(i => parseTransactionSerials(i.serialNumbers));
            const dupes = findDuplicateSerials(allSerials);
            if (dupes.length > 0) {
                conflictCode = 'DUPLICATE_SERIAL';
                conflicts.push({
                    entityId: tx.id,
                    key: 'transactions',
                    reason: `Duplicate serial number(s) in transaction: ${dupes.join(', ')}.`,
                    actual: dupes,
                });
            }
        }

        // Map of inventoryItemId -> stock delta (negative = deduct, positive = restock)
        const stockDeltas = new Map<string, { delta: number; name: string }>();
        let existingTx: Transaction | undefined;

        if (mode === 'create') {
            if (transactions.some(t => t.id === tx.id)) {
                conflictCode = 'DUPLICATE_TRANSACTION';
                conflicts.push({
                    entityId: tx.id,
                    key: 'transactions',
                    reason: `Transaction "${tx.id}" already exists.`,
                    serverRecord: transactions.find(t => t.id === tx.id),
                });
            }

            if (!isNonSaleStatus(tx.status)) {
                const isReturn = tx.type === 'Return';
                const qtyByItem = new Map<string, { qty: number; name: string }>();
                for (const item of tx.items) {
                    if (item.isCustom || item.isBuyback) continue;
                    const prev = qtyByItem.get(item.id);
                    qtyByItem.set(item.id, { qty: (prev?.qty ?? 0) + item.quantity, name: item.name });
                }

                for (const [itemId, { qty, name }] of qtyByItem.entries()) {
                    const invItem = inventory.find(i => i.id === itemId);
                    if (!invItem) {
                        if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                        conflicts.push({
                            entityId: itemId,
                            key: 'inventory',
                            reason: `${name} is no longer in inventory.`,
                            expected: qty,
                            actual: 0,
                            serverRecord: null,
                        });
                        continue;
                    }

                    if (
                        payload.expectedStock &&
                        payload.expectedStock[itemId] !== undefined &&
                        invItem.stock !== payload.expectedStock[itemId]
                    ) {
                        if (conflicts.length === 0) conflictCode = 'PRECONDITION_FAILED';
                        conflicts.push({
                            entityId: itemId,
                            key: 'inventory',
                            reason: `Stock for ${name} changed on another device (expected ${payload.expectedStock[itemId]}, available ${invItem.stock}).`,
                            expected: payload.expectedStock[itemId],
                            actual: invItem.stock,
                            serverRecord: invItem,
                        });
                        continue;
                    }

                    if (!isReturn) {
                        if (isSerialTrackedItem(invItem)) {
                            if (invItem.stock < 1 || qty > 1) {
                                if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                                conflicts.push({
                                    entityId: itemId,
                                    key: 'inventory',
                                    reason: `${name}${invItem.serialNumber ? ` (SN: ${invItem.serialNumber})` : ''} is out of stock (available: ${invItem.stock}, requested: ${qty}).`,
                                    expected: qty,
                                    actual: invItem.stock,
                                    serverRecord: invItem,
                                });
                                continue;
                            }
                        } else if (invItem.stock < qty) {
                            if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                            conflicts.push({
                                entityId: itemId,
                                key: 'inventory',
                                reason: `${name} has insufficient stock (available: ${invItem.stock}, requested: ${qty}).`,
                                expected: qty,
                                actual: invItem.stock,
                                serverRecord: invItem,
                            });
                            continue;
                        }
                        stockDeltas.set(itemId, { delta: -qty, name });
                    } else {
                        if (isSerialTrackedItem(invItem) && invItem.stock >= 1) {
                            if (conflicts.length === 0) conflictCode = 'DUPLICATE_SERIAL';
                            conflicts.push({
                                entityId: itemId,
                                key: 'inventory',
                                reason: `${name} (SN: ${invItem.serialNumber}) is already in stock.`,
                                expected: 0,
                                actual: invItem.stock,
                                serverRecord: invItem,
                            });
                            continue;
                        }
                        stockDeltas.set(itemId, { delta: qty, name });
                    }
                }
            }
        } else {
            // mode === 'update'
            existingTx = transactions.find(t => t.id === tx.id);
            if (!existingTx) {
                conflictCode = 'ENTITY_NOT_FOUND';
                conflicts.push({
                    entityId: tx.id,
                    key: 'transactions',
                    reason: `Transaction "${tx.id}" was not found on the server.`,
                    serverRecord: null,
                });
            } else {
                const wasQuotation = isNonSaleStatus(existingTx.status);
                const isNowSale = isFinalizedSaleStatus(tx.status);
                const wasReturn = existingTx.type === 'Return';
                const isNowReturn = tx.type === 'Return';

                const origQtyMap = new Map<string, { qty: number; name: string }>();
                for (const i of existingTx.items) {
                    if (i.isCustom || i.isBuyback) continue;
                    const prev = origQtyMap.get(i.id);
                    origQtyMap.set(i.id, { qty: (prev?.qty ?? 0) + i.quantity, name: i.name });
                }

                const updQtyMap = new Map<string, { qty: number; name: string }>();
                for (const i of tx.items) {
                    if (i.isCustom || i.isBuyback) continue;
                    const prev = updQtyMap.get(i.id);
                    updQtyMap.set(i.id, { qty: (prev?.qty ?? 0) + i.quantity, name: i.name });
                }

                const allItemIds = new Set([...origQtyMap.keys(), ...updQtyMap.keys()]);
                for (const itemId of allItemIds) {
                    const origEntry = origQtyMap.get(itemId);
                    const updEntry = updQtyMap.get(itemId);
                    const origQty = origEntry?.qty ?? 0;
                    const updQty = updEntry?.qty ?? 0;
                    const itemName = updEntry?.name ?? origEntry?.name ?? itemId;

                    const origEffect = wasQuotation ? 0 : (wasReturn ? origQty : -origQty);
                    const updEffect = isNowSale ? (isNowReturn ? updQty : -updQty) : 0;
                    const delta = updEffect - origEffect;
                    if (delta === 0) continue;

                    const invItem = inventory.find(i => i.id === itemId);
                    if (!invItem) {
                        if (delta < 0) {
                            if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                            conflicts.push({
                                entityId: itemId,
                                key: 'inventory',
                                reason: `${itemName} is no longer in inventory.`,
                                expected: -delta,
                                actual: 0,
                                serverRecord: null,
                            });
                        }
                        continue;
                    }

                    if (invItem.stock + delta < 0) {
                        if (conflicts.length === 0) conflictCode = 'INSUFFICIENT_STOCK';
                        conflicts.push({
                            entityId: itemId,
                            key: 'inventory',
                            reason: `${itemName}${invItem.serialNumber ? ` (SN: ${invItem.serialNumber})` : ''} has insufficient stock (available: ${invItem.stock}, needed: ${-delta}).`,
                            expected: -delta,
                            actual: invItem.stock,
                            serverRecord: invItem,
                        });
                        continue;
                    }

                    if (isSerialTrackedItem(invItem) && invItem.stock + delta > 1) {
                        if (conflicts.length === 0) conflictCode = 'DUPLICATE_SERIAL';
                        conflicts.push({
                            entityId: itemId,
                            key: 'inventory',
                            reason: `${itemName} (SN: ${invItem.serialNumber}) is already in stock.`,
                            expected: 0,
                            actual: invItem.stock,
                            serverRecord: invItem,
                        });
                        continue;
                    }

                    stockDeltas.set(itemId, { delta, name: itemName });
                }
            }
        }

        if (conflicts.length > 0) {
            return {
                ok: false,
                error: conflicts.map(c => c.reason).join(' '),
                code: conflictCode,
                conflicts,
                collections: currentCollections(),
            };
        }

        // All validations passed — apply all 5 collection mutations atomically.
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const convertedFromQuotationId = mode === 'create' ? payload.convertedFromQuotationId : undefined;
        const nextTransactions =
            mode === 'create'
                ? [
                    tx,
                    ...(convertedFromQuotationId
                        ? transactions.map(t =>
                            t.id === convertedFromQuotationId
                                ? { ...t, status: 'Converted' as const, convertedToTransactionId: tx.id }
                                : t
                        )
                        : transactions),
                ]
                : transactions.map(t => (t.id === tx.id ? tx : t));

        let nextInventory = inventory;
        let nextInventoryLogs = inventoryLogs;
        let inventoryChanged = false;
        let logsChanged = false;

        if (stockDeltas.size > 0) {
            const newLogs: InventoryLog[] = [];
            let logIdx = 0;
            const isReturn = tx.type === 'Return';
            const wasQuotation = existingTx ? isNonSaleStatus(existingTx.status) : false;

            nextInventory = normalizeInventoryArray(
                inventory.map(invItem => {
                    const entry = stockDeltas.get(invItem.id);
                    if (!entry) return invItem;
                    const newStock = isSerialTrackedItem(invItem)
                        ? clampSerialStock(invItem.stock + entry.delta)
                        : invItem.stock + entry.delta;
                    const reason =
                        mode === 'create'
                            ? (convertedFromQuotationId
                                ? 'Sale from Quotation'
                                : (isReturn ? 'Sales Return' : 'Sale'))
                            : (wasQuotation ? 'Sale from Quotation' : 'Sale Updated');
                    newLogs.push({
                        id: `LOG-${nowMs}-${logIdx++}-${Math.random().toString(36).slice(2, 6)}`,
                        date: nowIso,
                        inventoryItemId: invItem.id,
                        productName: productNames[invItem.productTypeId] || entry.name || 'Unknown Product',
                        change: newStock - invItem.stock,
                        newQuantity: newStock,
                        reason,
                        referenceId: tx.id,
                    });
                    return { ...invItem, stock: newStock };
                })
            );
            inventoryChanged = true;
            if (newLogs.length > 0) {
                nextInventoryLogs = [...newLogs, ...inventoryLogs].slice(0, MAX_INVENTORY_LOGS);
                logsChanged = true;
            }
        }

        let nextWarrantyLogs = warrantyLogs;
        let wtyChanged = false;
        if (mode === 'create') {
            if (!isNonSaleStatus(tx.status)) {
                if (tx.type === 'Return' && tx.originalTransactionId) {
                    const returnedSerials = new Set(
                        tx.items.flatMap(item => parseTransactionSerials(item.serialNumbers))
                    );
                    if (returnedSerials.size > 0) {
                        const filtered = warrantyLogs.filter(
                            log =>
                                !(
                                    log.transactionId === tx.originalTransactionId &&
                                    returnedSerials.has(log.serialNumber)
                                )
                        );
                        if (filtered.length !== warrantyLogs.length) {
                            nextWarrantyLogs = filtered;
                            wtyChanged = true;
                        }
                    }
                } else if (tx.type !== 'Return') {
                    const addedWty = buildWarrantyLogsForTransaction(tx, nowMs);
                    if (addedWty.length > 0) {
                        nextWarrantyLogs = [...warrantyLogs, ...addedWty];
                        wtyChanged = true;
                    }
                }
            }
        } else {
            // mode === 'update'
            const isNowSale = isFinalizedSaleStatus(tx.status);
            const withoutOld = warrantyLogs.filter(log => log.transactionId !== tx.id);
            const addedWty = isNowSale && tx.type !== 'Return' ? buildWarrantyLogsForTransaction(tx, nowMs) : [];
            if (withoutOld.length !== warrantyLogs.length || addedWty.length > 0) {
                nextWarrantyLogs = [...withoutOld, ...addedWty];
                wtyChanged = true;
            }
        }

        let nextScrapInventory = scrapInventory;
        let scrapChanged = false;
        const shouldCreateBuybacks =
            (mode === 'create' && !isNonSaleStatus(tx.status)) ||
            (mode === 'update' && existingTx !== undefined && isNonSaleStatus(existingTx.status) && isFinalizedSaleStatus(tx.status));
        if (shouldCreateBuybacks) {
            const existingSourceScrap = scrapInventory.some(s => s.sourceTransactionId === tx.id);
            if (!existingSourceScrap) {
                const newScrap: ScrapItem[] = [];
                let scrapIdx = 0;
                for (const item of tx.items) {
                    if (item.isBuyback) {
                        newScrap.push({
                            id: `SCRAP${nowMs}-${scrapIdx++}`,
                            date: tx.date,
                            sourceTransactionId: tx.id,
                            productName: `${item.buybackBrand || 'Unknown'} ${item.buybackCapacity || ''} ${item.buybackSerialNumber ? `(SN: ${item.buybackSerialNumber})` : ''}`.trim(),
                            category: item.buybackCapacity?.includes('Ah') ? 'Battery' : 'Other',
                            quantity: item.quantity,
                            purchasePrice: Math.abs(item.price),
                            status: 'In Stock',
                            notes: `Buyback from ${tx.customerName}`,
                        });
                    }
                }
                if (newScrap.length > 0) {
                    nextScrapInventory = [...scrapInventory, ...newScrap];
                    scrapChanged = true;
                }
            }
        }

        // Persist all updated collections inside this single SQLite transaction.
        const savedTx = setData('transactions', nextTransactions);
        const savedInvVersion = inventoryChanged ? setData('inventory', nextInventory).version : invVersion;
        const savedLogsVersion = logsChanged ? setData('inventoryLogs', nextInventoryLogs).version : logsVersion;
        const savedWtyVersion = wtyChanged ? setData('warrantyLogs', nextWarrantyLogs).version : wtyVersion;
        const savedScrapVersion = scrapChanged ? setData('scrapInventory', nextScrapInventory).version : scrapVersion;

        return {
            ok: true,
            transaction: tx,
            collections: {
                transactions: { data: nextTransactions, version: savedTx.version },
                inventory: { data: nextInventory, version: savedInvVersion },
                inventoryLogs: { data: nextInventoryLogs, version: savedLogsVersion },
                warrantyLogs: { data: nextWarrantyLogs, version: savedWtyVersion },
                scrapInventory: { data: nextScrapInventory, version: savedScrapVersion },
            },
        };
    });

    return run.immediate();
}

export function getAllData(): Record<string, unknown> {
    const rows = db.prepare('SELECT key, value FROM app_data').all() as { key: string; value: string }[];
    const result: Record<string, unknown> = {};
    for (const row of rows) {
        if (row.key.startsWith('_')) continue;
        result[row.key] = JSON.parse(row.value);
    }
    return result;
}

/** Current OCC versions for every public collection (boot hydration fast path). */
export function getAllDataVersions(): Record<string, number> {
    const rows = db.prepare('SELECT key, version FROM app_data').all() as { key: string; version: number }[];
    const result: Record<string, number> = {};
    for (const row of rows) {
        if (row.key.startsWith('_')) continue;
        result[row.key] = row.version;
    }
    return result;
}

export function setBulkData(data: Record<string, unknown>): void {
    const insert = db.transaction((entries: [string, unknown][]) => {
        for (const [key, value] of entries) {
            setData(key, value);
        }
    });
    insert(Object.entries(data));
}

/**
 * Execute a multi-collection mutation inside a SQLite BEGIN IMMEDIATE
 * transaction so concurrent writers serialize cleanly and any thrown error
 * rolls back all reads/writes (including audit_log entries) atomically.
 */
export function runImmediateTransaction<T>(fn: () => T): T {
    const txn = db.transaction(fn);
    return txn.immediate();
}

export function clearAllData(): void {
    db.prepare(`DELETE FROM app_data WHERE substr(key, 1, 1) != '_'`).run();
}

// ---------------------------------------------------------------------------
// Server-side append-only audit trail
// ---------------------------------------------------------------------------

export interface AuditEntryInput {
    userId?: number;
    username: string;
    role: string;
    action: string;
    entityType?: string;
    entityId?: string;
    details?: string;
    snapshot?: string;
}

export function appendAuditLog(entry: AuditEntryInput): number {
    const result = db.prepare(`
        INSERT INTO audit_log (ts, user_id, username, role, action, entity_type, entity_id, details, snapshot)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        new Date().toISOString(),
        entry.userId ?? null,
        entry.username,
        entry.role,
        entry.action,
        entry.entityType ?? null,
        entry.entityId ?? null,
        entry.details ?? null,
        entry.snapshot ?? null
    );
    return Number(result.lastInsertRowid);
}

export function listAuditLogs(limit: number, offset: number): Record<string, unknown>[] {
    return db.prepare(`
        SELECT id, ts, username, role, action, entity_type, entity_id, details
        FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(limit, offset) as Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Backups and pre-destructive snapshots
// ---------------------------------------------------------------------------

/**
 * Online backup via better-sqlite3 (safe while WAL is active).
 * Returns the absolute backup file path.
 */
export async function backupDatabase(label = 'manual'): Promise<string> {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(BACKUP_DIR, `bsms-${stamp}-${label}.sqlite`);

    await db.backup(dest);
    pruneBackups();
    return dest;
}

function pruneBackups(): void {
    const files = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.endsWith('.sqlite'))
        .map(f => ({ f, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(MAX_BACKUPS)) {
        try { fs.unlinkSync(path.join(BACKUP_DIR, old.f)); } catch { /* best effort */ }
    }
}

export function listBackups(): { name: string; sizeBytes: number; createdAt: string }[] {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    return fs.readdirSync(BACKUP_DIR)
        .filter(f => f.endsWith('.sqlite'))
        .map(f => {
            const stat = fs.statSync(path.join(BACKUP_DIR, f));
            return { name: f, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Snapshot every collection into underscore-prefixed keys before a destructive
 * operation (import/reset). Kept out of GET /api/data by the '_' convention.
 */
export function createDataSnapshot(reason: string): string {
    const stamp = new Date().toISOString();
    // Millisecond timestamps collide when several destructive ops run in one
    // tick — add a short random suffix so every snapshot is its own row.
    const snapKey = `_snapshot_${stamp}_${Math.random().toString(36).slice(2, 6)}`;
    const payload = { reason, at: stamp, data: getAllData() };
    setData(snapKey, payload);

    pruneSnapshots();
    return snapKey;
}

function pruneSnapshots(): void {
    const rows = db.prepare(`SELECT key FROM app_data WHERE key LIKE '_snapshot_%' ORDER BY key DESC`).all() as
        { key: string }[];
    for (const row of rows.slice(MAX_SNAPSHOTS)) {
        db.prepare('DELETE FROM app_data WHERE key = ?').run(row.key);
    }
}

export function closeDb(): void {
    if (db) {
        try {
            db.pragma('wal_checkpoint(TRUNCATE)');
            db.close();
        } catch (err) {
            console.error('[db] Error closing database:', err instanceof Error ? err.message : err);
        }
    }
}

export function seedUsersIfEmpty(): void {
    if (countUsers() > 0) return;

    const admin = createUser('admin', 'admin123', 'Admin', 'admin');
    const staff = createUser('staff', 'staff123', 'Staff', 'staff');
    // Seeded default credentials must be rotated before the app is usable.
    db.prepare('UPDATE users SET must_change_password = 1 WHERE id IN (?, ?)').run(admin.id, staff.id);
    console.warn('Seeded default users: admin/admin123, staff/staff123 — these accounts MUST change their password on first login.');
}
