import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { hashPassword } from './passwords.js';

const DATA_DIR = process.env.BSMS_DATA_DIR
    ? path.resolve(process.env.BSMS_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
const DB_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, 'bsms.sqlite');
const LEGACY_STORE_PATH = path.join(DATA_DIR, 'store.json');
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
export const BACKUP_MANIFEST_PATH = path.join(BACKUP_DIR, 'manifest.json');
export const PENDING_RESTORE_PATH = path.join(DATA_DIR, 'pending-restore.json');
const MAX_SNAPSHOTS = 5;

export type BackupTier = 'manual' | 'scheduled' | 'shutdown' | 'pre-restore';

const VALID_BACKUP_TIERS = new Set<BackupTier>(['manual', 'scheduled', 'shutdown', 'pre-restore']);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
    if (!raw) return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getBackupRetentionCaps(): Record<BackupTier, number> {
    return {
        manual: parsePositiveInt(process.env.BACKUP_RETENTION_MANUAL, 15),
        scheduled: parsePositiveInt(process.env.BACKUP_RETENTION_SCHEDULED, 14),
        shutdown: parsePositiveInt(process.env.BACKUP_RETENTION_SHUTDOWN, 5),
        'pre-restore': parsePositiveInt(process.env.BACKUP_RETENTION_PRE_RESTORE, 5),
    };
}

export function getBackupExportDir(): string | null {
    const raw = process.env.BACKUP_EXPORT_DIR?.trim();
    return raw ? path.resolve(raw) : null;
}

export interface BackupExportRecord {
    ok: boolean;
    destination?: string;
    exportedAt: string;
    error?: string;
}

export interface BackupManifestEntry {
    name: string;
    label: BackupTier;
    createdAt: string;
    sizeBytes: number;
    sha256: string;
    integrityCheck: 'ok';
    verifiedAt: string;
    exported?: BackupExportRecord;
}

export interface BackupExportStatus {
    enabled: boolean;
    exportDir: string | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastStatus: 'disabled' | 'idle' | 'ok' | 'error';
    lastError: string | null;
    lastExportedFile: string | null;
}

export interface BackupManifest {
    version: 1;
    updatedAt: string;
    entries: Record<string, BackupManifestEntry>;
    exportStatus: BackupExportStatus;
}

export interface PendingRestoreMarker {
    backupName: string;
    sha256: string;
    stagedAt: string;
    stagedBy: string;
    status: 'pending' | 'failed';
    failedAt?: string;
    error?: string;
}

export interface BackupListItem {
    name: string;
    sizeBytes: number;
    createdAt: string;
    label: BackupTier;
    sha256: string | null;
    integrityCheck: 'ok' | 'unverified';
    verified: boolean;
    verifiedAt: string | null;
    exported?: BackupExportRecord;
}

export interface DataSnapshotSummary {
    key: string;
    reason: string;
    at: string;
    collectionCount: number;
    collections: string[];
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

    const appliedRestore = applyPendingRestoreIfPresent();

    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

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

    if (appliedRestore) {
        try {
            appendAuditLog({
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
// Backups, off-host export, staged cold restore, and pre-destructive snapshots
// ---------------------------------------------------------------------------

const SAFE_BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.sqlite$/;
const SAFE_SNAPSHOT_KEY_RE = /^_snapshot_[A-Za-z0-9:._-]+$/;
const REQUIRED_RESTORE_TABLES = ['users', 'app_data', 'audit_log'];

let lastBackupTimestampMs = 0;

function nextBackupTimestamp(): Date {
    const now = Date.now();
    const next = now > lastBackupTimestampMs ? now : lastBackupTimestampMs + 1;
    lastBackupTimestampMs = next;
    return new Date(next);
}

function normalizeBackupTier(label: string | undefined): BackupTier {
    if (label && VALID_BACKUP_TIERS.has(label as BackupTier)) {
        return label as BackupTier;
    }
    return 'manual';
}

export function inferBackupTierFromName(name: string): BackupTier {
    if (name.endsWith('-scheduled.sqlite')) return 'scheduled';
    if (name.endsWith('-shutdown.sqlite')) return 'shutdown';
    if (name.endsWith('-pre-restore.sqlite')) return 'pre-restore';
    return 'manual';
}

/**
 * Strictly validate a backup filename to block path traversal and non-SQLite files.
 * Returns the resolved absolute path inside BACKUP_DIR, or null if invalid.
 */
export function resolveBackupFilePath(name: string): string | null {
    if (typeof name !== 'string' || !name) return null;
    if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
        return null;
    }
    if (path.basename(name) !== name) return null;
    if (!SAFE_BACKUP_NAME_RE.test(name)) return null;

    const baseDir = path.resolve(BACKUP_DIR);
    const resolved = path.resolve(baseDir, name);
    if (!resolved.startsWith(baseDir + path.sep)) return null;
    return resolved;
}

export function computeFileSha256(filePath: string): string {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let bytesRead = 0;
        while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
            hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

export function verifySqliteFile(
    filePath: string,
    requireCoreTables = false
): { ok: true } | { ok: false; error: string } {
    let checkDb: Database.Database | null = null;
    try {
        checkDb = new Database(filePath, { readonly: true, fileMustExist: true });
        const rows = checkDb.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
        if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
            const summary = rows.map(r => r.integrity_check).join('; ') || 'unknown integrity error';
            return { ok: false, error: `PRAGMA integrity_check failed: ${summary}` };
        }
        if (requireCoreTables) {
            const tables = new Set(
                (checkDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
                    .map(t => t.name)
            );
            const missing = REQUIRED_RESTORE_TABLES.filter(t => !tables.has(t));
            if (missing.length > 0) {
                return { ok: false, error: `Backup is missing required tables: ${missing.join(', ')}` };
            }
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
        if (checkDb) {
            try { checkDb.close(); } catch { /* ignore */ }
        }
    }
}

function writeJsonAtomic(targetPath: string, payload: unknown): void {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, targetPath);
}

function defaultExportStatus(): BackupExportStatus {
    const exportDir = getBackupExportDir();
    return {
        enabled: !!exportDir,
        exportDir,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastStatus: exportDir ? 'idle' : 'disabled',
        lastError: null,
        lastExportedFile: null,
    };
}

export function readBackupManifest(): BackupManifest {
    const exportDir = getBackupExportDir();
    const fallback: BackupManifest = {
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: {},
        exportStatus: defaultExportStatus(),
    };
    if (!fs.existsSync(BACKUP_MANIFEST_PATH)) return fallback;
    try {
        const parsed = JSON.parse(fs.readFileSync(BACKUP_MANIFEST_PATH, 'utf8')) as Partial<BackupManifest>;
        const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
        const prevExport = parsed.exportStatus;
        const exportStatus: BackupExportStatus = exportDir
            ? {
                enabled: true,
                exportDir,
                lastAttemptAt: prevExport?.lastAttemptAt ?? null,
                lastSuccessAt: prevExport?.lastSuccessAt ?? null,
                lastStatus: prevExport && prevExport.lastStatus !== 'disabled' ? prevExport.lastStatus : 'idle',
                lastError: prevExport?.lastError ?? null,
                lastExportedFile: prevExport?.lastExportedFile ?? null,
            }
            : defaultExportStatus();
        return {
            version: 1,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
            entries,
            exportStatus,
        };
    } catch {
        return fallback;
    }
}

function saveBackupManifest(manifest: BackupManifest): void {
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomic(BACKUP_MANIFEST_PATH, manifest);
}

function exportBackupOffHost(
    localPath: string,
    fileName: string,
    sha256: string,
    manifest: BackupManifest
): BackupExportRecord | undefined {
    const exportDir = getBackupExportDir();
    if (!exportDir) {
        manifest.exportStatus = defaultExportStatus();
        return undefined;
    }

    const attemptedAt = new Date().toISOString();
    const destSqlite = path.join(exportDir, fileName);
    const destSha = path.join(exportDir, `${fileName}.sha256`);
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    const tmpSqlite = path.join(exportDir, `.${fileName}.${suffix}.tmp`);
    const tmpSha = path.join(exportDir, `.${fileName}.sha256.${suffix}.tmp`);

    try {
        fs.mkdirSync(exportDir, { recursive: true });
        fs.copyFileSync(localPath, tmpSqlite);
        fs.renameSync(tmpSqlite, destSqlite);

        fs.writeFileSync(tmpSha, `${sha256}  ${fileName}\n`, 'utf8');
        fs.renameSync(tmpSha, destSha);

        const record: BackupExportRecord = {
            ok: true,
            destination: destSqlite,
            exportedAt: attemptedAt,
        };
        manifest.exportStatus = {
            enabled: true,
            exportDir,
            lastAttemptAt: attemptedAt,
            lastSuccessAt: attemptedAt,
            lastStatus: 'ok',
            lastError: null,
            lastExportedFile: fileName,
        };
        return record;
    } catch (err) {
        for (const leftover of [tmpSqlite, tmpSha]) {
            try { if (fs.existsSync(leftover)) fs.unlinkSync(leftover); } catch { /* ignore */ }
        }
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[backup] Off-host export to "${exportDir}" failed (local backup preserved): ${message}`);
        const record: BackupExportRecord = {
            ok: false,
            exportedAt: attemptedAt,
            error: message,
        };
        manifest.exportStatus = {
            enabled: true,
            exportDir,
            lastAttemptAt: attemptedAt,
            lastSuccessAt: manifest.exportStatus.lastSuccessAt,
            lastStatus: 'error',
            lastError: message,
            lastExportedFile: manifest.exportStatus.lastExportedFile,
        };
        return record;
    }
}

/**
 * Online backup via better-sqlite3 (safe while WAL is active).
 * Writes to a temporary file, verifies PRAGMA integrity_check, computes SHA-256,
 * renames atomically, updates data/backups/manifest.json, optionally exports to
 * BACKUP_EXPORT_DIR, and enforces per-tier retention caps.
 * Returns the absolute backup file path.
 */
export async function backupDatabase(label: BackupTier | string = 'manual'): Promise<string> {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const tier = normalizeBackupTier(label);
    const createdDate = nextBackupTimestamp();
    const stamp = createdDate.toISOString().replace(/[:.]/g, '-');
    let fileName = `bsms-${stamp}-${tier}.sqlite`;
    if (fs.existsSync(path.join(BACKUP_DIR, fileName))) {
        fileName = `bsms-${stamp}-${Math.random().toString(36).slice(2, 6)}-${tier}.sqlite`;
    }
    const dest = path.join(BACKUP_DIR, fileName);
    const tmpPath = path.join(BACKUP_DIR, `.${fileName}.${process.pid}.${Date.now()}.tmp`);

    try {
        await db.backup(tmpPath);

        const integrity = verifySqliteFile(tmpPath);
        if (integrity.ok === false) {
            throw new Error(`Backup verification failed: ${integrity.error}`);
        }

        const sha256 = computeFileSha256(tmpPath);
        const stat = fs.statSync(tmpPath);
        fs.renameSync(tmpPath, dest);

        const manifest = readBackupManifest();
        const verifiedAt = new Date().toISOString();
        const entry: BackupManifestEntry = {
            name: fileName,
            label: tier,
            createdAt: createdDate.toISOString(),
            sizeBytes: stat.size,
            sha256,
            integrityCheck: 'ok',
            verifiedAt,
        };

        const exportRecord = exportBackupOffHost(dest, fileName, sha256, manifest);
        if (exportRecord) {
            entry.exported = exportRecord;
        }

        manifest.entries[fileName] = entry;
        pruneBackupsByTier(manifest);
        saveBackupManifest(manifest);

        return dest;
    } catch (err) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
    }
}

function pruneBackupsByTier(manifest: BackupManifest): void {
    if (!fs.existsSync(BACKUP_DIR)) return;
    const caps = getBackupRetentionCaps();
    const filesOnDisk = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.sqlite') && !f.startsWith('.'));
    const diskSet = new Set(filesOnDisk);

    // Drop stale manifest entries whose files are no longer on disk.
    for (const key of Object.keys(manifest.entries)) {
        if (!diskSet.has(key)) {
            delete manifest.entries[key];
        }
    }

    const byTier: Record<BackupTier, { name: string; sortKey: string; mtimeMs: number }[]> = {
        manual: [],
        scheduled: [],
        shutdown: [],
        'pre-restore': [],
    };

    for (const name of filesOnDisk) {
        const entry = manifest.entries[name];
        const tier = entry?.label ?? inferBackupTierFromName(name);
        const stat = fs.statSync(path.join(BACKUP_DIR, name));
        const sortKey = entry?.createdAt ?? stat.mtime.toISOString();
        byTier[tier].push({ name, sortKey, mtimeMs: stat.mtimeMs });
    }

    for (const tier of Object.keys(byTier) as BackupTier[]) {
        const list = byTier[tier].sort((a, b) => {
            const cmp = b.sortKey.localeCompare(a.sortKey);
            if (cmp !== 0) return cmp;
            if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
            return b.name.localeCompare(a.name);
        });
        const cap = caps[tier];
        for (const old of list.slice(cap)) {
            try { fs.unlinkSync(path.join(BACKUP_DIR, old.name)); } catch { /* best effort */ }
            delete manifest.entries[old.name];
        }
    }
}

export function listBackups(): BackupListItem[] {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    const manifest = readBackupManifest();
    return fs.readdirSync(BACKUP_DIR)
        .filter(f => f.endsWith('.sqlite') && !f.startsWith('.'))
        .map(f => {
            const stat = fs.statSync(path.join(BACKUP_DIR, f));
            const entry = manifest.entries[f];
            return {
                name: f,
                sizeBytes: stat.size,
                createdAt: entry?.createdAt ?? stat.mtime.toISOString(),
                label: entry?.label ?? inferBackupTierFromName(f),
                sha256: entry?.sha256 ?? null,
                integrityCheck: entry?.integrityCheck === 'ok' ? 'ok' as const : 'unverified' as const,
                verified: entry?.integrityCheck === 'ok' && typeof entry?.sha256 === 'string',
                verifiedAt: entry?.verifiedAt ?? null,
                ...(entry?.exported ? { exported: entry.exported } : {}),
            };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

export function readPendingRestore(): PendingRestoreMarker | null {
    if (!fs.existsSync(PENDING_RESTORE_PATH)) return null;
    try {
        const parsed = JSON.parse(fs.readFileSync(PENDING_RESTORE_PATH, 'utf8')) as Partial<PendingRestoreMarker>;
        if (!parsed || typeof parsed.backupName !== 'string' || typeof parsed.status !== 'string') {
            return null;
        }
        return parsed as PendingRestoreMarker;
    } catch {
        return null;
    }
}

export function getBackupStatus(): {
    backups: BackupListItem[];
    exportStatus: BackupExportStatus;
    pendingRestore: PendingRestoreMarker | null;
    retention: Record<BackupTier, number>;
} {
    const manifest = readBackupManifest();
    return {
        backups: listBackups(),
        exportStatus: manifest.exportStatus,
        pendingRestore: readPendingRestore(),
        retention: getBackupRetentionCaps(),
    };
}

export function stageBackupRestore(
    name: string,
    stagedBy: string
): { ok: true; pendingRestore: PendingRestoreMarker } | { ok: false; status: 400 | 404; error: string } {
    const resolved = resolveBackupFilePath(name);
    if (!resolved) {
        return { ok: false, status: 400, error: 'Invalid backup filename.' };
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return { ok: false, status: 404, error: 'Backup file not found.' };
    }

    const actualSha256 = computeFileSha256(resolved);
    const manifest = readBackupManifest();
    const manifestEntry = manifest.entries[name];
    if (manifestEntry?.sha256 && manifestEntry.sha256 !== actualSha256) {
        return {
            ok: false,
            status: 400,
            error: 'Backup checksum mismatch against manifest; refusing to stage restore.',
        };
    }

    const integrity = verifySqliteFile(resolved, true);
    if (integrity.ok === false) {
        return {
            ok: false,
            status: 400,
            error: `Backup integrity verification failed: ${integrity.error}`,
        };
    }

    const marker: PendingRestoreMarker = {
        backupName: name,
        sha256: actualSha256,
        stagedAt: new Date().toISOString(),
        stagedBy,
        status: 'pending',
    };
    writeJsonAtomic(PENDING_RESTORE_PATH, marker);
    return { ok: true, pendingRestore: marker };
}

function markPendingRestoreFailed(marker: Partial<PendingRestoreMarker> | null, reason: string): void {
    const failedMarker: PendingRestoreMarker = {
        backupName: typeof marker?.backupName === 'string' ? marker.backupName : 'unknown',
        sha256: typeof marker?.sha256 === 'string' ? marker.sha256 : '',
        stagedAt: typeof marker?.stagedAt === 'string' ? marker.stagedAt : new Date().toISOString(),
        stagedBy: typeof marker?.stagedBy === 'string' ? marker.stagedBy : 'unknown',
        status: 'failed',
        failedAt: new Date().toISOString(),
        error: reason,
    };
    try {
        writeJsonAtomic(PENDING_RESTORE_PATH, failedMarker);
    } catch (err) {
        console.error('[restore] Could not update failed pending-restore marker:', err instanceof Error ? err.message : err);
    }
}

function savePreRestoreSafetyCopy(): string | null {
    if (!fs.existsSync(DB_PATH)) return null;
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const createdDate = nextBackupTimestamp();
    const stamp = createdDate.toISOString().replace(/[:.]/g, '-');
    let fileName = `bsms-${stamp}-pre-restore.sqlite`;
    if (fs.existsSync(path.join(BACKUP_DIR, fileName))) {
        fileName = `bsms-${stamp}-${Math.random().toString(36).slice(2, 6)}-pre-restore.sqlite`;
    }
    const dest = path.join(BACKUP_DIR, fileName);

    // Checkpoint any existing WAL data into the main DB file before moving it aside.
    try {
        const existing = new Database(DB_PATH);
        try {
            existing.pragma('wal_checkpoint(TRUNCATE)');
        } finally {
            existing.close();
        }
    } catch {
        // Live DB may be damaged; still move it aside so recovery can proceed.
    }

    fs.copyFileSync(DB_PATH, dest);

    try {
        const integrity = verifySqliteFile(dest);
        if (integrity.ok) {
            const sha256 = computeFileSha256(dest);
            const stat = fs.statSync(dest);
            const manifest = readBackupManifest();
            manifest.entries[fileName] = {
                name: fileName,
                label: 'pre-restore',
                createdAt: createdDate.toISOString(),
                sizeBytes: stat.size,
                sha256,
                integrityCheck: 'ok',
                verifiedAt: new Date().toISOString(),
            };
            pruneBackupsByTier(manifest);
            saveBackupManifest(manifest);
        }
    } catch {
        // Best-effort manifest recording for the pre-restore safety copy.
    }

    return fileName;
}

function applyPendingRestoreIfPresent(): { backupName: string; stagedBy: string; preRestoreBackup: string | null } | null {
    if (!fs.existsSync(PENDING_RESTORE_PATH)) return null;

    let marker: PendingRestoreMarker;
    try {
        marker = JSON.parse(fs.readFileSync(PENDING_RESTORE_PATH, 'utf8')) as PendingRestoreMarker;
    } catch {
        console.error('[restore] Aborting staged restore: pending-restore.json is corrupt; preserving live database.');
        markPendingRestoreFailed(null, 'Corrupt pending-restore.json marker');
        return null;
    }

    if (marker.status !== 'pending') {
        return null;
    }

    const abort = (reason: string): null => {
        console.error(`[restore] Aborting staged restore for "${marker.backupName}": ${reason}. Live database preserved.`);
        markPendingRestoreFailed(marker, reason);
        return null;
    };

    const resolved = resolveBackupFilePath(marker.backupName);
    if (!resolved) {
        return abort('Invalid backup filename in pending-restore marker');
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return abort('Staged backup file no longer exists');
    }

    const actualSha256 = computeFileSha256(resolved);
    if (!marker.sha256 || actualSha256 !== marker.sha256) {
        return abort('Staged backup SHA-256 checksum mismatch');
    }

    const manifest = readBackupManifest();
    const manifestEntry = manifest.entries[marker.backupName];
    if (manifestEntry?.sha256 && manifestEntry.sha256 !== actualSha256) {
        return abort('Staged backup SHA-256 does not match manifest');
    }

    const integrity = verifySqliteFile(resolved, true);
    if (integrity.ok === false) {
        return abort(`Integrity check failed: ${integrity.error}`);
    }

    let preRestoreBackup: string | null = null;
    const dbDir = path.dirname(DB_PATH);
    if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
    const tmpRestorePath = path.join(dbDir, `.${path.basename(DB_PATH)}.restoring.${process.pid}.tmp`);

    try {
        preRestoreBackup = savePreRestoreSafetyCopy();
        fs.copyFileSync(resolved, tmpRestorePath);

        for (const suffix of ['-wal', '-shm']) {
            const walFile = `${DB_PATH}${suffix}`;
            if (fs.existsSync(walFile)) {
                fs.unlinkSync(walFile);
            }
        }

        fs.renameSync(tmpRestorePath, DB_PATH);
        fs.unlinkSync(PENDING_RESTORE_PATH);
        console.log(
            `[restore] Applied staged cold restore from "${marker.backupName}"`
            + (preRestoreBackup ? ` (pre-restore copy: "${preRestoreBackup}")` : '')
        );
        return {
            backupName: marker.backupName,
            stagedBy: marker.stagedBy || 'system',
            preRestoreBackup,
        };
    } catch (err) {
        try { if (fs.existsSync(tmpRestorePath)) fs.unlinkSync(tmpRestorePath); } catch { /* ignore */ }
        const message = err instanceof Error ? err.message : String(err);
        return abort(`Failed to replace database file: ${message}`);
    }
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

export function listDataSnapshots(): DataSnapshotSummary[] {
    const rows = db.prepare(`SELECT key, value, updated_at FROM app_data WHERE key LIKE '_snapshot_%' ORDER BY key DESC`).all() as
        { key: string; value: string; updated_at: string }[];
    const snapshots: DataSnapshotSummary[] = [];
    for (const row of rows) {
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
}

export function restoreDataSnapshot(
    key: string,
    allowedKeys: Set<string>,
    actor: string
): { ok: true; restoredKey: string; restoredCollections: string[]; safetySnapshotKey: string }
    | { ok: false; status: 400 | 404; error: string } {
    if (typeof key !== 'string' || !SAFE_SNAPSHOT_KEY_RE.test(key)) {
        return { ok: false, status: 400, error: 'Invalid snapshot key.' };
    }

    const row = db.prepare('SELECT value FROM app_data WHERE key = ?').get(key) as { value: string } | undefined;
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
            filtered[colKey] = value;
        }
    }

    // Take a safety snapshot AFTER reading the target snapshot so pruning cannot
    // evict the snapshot currently being restored.
    const safetySnapshotKey = createDataSnapshot(`pre-snapshot-restore by ${actor}`);

    const apply = db.transaction((entries: [string, unknown][]) => {
        clearAllData();
        for (const [colKey, value] of entries) {
            setData(colKey, value);
        }
    });
    apply(Object.entries(filtered));

    return {
        ok: true,
        restoredKey: key,
        restoredCollections: Object.keys(filtered),
        safetySnapshotKey,
    };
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
