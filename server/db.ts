import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { hashPassword } from './passwords.js';
import {
    createBackupStore,
    type BackupListItem,
    type BackupManifest,
    type BackupStore,
    type BackupTier,
} from './backups.js';
import { purgeSecrets, readConfigGeminiKey, stripConfigSecrets } from './security/configSecrets.js';
import { ensureSecureDir, ensureSecureFile } from './security/fileModes.js';
import { backfillLegacyDefaults } from './legacyDefaults.js';
import { CLOSE_COLLECTION_TYPES, LEDGER_SCHEMA, createLedgerStore, type LedgerStore } from './ledgerStore.js';
import { DEFAULT_EXPENSE_CATEGORIES, migrateLegacyExpenses } from '../utils/expenses.js';
import type { Expense } from '../types.js';

export { computeFileSha256, verifySqliteFile } from './backups.js';
export {
    DEFAULT_SALE_QUEUE_CLAIM_TTL_MS,
    normalizeFirmScopeDb,
    normalizeImportedPeriodClose,
    serializePeriodCloseRow,
    type DbPeriodCloseRow,
    type PeriodCloseInput,
    type PeriodCloseLockInfo,
    type PeriodCloseType,
    type SaleQueueRow,
} from './ledgerStore.js';

const MAX_SNAPSHOTS = 5;
export type WorkspaceId = 'live' | 'demo';

export interface WorkspaceMeta {
    provisioned: boolean;
    activeMode: WorkspaceId;
    provisionedAt?: string;
    financialYearStart?: string;
    setupChecklistDismissed?: boolean;
    demoSeededAt?: string;
}

const WORKSPACE_META_KEY = '_workspace_meta';
/** Collections the old client saved on its own, without anyone entering data. */
const HOUSEKEEPING_KEYS = new Set(['appNotifications', 'notificationSyncKey']);
const DEMO_SNAPSHOT_PREFIX = '_snapshot_demo_';
/** Newest first by timestamp; older builds wrote keys without a workspace part. */
const SNAPSHOT_ORDER = `ORDER BY replace(replace(key, '_snapshot_live_', '_snapshot_'), '_snapshot_demo_', '_snapshot_') DESC`;

const SAFE_SNAPSHOT_KEY_RE = /^_snapshot_[A-Za-z0-9:._-]+$/;
const SESSION_PRUNE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_PRUNE_BATCH_SIZE = 500;

export interface DbOptions {
    dataDir?: string;
    dbPath?: string;
}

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

export type SessionScope = 'full' | 'password_change_only';

export interface DbSession {
    id: number;
    token_hash: string;
    user_id: number;
    scope: SessionScope;
    created_at: string;
    last_active_at: string;
    expires_at: string;
    revoked_at: string | null;
    user_agent: string | null;
}

export type UserUpdateErrorCode = 'INVALID_PASSWORD' | 'LAST_ACTIVE_ADMIN';

export class UserUpdateError extends Error {
    readonly code: UserUpdateErrorCode;
    constructor(code: UserUpdateErrorCode, message: string) {
        super(message);
        this.name = 'UserUpdateError';
        this.code = code;
    }
}

interface LegacyStoreFile {
    users: DbUser[];
    data: Record<string, unknown>;
    nextUserId: number;
}

export type DataEnvelope<T = unknown> = { value: T; version: number };

export const AUDIT_GENESIS_HASH = '0'.repeat(64);

export type AuditSource = 'server' | 'client';

export interface AuditEntryInput {
    userId?: number;
    username: string;
    role: string;
    source?: AuditSource;
    action: string;
    entityType?: string;
    entityId?: string;
    details?: string;
    snapshot?: string;
}

export interface AuditLogRow {
    id: number;
    ts: string;
    user_id: number | null;
    username: string;
    role: string;
    source: string;
    action: string;
    entity_type: string | null;
    entity_id: string | null;
    details: string | null;
    snapshot: string | null;
    /** Set by the paginated listing, which leaves the snapshot itself out. */
    has_snapshot?: number;
    prev_hash: string | null;
    entry_hash: string | null;
}

export interface AuditLogFilters {
    action?: string;
    source?: AuditSource;
    username?: string;
    search?: string;
}

export interface AuditChainVerification {
    valid: boolean;
    checkedCount: number;
    legacyCount: number;
    firstBrokenId: number | null;
    headHash: string | null;
}

export function computeAuditEntryHash(fields: {
    prev_hash: string;
    ts: string;
    user_id: number | null;
    username: string;
    role: string;
    source: string;
    action: string;
    entity_type: string | null;
    entity_id: string | null;
    details: string | null;
    snapshot: string | null;
}): string {
    const canonical = JSON.stringify([
        fields.prev_hash,
        fields.ts,
        fields.user_id ?? null,
        fields.username,
        fields.role,
        fields.source,
        fields.action,
        fields.entity_type ?? null,
        fields.entity_id ?? null,
        fields.details ?? null,
        fields.snapshot ?? null,
    ]);
    return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * SQLite stores UTF-8, so a lone surrogate (e.g. an emoji cut in half by a
 * length limit) comes back as U+FFFD. Normalise before hashing or the row
 * would later look tampered with.
 */
function wellFormed(value: string): string {
    return Buffer.from(value, 'utf8').toString('utf8');
}

function buildAuditWhereClause(filters?: AuditLogFilters): { whereSql: string; params: unknown[] } {
    if (!filters) return { whereSql: '', params: [] };
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.action) {
        clauses.push('action = ?');
        params.push(filters.action);
    }
    if (filters.source) {
        clauses.push('source = ?');
        params.push(filters.source);
    }
    if (filters.username) {
        clauses.push('LOWER(username) = LOWER(?)');
        params.push(filters.username);
    }
    if (filters.search) {
        const pattern = `%${filters.search}%`;
        clauses.push('(username LIKE ? OR action LIKE ? OR entity_type LIKE ? OR entity_id LIKE ? OR details LIKE ?)');
        params.push(pattern, pattern, pattern, pattern, pattern);
    }

    return {
        whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params,
    };
}

const MAX_COMPLIANCE_ERROR_HISTORY = 20;

export interface EInvoiceErrorRecord {
    code: string;
    message: string;
    httpStatus?: number;
    provider?: string;
    operation?: string;
    details?: Array<{ code: string; message: string }>;
    timestamp: string;
}

export interface DbEInvoiceRecord {
    transaction_id: string;
    irn: string | null;
    ack_no: string | null;
    ack_date: string | null;
    e_invoice_status: string;
    e_way_bill_no: string | null;
    e_way_bill_date: string | null;
    e_way_bill_status: string;
    cancel_reason_code: string | null;
    cancel_remarks: string | null;
    cancelled_at: string | null;
    eway_cancel_reason_code: string | null;
    eway_cancel_remarks: string | null;
    eway_cancelled_at: string | null;
    gsp_provider: string | null;
    last_error_code: string | null;
    last_error_message: string | null;
    last_error_details: string | null;
    last_error_at: string | null;
    error_history: string;
    created_at: string;
    updated_at: string;
}

export interface EInvoiceLedgerPatch {
    irn?: string | null;
    ackNo?: string | null;
    ackDate?: string | null;
    eInvoiceStatus?: string;
    eWayBillNo?: string | null;
    eWayBillDate?: string | null;
    eWayBillStatus?: string;
    cancelReasonCode?: string | null;
    cancelRemarks?: string | null;
    cancelledAt?: string | null;
    eWayCancelReasonCode?: string | null;
    eWayCancelRemarks?: string | null;
    eWayCancelledAt?: string | null;
    gspProvider?: string | null;
    error?: EInvoiceErrorRecord | null;
    clearLastError?: boolean;
}

export interface DataSnapshotSummary {
    key: string;
    reason: string;
    at: string;
    collectionCount: number;
    collections: string[];
}

export interface BulkVersionConflict {
    key: string;
    expected: number | undefined;
    actual: number;
}

export interface DbStore extends BackupStore, LedgerStore {
    readonly dataDir: string;
    readonly dbPath: string;
    init(): void;
    close(): void;
    seedUsersIfEmpty(): void;
    getUserByUsername(username: string): DbUser | undefined;
    getUserById(id: number): DbUser | undefined;
    listUsers(): DbUser[];
    countUsers(): number;
    createUser(username: string, password: string, displayName: string, role?: 'admin' | 'staff'): DbUser;
    updateUserPassword(id: number, passwordHash: string): void;
    clearMustChangePasswordFlag(id: number): void;
    updateUser(
        id: number,
        updates: { displayName?: string; role?: 'admin' | 'staff'; isActive?: boolean; password?: string }
    ): DbUser | undefined;
    createSession(params: {
        tokenHash: string;
        userId: number;
        scope: SessionScope;
        createdAt: string;
        lastActiveAt: string;
        expiresAt: string;
        userAgent?: string | null;
    }): DbSession;
    getSessionByTokenHash(tokenHash: string): DbSession | undefined;
    touchSessionActivity(sessionId: number, lastActiveAt: string): void;
    revokeSessionById(sessionId: number, revokedAt?: string): number;
    revokeAllUserSessions(
        userId: number,
        exceptSessionId?: number,
        revokedAt?: string,
    ): number;
    rotateUserSessionOnPasswordChange(params: {
        userId: number;
        passwordHash: string;
        newTokenHash: string;
        nowIso: string;
        expiresAt: string;
        userAgent?: string | null;
    }): DbSession;
    pruneExpiredSessions(nowMs?: number): number;
    /**
     * Collection helpers take bare names ('transactions') and address the ACTIVE
     * workspace. '_internal' keys and explicit 'live:x' / 'demo:x' keys are used as given.
     */
    getData<T = unknown>(key: string): DataEnvelope<T> | null;
    setData(
        key: string,
        value: unknown,
        expectedVersion?: number
    ): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' };
    putDataStrict(
        key: string,
        value: unknown,
        expectedVersion?: number
    ): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' };
    getAllData(): Record<string, unknown>;
    getAllDataVersions(): Record<string, number>;
    setBulkData(data: Record<string, unknown>): void;
    setBulkDataStrict(
        data: Record<string, unknown>,
        expectedVersions: Record<string, number>
    ): { ok: true; versions: Record<string, number> } | { ok: false; error: 'version_conflict'; conflicts: BulkVersionConflict[] };
    clearAllData(): void;
    getWorkspaceMeta(): WorkspaceMeta;
    setWorkspaceMeta(updates: Partial<WorkspaceMeta>): WorkspaceMeta;
    getActiveWorkspace(): WorkspaceId;
    getAllWorkspaceData(workspace: WorkspaceId): Record<string, unknown>;
    /** Makes `data` the whole content of a workspace. Versions keep rising so stale clients conflict. */
    replaceWorkspaceData(workspace: WorkspaceId, data: Record<string, unknown>): void;
    appendAuditLog(entry: AuditEntryInput): number;
    listAuditLogs(limit: number, offset: number): Record<string, unknown>[];
    getEInvoiceRecord(transactionId: string): DbEInvoiceRecord | null;
    upsertEInvoiceRecordWithAudit(
        transactionId: string,
        patch: EInvoiceLedgerPatch,
        auditEntry: AuditEntryInput
    ): { record: DbEInvoiceRecord; auditId: number };
    listAuditLogsFiltered(options: {
        limit: number;
        offset: number;
        filters?: AuditLogFilters;
    }): { rows: AuditLogRow[]; total: number };
    getAuditLogById(id: number): AuditLogRow | undefined;
    iterateAuditLogs(filters?: AuditLogFilters): IterableIterator<AuditLogRow>;
    verifyAuditChain(): AuditChainVerification;
    createDataSnapshot(reason: string): string;
    listDataSnapshots(): DataSnapshotSummary[];
    restoreDataSnapshot(
        key: string,
        allowedKeys: Set<string>,
        actor: string
    ): { ok: true; restoredKey: string; restoredCollections: string[]; safetySnapshotKey: string }
        | { ok: false; status: 400 | 404; error: string };
    readLegacySecretsRow(): Record<string, string> | null;
    deleteLegacySecretsRow(): void;
}

function resolveDefaultDataDir(): string {
    return process.env.BSMS_DATA_DIR
        ? path.resolve(process.env.BSMS_DATA_DIR)
        : path.resolve(process.cwd(), 'data');
}

export function createDb(options: DbOptions = {}): DbStore {
    const dataDir = options.dataDir
        ? path.resolve(options.dataDir)
        : resolveDefaultDataDir();
    const dbPath = options.dbPath
        ? path.resolve(options.dbPath)
        : (options.dataDir
            ? path.join(dataDir, 'bsms.sqlite')
            : (process.env.DATABASE_PATH || path.join(dataDir, 'bsms.sqlite')));
    const legacyStorePath = path.join(dataDir, 'store.json');

    let db: Database.Database | undefined;

    function requireDb(): Database.Database {
        if (!db) {
            throw new Error('Database not initialized. Call init() before accessing the store.');
        }
        return db;
    }

    function getDataRaw(key: string): unknown | null {
        const row = requireDb().prepare('SELECT value FROM app_data WHERE key = ?').get(key) as { value: string } | undefined;
        if (!row) return null;
        return JSON.parse(row.value);
    }

    function migrateSchema(): void {
        const handle = requireDb();
        const columns = (handle.prepare(`PRAGMA table_info(users)`).all() as { name: string }[]).map(c => c.name);
        if (!columns.includes('must_change_password')) {
            handle.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
        }

        // Add hash-chain and source columns to existing audit_log tables without
        // modifying pre-migration rows (which remain legacy with NULL hashes).
        const auditColumns = (handle.prepare(`PRAGMA table_info(audit_log)`).all() as { name: string }[]).map(c => c.name);
        if (!auditColumns.includes('source')) {
            handle.exec(`ALTER TABLE audit_log ADD COLUMN source TEXT NOT NULL DEFAULT 'server'`);
        }
        if (!auditColumns.includes('prev_hash')) {
            handle.exec(`ALTER TABLE audit_log ADD COLUMN prev_hash TEXT`);
        }
        if (!auditColumns.includes('entry_hash')) {
            handle.exec(`ALTER TABLE audit_log ADD COLUMN entry_hash TEXT`);
        }
    }

    /** Bare collection names belong to the active workspace. */
    function resolveKey(key: string): string {
        return /^(_|live:|demo:)/.test(key) ? key : `${storeApi.getActiveWorkspace()}:${key}`;
    }

    /** Moves collections saved by single-tenant builds into `live:`, keeping their versions. */
    function migrateToWorkspaces(): void {
        const handle = requireDb();
        const bareRows = handle.prepare(`
            SELECT key, value FROM app_data
            WHERE substr(key, 1, 1) != '_' AND substr(key, 1, 5) NOT IN ('live:', 'demo:')
        `).all() as { key: string; value: string }[];
        const isFirstRun = getDataRaw(WORKSPACE_META_KEY) === null;
        if (bareRows.length === 0 && !isFirstRun) return;

        const migrate = handle.transaction(() => {
            // Both forms exist only after running an older build again. The
            // workspace copy wins; keep the other one restorable.
            const superseded: Record<string, unknown> = {};
            for (const row of bareRows) {
                const target = `live:${row.key}`;
                if (getDataRaw(target) === null) {
                    handle.prepare('UPDATE app_data SET key = ? WHERE key = ?').run(target, row.key);
                } else {
                    superseded[row.key] = JSON.parse(row.value);
                    handle.prepare('DELETE FROM app_data WHERE key = ?').run(row.key);
                }
            }
            if (Object.keys(superseded).length > 0) saveSnapshot('live', 'saved by an older version', superseded);

            const live = storeApi.getAllWorkspaceData('live');
            const hasBooks = Object.keys(live).some(key => !HOUSEKEEPING_KEYS.has(key));
            if (isFirstRun && hasBooks) {
                for (const [key, value] of Object.entries(backfillLegacyDefaults(live))) {
                    storeApi.setData(`live:${key}`, value);
                }
            }
            storeApi.setWorkspaceMeta(hasBooks && !storeApi.getWorkspaceMeta().provisioned
                ? { provisioned: true, provisionedAt: new Date().toISOString() }
                : {});
        });
        migrate();
        if (bareRows.length > 0) {
            console.log(`Moved ${bareRows.length} collection(s) into the live workspace`);
        }
    }

    function saveSnapshot(workspace: WorkspaceId, reason: string, data: Record<string, unknown>): string {
        const stamp = new Date().toISOString();
        // Millisecond timestamps collide when several destructive ops run in one
        // tick — add a short random suffix so every snapshot is its own row.
        const snapKey = `_snapshot_${workspace}_${stamp}_${Math.random().toString(36).slice(2, 6)}`;
        if (data.config) data = { ...data, config: stripConfigSecrets(data.config) };
        storeApi.setData(snapKey, { workspace, reason, at: stamp, data });
        return snapKey;
    }

    function snapshotWorkspace(key: string): WorkspaceId {
        return key.startsWith(DEMO_SNAPSHOT_PREFIX) ? 'demo' : 'live';
    }

    function migrateFromLegacyJson(): void {
        const marker = getDataRaw('_migrated_from_json');
        if (marker) return;
        if (!fs.existsSync(legacyStorePath)) return;

        try {
            const handle = requireDb();
            const store = JSON.parse(fs.readFileSync(legacyStorePath, 'utf-8')) as LegacyStoreFile;

            for (const user of store.users || []) {
                const existing = storeApi.getUserByUsername(user.username);
                if (!existing) {
                    handle.prepare(`
                        INSERT INTO users (username, password_hash, display_name, role, is_active, created_at)
                        VALUES (?, ?, ?, ?, 1, ?)
                    `).run(user.username, user.password_hash, user.display_name, user.role, user.created_at);
                }
            }

            for (const [key, value] of Object.entries(store.data || {})) {
                storeApi.setData(key, value);
            }

            storeApi.setData('_migrated_from_json', { at: new Date().toISOString(), source: 'store.json' });
            fs.renameSync(legacyStorePath, `${legacyStorePath}.bak`);
            console.log('Migrated legacy store.json to SQLite');
        } catch (err) {
            console.error('Legacy JSON migration failed:', err);
        }
    }

    /**
     * One-time idempotent migration that converts legacy flat Expense records
     * into single-line non-GST vouchers and seeds default Expense Categories
     * across both workspaces without losing historical dates, amounts, or methods.
     */
    function migrateExpensesToVouchers(): void {
        for (const ws of ['live', 'demo'] as const) {
            const expKey = `${ws}:expenses`;
            const rawExpenses = getDataRaw(expKey);
            if (Array.isArray(rawExpenses) && rawExpenses.length > 0) {
                const { expenses: migrated, migratedCount } = migrateLegacyExpenses(rawExpenses as Expense[]);
                if (migratedCount > 0) {
                    storeApi.setData(expKey, migrated);
                }
            }
            const catKey = `${ws}:expenseCategories`;
            const rawCats = getDataRaw(catKey);
            if (!Array.isArray(rawCats) || rawCats.length === 0) {
                storeApi.setData(catKey, DEFAULT_EXPENSE_CATEGORIES);
            }
        }
    }

    function writeAuditArchiveForBackup(backupBasePath: string): { archivePath: string; manifestPath: string } {
        const archivePath = `${backupBasePath}.audit.jsonl`;
        const manifestPath = `${backupBasePath}.audit.sha256.json`;
        const hasher = crypto.createHash('sha256');
        let entryCount = 0;
        let headHash: string | null = null;

        const fd = fs.openSync(archivePath, 'w', 0o600);
        try {
            for (const row of storeApi.iterateAuditLogs()) {
                const line = JSON.stringify({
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
                }) + '\n';
                const buf = Buffer.from(line, 'utf8');
                fs.writeSync(fd, buf);
                hasher.update(buf);
                entryCount += 1;
                if (row.entry_hash) {
                    headHash = row.entry_hash;
                }
            }
        } finally {
            fs.closeSync(fd);
        }

        const manifest = {
            createdAt: new Date().toISOString(),
            backupFile: path.basename(`${backupBasePath}.sqlite`),
            archiveFile: path.basename(archivePath),
            algorithm: 'sha256',
            sha256: hasher.digest('hex'),
            entryCount,
            headHash,
        };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });

        return { archivePath, manifestPath };
    }

    const { applyPendingRestoreIfPresent, ...backupStore } = createBackupStore({
        dataDir,
        dbPath,
        requireDb,
        writeAuditArchive: writeAuditArchiveForBackup,
    });

    /** Each workspace has its own quota, so demo resets never evict live snapshots. */
    function pruneSnapshots(workspace: WorkspaceId): void {
        const handle = requireDb();
        const rows = handle.prepare(`SELECT key FROM app_data WHERE key LIKE '_snapshot_%' ${SNAPSHOT_ORDER}`).all() as
            { key: string }[];
        for (const row of rows.filter(r => snapshotWorkspace(r.key) === workspace).slice(MAX_SNAPSHOTS)) {
            handle.prepare('DELETE FROM app_data WHERE key = ?').run(row.key);
        }
    }

    const ledgerStore = createLedgerStore({ requireDb, store: () => storeApi });

    const storeApi: DbStore = {
        dataDir,
        dbPath,
        ...backupStore,
        ...ledgerStore,

        init(): void {
            ensureSecureDir(dataDir);
            const dbDir = path.dirname(dbPath);
            if (!fs.existsSync(dbDir)) {
                fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
            }

            const appliedRestore = applyPendingRestoreIfPresent();

            db = new Database(dbPath);
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.pragma('busy_timeout = 5000');
            for (const suffix of ['', '-wal', '-shm']) ensureSecureFile(`${dbPath}${suffix}`);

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
                    source TEXT NOT NULL DEFAULT 'server',
                    action TEXT NOT NULL,
                    entity_type TEXT,
                    entity_id TEXT,
                    details TEXT,
                    snapshot TEXT,
                    prev_hash TEXT,
                    entry_hash TEXT
                );
                CREATE TABLE IF NOT EXISTS einvoice_records (
                    transaction_id TEXT PRIMARY KEY,
                    irn TEXT,
                    ack_no TEXT,
                    ack_date TEXT,
                    e_invoice_status TEXT NOT NULL DEFAULT 'Not Generated',
                    e_way_bill_no TEXT,
                    e_way_bill_date TEXT,
                    e_way_bill_status TEXT NOT NULL DEFAULT 'Not Generated',
                    cancel_reason_code TEXT,
                    cancel_remarks TEXT,
                    cancelled_at TEXT,
                    eway_cancel_reason_code TEXT,
                    eway_cancel_remarks TEXT,
                    eway_cancelled_at TEXT,
                    gsp_provider TEXT,
                    last_error_code TEXT,
                    last_error_message TEXT,
                    last_error_details TEXT,
                    last_error_at TEXT,
                    error_history TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_hash TEXT UNIQUE NOT NULL,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    scope TEXT NOT NULL DEFAULT 'full',
                    created_at TEXT NOT NULL,
                    last_active_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    revoked_at TEXT,
                    user_agent TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
                CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
            `);

            db.exec(LEDGER_SCHEMA);

            // Append-only enforcement at the database level: no UPDATE or DELETE can ever succeed.
            db.exec(`
                CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
                BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
                CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
                BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
            `);

            migrateSchema();
            migrateFromLegacyJson();
            migrateToWorkspaces();
            ledgerStore.migrateLegacyCloseCollections();
            migrateExpensesToVouchers();

            if (appliedRestore) {
                // Everyone signs in again: the copy may hold sessions revoked since.
                db.exec('DELETE FROM sessions');
                try {
                    storeApi.appendAuditLog({
                        username: appliedRestore.stagedBy || 'system',
                        role: 'admin',
                        action: 'BACKUP_RESTORE_APPLIED',
                        entityType: 'Database',
                        entityId: appliedRestore.backupName,
                        details: `Applied staged restore from ${appliedRestore.backupName}`
                            + (appliedRestore.preRestoreBackup ? ` (pre-restore safety copy: ${appliedRestore.preRestoreBackup})` : ''),
                    });
                } catch (err) {
                    console.warn('[restore] Failed to write restore audit entry:', err instanceof Error ? err.message : err);
                }
            }
        },

        close(): void {
            if (db) {
                try {
                    db.pragma('wal_checkpoint(TRUNCATE)');
                    db.close();
                } catch (err) {
                    console.error('[db] Error closing database:', err instanceof Error ? err.message : err);
                } finally {
                    db = undefined;
                }
            }
        },

        seedUsersIfEmpty(): void {
            if (storeApi.countUsers() > 0) return;

            const admin = storeApi.createUser('admin', 'admin123', 'Admin', 'admin');
            const staff = storeApi.createUser('staff', 'staff123', 'Staff', 'staff');
            // Seeded default credentials must be rotated before the app is usable.
            requireDb().prepare('UPDATE users SET must_change_password = 1 WHERE id IN (?, ?)').run(admin.id, staff.id);
            console.warn('Seeded default users: admin/admin123, staff/staff123 — these accounts MUST change their password on first login.');
        },

        getUserByUsername(username: string): DbUser | undefined {
            return requireDb().prepare('SELECT * FROM users WHERE username = ?').get(username) as DbUser | undefined;
        },

        getUserById(id: number): DbUser | undefined {
            return requireDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as DbUser | undefined;
        },

        listUsers(): DbUser[] {
            return requireDb().prepare('SELECT * FROM users ORDER BY created_at ASC').all() as DbUser[];
        },

        countUsers(): number {
            const row = requireDb().prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
            return row.c;
        },

        createUser(
            username: string,
            password: string,
            displayName: string,
            role: 'admin' | 'staff' = 'staff'
        ): DbUser {
            const now = new Date().toISOString();
            const result = requireDb().prepare(`
                INSERT INTO users (username, password_hash, display_name, role, is_active, created_at)
                VALUES (?, ?, ?, ?, 1, ?)
            `).run(username, hashPassword(password), displayName, role, now);

            return storeApi.getUserById(Number(result.lastInsertRowid))!;
        },

        updateUserPassword(id: number, passwordHash: string): void {
            requireDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
        },

        clearMustChangePasswordFlag(id: number): void {
            requireDb().prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(id);
        },

        updateUser(
            id: number,
            updates: { displayName?: string; role?: 'admin' | 'staff'; isActive?: boolean; password?: string }
        ): DbUser | undefined {
            let passwordHash: string | undefined;
            if (updates.password !== undefined) {
                if (typeof updates.password !== 'string' || updates.password.length < 6) {
                    throw new UserUpdateError('INVALID_PASSWORD', 'Password must be at least 6 characters');
                }
                passwordHash = hashPassword(updates.password);
            }

            const handle = requireDb();
            const applyUpdate = handle.transaction((): DbUser | undefined => {
                const user = storeApi.getUserById(id);
                if (!user) return undefined;

                const displayName = updates.displayName ?? user.display_name;
                const role = updates.role ?? user.role;
                const isActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : user.is_active;

                const removesActiveAdmin =
                    user.role === 'admin' && user.is_active === 1 && (role !== 'admin' || isActive !== 1);
                if (removesActiveAdmin) {
                    const row = handle
                        .prepare(`SELECT COUNT(*) as c FROM users WHERE role = 'admin' AND is_active = 1`)
                        .get() as { c: number };
                    if (row.c <= 1) {
                        throw new UserUpdateError(
                            'LAST_ACTIVE_ADMIN',
                            'Cannot demote or deactivate the last active admin'
                        );
                    }
                }

                if (passwordHash !== undefined) {
                    // Admin-set passwords force a change on next login.
                    handle.prepare(`
                        UPDATE users SET display_name = ?, role = ?, is_active = ?, password_hash = ?, must_change_password = 1 WHERE id = ?
                    `).run(displayName, role, isActive, passwordHash, id);
                } else {
                    handle.prepare(`
                        UPDATE users SET display_name = ?, role = ?, is_active = ? WHERE id = ?
                    `).run(displayName, role, isActive, id);
                }

                // A password reset or deactivation must end every live session at once.
                if (passwordHash !== undefined || updates.isActive === false) {
                    storeApi.revokeAllUserSessions(id);
                }

                return storeApi.getUserById(id);
            });

            return applyUpdate.immediate();
        },

        createSession(params: {
            tokenHash: string;
            userId: number;
            scope: SessionScope;
            createdAt: string;
            lastActiveAt: string;
            expiresAt: string;
            userAgent?: string | null;
        }): DbSession {
            const result = requireDb().prepare(`
                INSERT INTO sessions (token_hash, user_id, scope, created_at, last_active_at, expires_at, revoked_at, user_agent)
                VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
            `).run(
                params.tokenHash,
                params.userId,
                params.scope,
                params.createdAt,
                params.lastActiveAt,
                params.expiresAt,
                params.userAgent ?? null,
            );
            return requireDb().prepare('SELECT * FROM sessions WHERE id = ?').get(Number(result.lastInsertRowid)) as DbSession;
        },

        getSessionByTokenHash(tokenHash: string): DbSession | undefined {
            return requireDb().prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash) as DbSession | undefined;
        },

        touchSessionActivity(sessionId: number, lastActiveAt: string): void {
            requireDb().prepare(`
                UPDATE sessions SET last_active_at = ?
                WHERE id = ? AND revoked_at IS NULL
            `).run(lastActiveAt, sessionId);
        },

        revokeSessionById(sessionId: number, revokedAt = new Date().toISOString()): number {
            const result = requireDb().prepare(`
                UPDATE sessions SET revoked_at = ?
                WHERE id = ? AND revoked_at IS NULL
            `).run(revokedAt, sessionId);
            return result.changes;
        },

        revokeAllUserSessions(
            userId: number,
            exceptSessionId?: number,
            revokedAt = new Date().toISOString(),
        ): number {
            if (exceptSessionId !== undefined) {
                const result = requireDb().prepare(`
                    UPDATE sessions SET revoked_at = ?
                    WHERE user_id = ? AND id != ? AND revoked_at IS NULL
                `).run(revokedAt, userId, exceptSessionId);
                return result.changes;
            }
            const result = requireDb().prepare(`
                UPDATE sessions SET revoked_at = ?
                WHERE user_id = ? AND revoked_at IS NULL
            `).run(revokedAt, userId);
            return result.changes;
        },

        /**
         * Atomically updates the user's password, clears must_change_password, revokes
         * every prior session (including the caller's old token), and creates a new
         * full-scope session for the active device.
         */
        rotateUserSessionOnPasswordChange(params: {
            userId: number;
            passwordHash: string;
            newTokenHash: string;
            nowIso: string;
            expiresAt: string;
            userAgent?: string | null;
        }): DbSession {
            const tx = requireDb().transaction(() => {
                requireDb().prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?')
                    .run(params.passwordHash, params.userId);
                requireDb().prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
                    .run(params.nowIso, params.userId);
                return storeApi.createSession({
                    tokenHash: params.newTokenHash,
                    userId: params.userId,
                    scope: 'full',
                    createdAt: params.nowIso,
                    lastActiveAt: params.nowIso,
                    expiresAt: params.expiresAt,
                    userAgent: params.userAgent ?? null,
                });
            });
            return tx();
        },

        /**
         * Deletes expired or revoked session rows older than 7 days in bounded batches
         * so WAL writers are never stalled.
         */
        pruneExpiredSessions(nowMs = Date.now()): number {
            const cutoffIso = new Date(nowMs - SESSION_PRUNE_RETENTION_MS).toISOString();
            const stmt = requireDb().prepare(`
                DELETE FROM sessions
                WHERE id IN (
                    SELECT id FROM sessions
                    WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
                       OR expires_at < ?
                    LIMIT ?
                )
            `);
            let totalDeleted = 0;
            while (true) {
                const result = stmt.run(cutoffIso, cutoffIso, SESSION_PRUNE_BATCH_SIZE);
                totalDeleted += result.changes;
                if (result.changes < SESSION_PRUNE_BATCH_SIZE) break;
            }
            return totalDeleted;
        },

        getData<T = unknown>(key: string): DataEnvelope<T> | null {
            key = resolveKey(key);
            const row = requireDb().prepare('SELECT value, version FROM app_data WHERE key = ?').get(key) as
                | { value: string; version: number }
                | undefined;
            if (!row) return null;
            return { value: JSON.parse(row.value) as T, version: row.version };
        },

        setData(
            key: string,
            value: unknown,
            expectedVersion?: number
        ): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
            key = resolveKey(key);
            const handle = requireDb();
            const now = new Date().toISOString();
            const json = JSON.stringify(value);

            if (expectedVersion !== undefined) {
                const result = handle.prepare(`
                    UPDATE app_data SET value = ?, version = version + 1, updated_at = ?
                    WHERE key = ? AND version = ?
                `).run(json, now, key, expectedVersion);

                if (result.changes === 0) {
                    const current = handle.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                        | { version: number }
                        | undefined;
                    return { ok: false, version: current?.version ?? 0, error: 'version_conflict' };
                }
                return { ok: true, version: expectedVersion + 1 };
            }

            handle.prepare(`
                INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, 1, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    version = app_data.version + 1,
                    updated_at = excluded.updated_at
            `).run(key, json, now);

            const row = handle.prepare('SELECT version FROM app_data WHERE key = ?').get(key) as { version: number };
            return { ok: true, version: row.version };
        },

        /**
         * Strict optimistic-concurrency write used by the public API:
         * - expectedVersion === 0: creates an absent key inside a transaction, or
         *   rejects an existing key with version_conflict.
         * - expectedVersion > 0: conditional update, rejected on mismatch.
         * - Missing/invalid expectedVersion: rejected as version_conflict.
         */
        putDataStrict(
            key: string,
            value: unknown,
            expectedVersion?: number
        ): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
            key = resolveKey(key);
            if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
                const current = requireDb().prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                    | { version: number }
                    | undefined;
                return { ok: false, version: current?.version ?? 0, error: 'version_conflict' };
            }

            const now = new Date().toISOString();
            const json = JSON.stringify(value);

            if (expectedVersion === 0) {
                const createIfAbsent = requireDb().transaction(() => {
                    const exists = requireDb().prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                        | { version: number }
                        | undefined;
                    if (exists) {
                        return { ok: false as const, version: exists.version, error: 'version_conflict' as const };
                    }
                    requireDb().prepare('INSERT INTO app_data (key, value, version, updated_at) VALUES (?, ?, 1, ?)').run(key, json, now);
                    return { ok: true as const, version: 1 };
                });
                return createIfAbsent();
            }

            const result = requireDb().prepare(`
                UPDATE app_data SET value = ?, version = version + 1, updated_at = ?
                WHERE key = ? AND version = ?
            `).run(json, now, key, expectedVersion);

            if (result.changes === 0) {
                const current = requireDb().prepare('SELECT version FROM app_data WHERE key = ?').get(key) as
                    | { version: number }
                    | undefined;
                return { ok: false, version: current?.version ?? 0, error: 'version_conflict' };
            }
            return { ok: true, version: expectedVersion + 1 };
        },

        getAllData(): Record<string, unknown> {
            const workspace = storeApi.getActiveWorkspace();
            return { ...storeApi.getAllWorkspaceData(workspace), ...ledgerStore.getPeriodCloseCollections(workspace) };
        },

        getAllDataVersions(): Record<string, number> {
            const prefix = resolveKey('');
            const rows = requireDb().prepare('SELECT key, version FROM app_data WHERE substr(key, 1, ?) = ?')
                .all(prefix.length, prefix) as { key: string; version: number }[];
            return Object.fromEntries(rows.map(row => [row.key.slice(prefix.length), row.version]));
        },

        setBulkData(data: Record<string, unknown>): void {
            const insert = requireDb().transaction((entries: [string, unknown][]) => {
                for (const [key, value] of entries) {
                    storeApi.setData(key, value);
                }
            });
            insert(Object.entries(data));
        },

        setBulkDataStrict(
            data: Record<string, unknown>,
            expectedVersions: Record<string, number>
        ): { ok: true; versions: Record<string, number> } | { ok: false; error: 'version_conflict'; conflicts: BulkVersionConflict[] } {
            const run = requireDb().transaction((entries: [string, unknown][]) => {
                const conflicts: BulkVersionConflict[] = [];
                const selectVersion = requireDb().prepare('SELECT version FROM app_data WHERE key = ?');

                for (const [key] of entries) {
                    const row = selectVersion.get(resolveKey(key)) as { version: number } | undefined;
                    const actual = row?.version ?? 0;
                    const expected = Object.prototype.hasOwnProperty.call(expectedVersions, key)
                        ? expectedVersions[key]
                        : undefined;

                    if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0 || expected !== actual) {
                        conflicts.push({ key, expected, actual });
                    }
                }

                if (conflicts.length > 0) {
                    return { ok: false as const, error: 'version_conflict' as const, conflicts };
                }

                const versions: Record<string, number> = {};
                for (const [key, value] of entries) {
                    const res = storeApi.setData(key, value);
                    versions[key] = res.version;
                }
                return { ok: true as const, versions };
            });

            return run(Object.entries(data));
        },

        clearAllData(): void {
            const prefix = resolveKey('');
            requireDb().transaction(() => {
                requireDb().prepare('DELETE FROM app_data WHERE substr(key, 1, ?) = ?').run(prefix.length, prefix);
                ledgerStore.clearLedgerTables();
            })();
        },

        getWorkspaceMeta(): WorkspaceMeta {
            const raw = getDataRaw(WORKSPACE_META_KEY) as Partial<WorkspaceMeta> | null;
            return {
                ...raw,
                provisioned: Boolean(raw?.provisioned),
                activeMode: raw?.activeMode === 'demo' ? 'demo' : 'live',
                setupChecklistDismissed: Boolean(raw?.setupChecklistDismissed),
            };
        },

        setWorkspaceMeta(updates: Partial<WorkspaceMeta>): WorkspaceMeta {
            storeApi.setData(WORKSPACE_META_KEY, { ...storeApi.getWorkspaceMeta(), ...updates });
            return storeApi.getWorkspaceMeta();
        },

        getActiveWorkspace(): WorkspaceId {
            return storeApi.getWorkspaceMeta().activeMode;
        },

        getAllWorkspaceData(workspace: WorkspaceId): Record<string, unknown> {
            const prefix = `${workspace}:`;
            const rows = requireDb().prepare('SELECT key, value FROM app_data WHERE substr(key, 1, ?) = ?')
                .all(prefix.length, prefix) as { key: string; value: string }[];
            const closes = Object.entries(ledgerStore.getPeriodCloseCollections(workspace)).filter(([, items]) => items.length > 0);
            return {
                ...Object.fromEntries(rows.map(row => [row.key.slice(prefix.length), JSON.parse(row.value)])),
                ...Object.fromEntries(closes),
            };
        },

        replaceWorkspaceData(workspace: WorkspaceId, data: Record<string, unknown>): void {
            const replace = requireDb().transaction(() => {
                for (const key of Object.keys(storeApi.getAllWorkspaceData(workspace))) {
                    if (!(key in data)) {
                        requireDb().prepare('DELETE FROM app_data WHERE key = ?').run(`${workspace}:${key}`);
                    }
                }
                for (const [key, value] of Object.entries(data)) {
                    if (key in CLOSE_COLLECTION_TYPES) continue;
                    storeApi.setData(`${workspace}:${key}`, value);
                }
                ledgerStore.replacePeriodCloseCollections(data, workspace);
            });
            replace();
        },

        appendAuditLog(entry: AuditEntryInput): number {
            const insertChained = requireDb().transaction((input: AuditEntryInput): number => {
                const lastRow = requireDb().prepare(`
                    SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1
                `).get() as { entry_hash: string | null } | undefined;

                const prevHash = lastRow?.entry_hash ?? AUDIT_GENESIS_HASH;
                const ts = new Date().toISOString();
                const userId = input.userId ?? null;
                const source: AuditSource = input.source === 'client' ? 'client' : 'server';
                const username = wellFormed(input.username);
                const action = wellFormed(input.action);
                const entityType = input.entityType != null ? wellFormed(input.entityType) : null;
                const entityId = input.entityId != null ? wellFormed(input.entityId) : null;
                const details = input.details != null ? wellFormed(input.details) : null;
                const snapshot = input.snapshot != null ? wellFormed(input.snapshot) : null;

                const entryHash = computeAuditEntryHash({
                    prev_hash: prevHash,
                    ts,
                    user_id: userId,
                    username,
                    role: input.role,
                    source,
                    action,
                    entity_type: entityType,
                    entity_id: entityId,
                    details,
                    snapshot,
                });

                const result = requireDb().prepare(`
                    INSERT INTO audit_log (
                        ts, user_id, username, role, source, action,
                        entity_type, entity_id, details, snapshot, prev_hash, entry_hash
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    ts,
                    userId,
                    username,
                    input.role,
                    source,
                    action,
                    entityType,
                    entityId,
                    details,
                    snapshot,
                    prevHash,
                    entryHash,
                );
                return Number(result.lastInsertRowid);
            });

            return insertChained.immediate(entry);
        },

        getEInvoiceRecord(transactionId: string): DbEInvoiceRecord | null {
            const row = requireDb().prepare('SELECT * FROM einvoice_records WHERE transaction_id = ?').get(transactionId) as
                | DbEInvoiceRecord
                | undefined;
            return row ?? null;
        },

        /**
         * Atomically upserts an `einvoice_records` ledger row and appends a
         * corresponding `audit_log` row inside a single SQLite transaction.
         */
        upsertEInvoiceRecordWithAudit(
            transactionId: string,
            patch: EInvoiceLedgerPatch,
            auditEntry: AuditEntryInput
        ): { record: DbEInvoiceRecord; auditId: number } {
            const runTx = requireDb().transaction((): { record: DbEInvoiceRecord; auditId: number } => {
                const now = new Date().toISOString();
                const existing = storeApi.getEInvoiceRecord(transactionId);

                let history: EInvoiceErrorRecord[] = [];
                if (existing?.error_history) {
                    try {
                        const parsed = JSON.parse(existing.error_history);
                        if (Array.isArray(parsed)) history = parsed as EInvoiceErrorRecord[];
                    } catch {
                        history = [];
                    }
                }

                if (patch.error) {
                    history = [patch.error, ...history].slice(0, MAX_COMPLIANCE_ERROR_HISTORY);
                }

                const irn = patch.irn !== undefined ? patch.irn : (existing?.irn ?? null);
                const ackNo = patch.ackNo !== undefined ? patch.ackNo : (existing?.ack_no ?? null);
                const ackDate = patch.ackDate !== undefined ? patch.ackDate : (existing?.ack_date ?? null);
                const eInvoiceStatus = patch.eInvoiceStatus ?? existing?.e_invoice_status ?? 'Not Generated';

                const eWayBillNo = patch.eWayBillNo !== undefined ? patch.eWayBillNo : (existing?.e_way_bill_no ?? null);
                const eWayBillDate = patch.eWayBillDate !== undefined ? patch.eWayBillDate : (existing?.e_way_bill_date ?? null);
                const eWayBillStatus = patch.eWayBillStatus ?? existing?.e_way_bill_status ?? 'Not Generated';

                const cancelReasonCode = patch.cancelReasonCode !== undefined ? patch.cancelReasonCode : (existing?.cancel_reason_code ?? null);
                const cancelRemarks = patch.cancelRemarks !== undefined ? patch.cancelRemarks : (existing?.cancel_remarks ?? null);
                const cancelledAt = patch.cancelledAt !== undefined ? patch.cancelledAt : (existing?.cancelled_at ?? null);

                const eWayCancelReasonCode = patch.eWayCancelReasonCode !== undefined ? patch.eWayCancelReasonCode : (existing?.eway_cancel_reason_code ?? null);
                const eWayCancelRemarks = patch.eWayCancelRemarks !== undefined ? patch.eWayCancelRemarks : (existing?.eway_cancel_remarks ?? null);
                const eWayCancelledAt = patch.eWayCancelledAt !== undefined ? patch.eWayCancelledAt : (existing?.eway_cancelled_at ?? null);

                const gspProvider = patch.gspProvider !== undefined ? patch.gspProvider : (existing?.gsp_provider ?? null);

                let lastErrorCode = existing?.last_error_code ?? null;
                let lastErrorMessage = existing?.last_error_message ?? null;
                let lastErrorDetails = existing?.last_error_details ?? null;
                let lastErrorAt = existing?.last_error_at ?? null;

                if (patch.clearLastError) {
                    lastErrorCode = null;
                    lastErrorMessage = null;
                    lastErrorDetails = null;
                    lastErrorAt = null;
                } else if (patch.error) {
                    lastErrorCode = patch.error.code;
                    lastErrorMessage = patch.error.message;
                    lastErrorDetails = JSON.stringify(patch.error);
                    lastErrorAt = patch.error.timestamp;
                }

                const createdAt = existing?.created_at ?? now;
                const historyJson = JSON.stringify(history);

                requireDb().prepare(`
                    INSERT INTO einvoice_records (
                        transaction_id, irn, ack_no, ack_date, e_invoice_status,
                        e_way_bill_no, e_way_bill_date, e_way_bill_status,
                        cancel_reason_code, cancel_remarks, cancelled_at,
                        eway_cancel_reason_code, eway_cancel_remarks, eway_cancelled_at,
                        gsp_provider,
                        last_error_code, last_error_message, last_error_details, last_error_at,
                        error_history, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(transaction_id) DO UPDATE SET
                        irn = excluded.irn,
                        ack_no = excluded.ack_no,
                        ack_date = excluded.ack_date,
                        e_invoice_status = excluded.e_invoice_status,
                        e_way_bill_no = excluded.e_way_bill_no,
                        e_way_bill_date = excluded.e_way_bill_date,
                        e_way_bill_status = excluded.e_way_bill_status,
                        cancel_reason_code = excluded.cancel_reason_code,
                        cancel_remarks = excluded.cancel_remarks,
                        cancelled_at = excluded.cancelled_at,
                        eway_cancel_reason_code = excluded.eway_cancel_reason_code,
                        eway_cancel_remarks = excluded.eway_cancel_remarks,
                        eway_cancelled_at = excluded.eway_cancelled_at,
                        gsp_provider = excluded.gsp_provider,
                        last_error_code = excluded.last_error_code,
                        last_error_message = excluded.last_error_message,
                        last_error_details = excluded.last_error_details,
                        last_error_at = excluded.last_error_at,
                        error_history = excluded.error_history,
                        updated_at = excluded.updated_at
                `).run(
                    transactionId, irn, ackNo, ackDate, eInvoiceStatus,
                    eWayBillNo, eWayBillDate, eWayBillStatus,
                    cancelReasonCode, cancelRemarks, cancelledAt,
                    eWayCancelReasonCode, eWayCancelRemarks, eWayCancelledAt,
                    gspProvider,
                    lastErrorCode, lastErrorMessage, lastErrorDetails, lastErrorAt,
                    historyJson, createdAt, now
                );

                const auditId = storeApi.appendAuditLog(auditEntry);
                const record = storeApi.getEInvoiceRecord(transactionId)!;
                return { record, auditId };
            });

            return runTx();
        },

        listAuditLogs(limit: number, offset: number): Record<string, unknown>[] {
            return requireDb().prepare(`
                SELECT id, ts, user_id, username, role, source, action, entity_type, entity_id, details, prev_hash, entry_hash,
                       COALESCE(length(snapshot), 0) > 0 AS has_snapshot
                FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?
            `).all(limit, offset) as Record<string, unknown>[];
        },

        listAuditLogsFiltered(options: {
            limit: number;
            offset: number;
            filters?: AuditLogFilters;
        }): { rows: AuditLogRow[]; total: number } {
            const { whereSql, params } = buildAuditWhereClause(options.filters);
            const totalRow = requireDb().prepare(`SELECT COUNT(*) AS c FROM audit_log ${whereSql}`).get(...params) as { c: number };
            const rows = requireDb().prepare(`
                SELECT id, ts, user_id, username, role, source, action, entity_type, entity_id, details, prev_hash, entry_hash,
                       COALESCE(length(snapshot), 0) > 0 AS has_snapshot
                FROM audit_log ${whereSql}
                ORDER BY id DESC LIMIT ? OFFSET ?
            `).all(...params, options.limit, options.offset) as AuditLogRow[];
            return { rows, total: totalRow.c };
        },

        getAuditLogById(id: number): AuditLogRow | undefined {
            return requireDb().prepare('SELECT * FROM audit_log WHERE id = ?').get(id) as AuditLogRow | undefined;
        },

        iterateAuditLogs(filters?: AuditLogFilters): IterableIterator<AuditLogRow> {
            const { whereSql, params } = buildAuditWhereClause(filters);
            const stmt = requireDb().prepare(`
                SELECT id, ts, user_id, username, role, source, action, entity_type, entity_id, details, snapshot, prev_hash, entry_hash
                FROM audit_log ${whereSql}
                ORDER BY id ASC
            `);
            return stmt.iterate(...params) as IterableIterator<AuditLogRow>;
        },

        verifyAuditChain(): AuditChainVerification {
            let checkedCount = 0;
            let legacyCount = 0;
            let seenChained = false;
            let expectedPrevHash = AUDIT_GENESIS_HASH;
            let headHash: string | null = null;
            let firstBrokenId: number | null = null;
            let valid = true;

            const stmt = requireDb().prepare(`
                SELECT id, ts, user_id, username, role, source, action, entity_type, entity_id, details, snapshot, prev_hash, entry_hash
                FROM audit_log
                ORDER BY id ASC
            `);

            for (const row of stmt.iterate() as IterableIterator<AuditLogRow>) {
                const isLegacy = row.prev_hash === null && row.entry_hash === null;
                if (isLegacy) {
                    if (!seenChained) {
                        legacyCount += 1;
                        continue;
                    }
                    valid = false;
                    firstBrokenId = row.id;
                    break;
                }

                seenChained = true;
                checkedCount += 1;

                if (typeof row.prev_hash !== 'string' || typeof row.entry_hash !== 'string') {
                    valid = false;
                    firstBrokenId = row.id;
                    break;
                }

                if (row.prev_hash !== expectedPrevHash) {
                    valid = false;
                    firstBrokenId = row.id;
                    break;
                }

                const expectedHash = computeAuditEntryHash({
                    prev_hash: row.prev_hash,
                    ts: row.ts,
                    user_id: row.user_id,
                    username: row.username,
                    role: row.role,
                    source: row.source,
                    action: row.action,
                    entity_type: row.entity_type,
                    entity_id: row.entity_id,
                    details: row.details,
                    snapshot: row.snapshot,
                });

                if (expectedHash !== row.entry_hash) {
                    valid = false;
                    firstBrokenId = row.id;
                    break;
                }

                expectedPrevHash = row.entry_hash;
                headHash = row.entry_hash;
            }

            if (valid) {
                const triggers = (requireDb().prepare(`
                    SELECT name FROM sqlite_master
                    WHERE type = 'trigger' AND tbl_name = 'audit_log'
                `).all() as { name: string }[]).map(t => t.name);
                if (!triggers.includes('audit_log_no_update') || !triggers.includes('audit_log_no_delete')) {
                    valid = false;
                }
            }

            return {
                valid,
                checkedCount,
                legacyCount,
                firstBrokenId,
                headHash,
            };
        },

        createDataSnapshot(reason: string): string {
            const workspace = storeApi.getActiveWorkspace();
            const snapKey = saveSnapshot(workspace, reason, storeApi.getAllWorkspaceData(workspace));
            pruneSnapshots(workspace);
            return snapKey;
        },

        listDataSnapshots(): DataSnapshotSummary[] {
            const rows = requireDb().prepare(`SELECT key, value, updated_at FROM app_data WHERE key LIKE '_snapshot_%' ${SNAPSHOT_ORDER}`).all() as
                { key: string; value: string; updated_at: string }[];
            const workspace = storeApi.getActiveWorkspace();
            const snapshots: DataSnapshotSummary[] = [];
            for (const row of rows) {
                if (snapshotWorkspace(row.key) !== workspace) continue;
                try {
                    const parsed = JSON.parse(row.value) as { reason?: string; at?: string; data?: Record<string, unknown> };
                    const collections = parsed?.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
                        ? Object.keys(parsed.data)
                        : [];
                    snapshots.push({
                        key: row.key,
                        reason: typeof parsed?.reason === 'string' ? parsed.reason : 'snapshot',
                        at: typeof parsed?.at === 'string' ? parsed.at : row.updated_at,
                        collectionCount: collections.length,
                        collections,
                    });
                } catch {
                    // Skip malformed snapshot rows without failing the listing.
                }
            }
            return snapshots;
        },

        restoreDataSnapshot(
            key: string,
            allowedKeys: Set<string>,
            actor: string
        ): { ok: true; restoredKey: string; restoredCollections: string[]; safetySnapshotKey: string }
            | { ok: false; status: 400 | 404; error: string } {
            if (typeof key !== 'string' || !SAFE_SNAPSHOT_KEY_RE.test(key)) {
                return { ok: false, status: 400, error: 'Invalid snapshot key.' };
            }
            const workspace = snapshotWorkspace(key);
            if (workspace !== storeApi.getActiveWorkspace()) {
                return { ok: false, status: 400, error: `This snapshot belongs to the ${workspace} workspace. Switch to it first.` };
            }

            const row = requireDb().prepare('SELECT value FROM app_data WHERE key = ?').get(key) as { value: string } | undefined;
            if (!row) {
                return { ok: false, status: 404, error: 'Snapshot not found.' };
            }

            let parsed: { data?: unknown };
            try {
                parsed = JSON.parse(row.value) as { data?: unknown };
            } catch {
                return { ok: false, status: 400, error: 'Snapshot data is corrupt.' };
            }

            if (!parsed?.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
                return { ok: false, status: 400, error: 'Snapshot contains invalid data payload.' };
            }

            const filtered: Record<string, unknown> = {};
            for (const [colKey, value] of Object.entries(parsed.data as Record<string, unknown>)) {
                if (allowedKeys.has(colKey)) {
                    filtered[colKey] = colKey === 'config' ? stripConfigSecrets(value) : value;
                }
            }

            // Take a safety snapshot AFTER reading the target snapshot so pruning cannot
            // evict the snapshot currently being restored.
            const safetySnapshotKey = storeApi.createDataSnapshot(`pre-snapshot-restore by ${actor}`);

            storeApi.replaceWorkspaceData(workspace, filtered);

            return {
                ok: true,
                restoredKey: key,
                restoredCollections: Object.keys(filtered),
                safetySnapshotKey,
            };
        },

        /**
         * Reads credentials older builds kept in plaintext (`_secrets` row, or the
         * Gemini key inside `config`) for the one-time startup migration. Null
         * when there is nothing left to migrate.
         */
        readLegacySecretsRow(): Record<string, string> | null {
            const configKey = readConfigGeminiKey(storeApi.getData('live:config')?.value)
                ?? readConfigGeminiKey(storeApi.getData('demo:config')?.value);
            const row = requireDb().prepare(`SELECT value FROM app_data WHERE key = '_secrets'`).get() as
                | { value: string }
                | undefined;
            if (!row && !configKey) return null;

            const result: Record<string, string> = configKey ? { geminiApiKey: configKey } : {};
            try {
                const parsed = JSON.parse(row?.value ?? '{}') as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    for (const [k, v] of Object.entries(parsed)) {
                        if (typeof v === 'string' && v.trim()) result[k] = v.trim();
                    }
                }
            } catch { /* unreadable row: nothing to migrate from it */ }
            return result;
        },

        /** Erases every plaintext credential from the live database file. */
        deleteLegacySecretsRow(): void {
            const handle = requireDb();
            handle.pragma('secure_delete = ON');
            try {
                purgeSecrets(handle);
                handle.pragma('wal_checkpoint(TRUNCATE)');
            } finally {
                handle.pragma('secure_delete = OFF');
            }
        },
    };

    return storeApi;
}

// ---------------------------------------------------------------------------
// Default process-level store (backwards-compatible exports)
// ---------------------------------------------------------------------------

let defaultStore: DbStore | null = null;

export function getDefaultDb(): DbStore {
    if (!defaultStore) {
        defaultStore = createDb();
    }
    return defaultStore;
}

export const DATA_DIR = resolveDefaultDataDir();
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
export const BACKUP_MANIFEST_PATH = path.join(BACKUP_DIR, 'manifest.json');

export function initDb(options?: DbOptions): void {
    if (options) {
        defaultStore = createDb(options);
    }
    getDefaultDb().init();
}

export function getUserByUsername(username: string): DbUser | undefined {
    return getDefaultDb().getUserByUsername(username);
}

export function getUserById(id: number): DbUser | undefined {
    return getDefaultDb().getUserById(id);
}

export function listUsers(): DbUser[] {
    return getDefaultDb().listUsers();
}

export function countUsers(): number {
    return getDefaultDb().countUsers();
}

export function createUser(
    username: string,
    password: string,
    displayName: string,
    role: 'admin' | 'staff' = 'staff'
): DbUser {
    return getDefaultDb().createUser(username, password, displayName, role);
}

/** Low-level password replacement (value must already be hashed). */
export function updateUserPassword(id: number, passwordHash: string): void {
    getDefaultDb().updateUserPassword(id, passwordHash);
}

export function clearMustChangePasswordFlag(id: number): void {
    getDefaultDb().clearMustChangePasswordFlag(id);
}

export function updateUser(
    id: number,
    updates: { displayName?: string; role?: 'admin' | 'staff'; isActive?: boolean; password?: string }
): DbUser | undefined {
    return getDefaultDb().updateUser(id, updates);
}

export function createSession(params: {
    tokenHash: string;
    userId: number;
    scope: SessionScope;
    createdAt: string;
    lastActiveAt: string;
    expiresAt: string;
    userAgent?: string | null;
}): DbSession {
    return getDefaultDb().createSession(params);
}

export function getSessionByTokenHash(tokenHash: string): DbSession | undefined {
    return getDefaultDb().getSessionByTokenHash(tokenHash);
}

export function touchSessionActivity(sessionId: number, lastActiveAt: string): void {
    getDefaultDb().touchSessionActivity(sessionId, lastActiveAt);
}

export function revokeSessionById(sessionId: number, revokedAt?: string): number {
    return getDefaultDb().revokeSessionById(sessionId, revokedAt);
}

export function revokeAllUserSessions(
    userId: number,
    exceptSessionId?: number,
    revokedAt?: string,
): number {
    return getDefaultDb().revokeAllUserSessions(userId, exceptSessionId, revokedAt);
}

/**
 * Atomically updates the user's password, clears must_change_password, revokes
 * every prior session (including the caller's old token), and creates a new
 * full-scope session for the active device.
 */
export function rotateUserSessionOnPasswordChange(params: {
    userId: number;
    passwordHash: string;
    newTokenHash: string;
    nowIso: string;
    expiresAt: string;
    userAgent?: string | null;
}): DbSession {
    return getDefaultDb().rotateUserSessionOnPasswordChange(params);
}

/**
 * Deletes expired or revoked session rows older than 7 days in bounded batches
 * so WAL writers are never stalled.
 */
export function pruneExpiredSessions(nowMs?: number): number {
    return getDefaultDb().pruneExpiredSessions(nowMs);
}

export function getData<T = unknown>(key: string): DataEnvelope<T> | null {
    return getDefaultDb().getData<T>(key);
}

export function setData(
    key: string,
    value: unknown,
    expectedVersion?: number
): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
    return getDefaultDb().setData(key, value, expectedVersion);
}

export function putDataStrict(
    key: string,
    value: unknown,
    expectedVersion?: number
): { ok: true; version: number } | { ok: false; version: number; error: 'version_conflict' } {
    return getDefaultDb().putDataStrict(key, value, expectedVersion);
}

export function getAllData(): Record<string, unknown> {
    return getDefaultDb().getAllData();
}

export function getAllDataVersions(): Record<string, number> {
    return getDefaultDb().getAllDataVersions();
}

export function setBulkData(data: Record<string, unknown>): void {
    getDefaultDb().setBulkData(data);
}

export function setBulkDataStrict(
    data: Record<string, unknown>,
    expectedVersions: Record<string, number>
): { ok: true; versions: Record<string, number> } | { ok: false; error: 'version_conflict'; conflicts: BulkVersionConflict[] } {
    return getDefaultDb().setBulkDataStrict(data, expectedVersions);
}

export function getWorkspaceMeta(): WorkspaceMeta {
    return getDefaultDb().getWorkspaceMeta();
}

export function setWorkspaceMeta(updates: Partial<WorkspaceMeta>): WorkspaceMeta {
    return getDefaultDb().setWorkspaceMeta(updates);
}

export function clearAllData(): void {
    getDefaultDb().clearAllData();
}

export function appendAuditLog(entry: AuditEntryInput): number {
    return getDefaultDb().appendAuditLog(entry);
}

export function getEInvoiceRecord(transactionId: string): DbEInvoiceRecord | null {
    return getDefaultDb().getEInvoiceRecord(transactionId);
}

/**
 * Atomically upserts an `einvoice_records` ledger row and appends a
 * corresponding `audit_log` row inside a single SQLite transaction.
 */
export function upsertEInvoiceRecordWithAudit(
    transactionId: string,
    patch: EInvoiceLedgerPatch,
    auditEntry: AuditEntryInput
): { record: DbEInvoiceRecord; auditId: number } {
    return getDefaultDb().upsertEInvoiceRecordWithAudit(transactionId, patch, auditEntry);
}

export function listAuditLogs(limit: number, offset: number): Record<string, unknown>[] {
    return getDefaultDb().listAuditLogs(limit, offset);
}

export function getAuditLogById(id: number): AuditLogRow | undefined {
    return getDefaultDb().getAuditLogById(id);
}

export function listAuditLogsFiltered(options: {
    limit: number;
    offset: number;
    filters?: AuditLogFilters;
}): { rows: AuditLogRow[]; total: number } {
    return getDefaultDb().listAuditLogsFiltered(options);
}

export function iterateAuditLogs(filters?: AuditLogFilters): IterableIterator<AuditLogRow> {
    return getDefaultDb().iterateAuditLogs(filters);
}

export function verifyAuditChain(): AuditChainVerification {
    return getDefaultDb().verifyAuditChain();
}

export async function backupDatabase(label?: BackupTier | string): Promise<string> {
    return getDefaultDb().backupDatabase(label);
}

export function listBackups(): BackupListItem[] {
    return getDefaultDb().listBackups();
}

export function readBackupManifest(): BackupManifest {
    return getDefaultDb().readBackupManifest();
}

export function resolveBackupFilePath(name: string): string | null {
    return getDefaultDb().resolveBackupFilePath(name);
}

export function getBackupStatus(): ReturnType<BackupStore['getBackupStatus']> {
    return getDefaultDb().getBackupStatus();
}

export function scrubLegacyBackups(): number {
    return getDefaultDb().scrubLegacyBackups();
}

export function createDataSnapshot(reason: string): string {
    return getDefaultDb().createDataSnapshot(reason);
}

export function readLegacySecretsRow(): Record<string, string> | null {
    return getDefaultDb().readLegacySecretsRow();
}

export function deleteLegacySecretsRow(): void {
    getDefaultDb().deleteLegacySecretsRow();
}

export function closeDb(): void {
    if (defaultStore) {
        defaultStore.close();
    }
}

export function seedUsersIfEmpty(): void {
    getDefaultDb().seedUsersIfEmpty();
}
