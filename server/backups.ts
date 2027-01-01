import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { purgeSecrets } from './security/configSecrets.js';
import { ensureSecureDir, ensureSecureFile } from './security/fileModes.js';
import { getReceiptsRootDir } from './services/receiptStorage.js';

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

const SAFE_BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.sqlite$/;
const REQUIRED_RESTORE_TABLES = ['users', 'app_data', 'audit_log'];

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
    ensureSecureDir(dir);
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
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

/**
 * Backups leave the machine, so they carry no credentials and no login sessions
 * (restoring one must not revive a revoked session). VACUUM rewrites the file:
 * a plain DELETE leaves the old bytes readable in free pages.
 */
function scrubBackupFile(filePath: string): void {
    const copy = new Database(filePath);
    try {
        copy.pragma('journal_mode = DELETE');
        const tables = new Set((copy.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
            .map(t => t.name));
        if (tables.has('app_data')) purgeSecrets(copy);
        if (tables.has('sessions')) copy.exec('DELETE FROM sessions');
        copy.exec('VACUUM');
    } finally {
        copy.close();
    }
}

export interface BackupStore {
    readonly backupDir: string;
    backupDatabase(label?: BackupTier | string): Promise<string>;
    listBackups(): BackupListItem[];
    readBackupManifest(): BackupManifest;
    resolveBackupFilePath(name: string): string | null;
    readPendingRestore(): PendingRestoreMarker | null;
    getBackupStatus(): {
        backups: BackupListItem[];
        exportStatus: BackupExportStatus;
        pendingRestore: PendingRestoreMarker | null;
        retention: Record<BackupTier, number>;
    };
    stageBackupRestore(
        name: string,
        stagedBy: string
    ): { ok: true; pendingRestore: PendingRestoreMarker } | { ok: false; status: 400 | 404; error: string };
    scrubLegacyBackups(): number;
}

export interface BackupStoreDeps {
    dataDir: string;
    dbPath: string;
    requireDb: () => Database.Database;
    /** Writes `<base>.audit.jsonl` and its hash manifest next to a new backup. */
    writeAuditArchive: (basePath: string) => void;
}

/**
 * Backups, off-host export and staged cold restore for one database file.
 * `applyPendingRestoreIfPresent` must run before the database is opened.
 */
export function createBackupStore(deps: BackupStoreDeps) {
    const { dataDir, dbPath } = deps;
    const backupDir = path.join(dataDir, 'backups');
    const receiptsRootDir = getReceiptsRootDir(dataDir);
    const manifestPath = path.join(backupDir, 'manifest.json');
    const pendingRestorePath = path.join(dataDir, 'pending-restore.json');

    function copyReceiptsSnapshot(targetDir: string): void {
        if (!fs.existsSync(receiptsRootDir)) return;
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.cpSync(receiptsRootDir, targetDir, { recursive: true });
    }

    function restoreReceiptsSnapshot(sourceDir: string): void {
        if (!fs.existsSync(sourceDir)) return;
        const tmpReceiptsDir = path.join(dataDir, `.receipts.restoring.${process.pid}.tmp`);
        fs.rmSync(tmpReceiptsDir, { recursive: true, force: true });
        fs.cpSync(sourceDir, tmpReceiptsDir, { recursive: true });
        fs.rmSync(receiptsRootDir, { recursive: true, force: true });
        fs.renameSync(tmpReceiptsDir, receiptsRootDir);
    }

    let lastBackupTimestampMs = 0;

    function nextBackupTimestamp(): Date {
        const now = Date.now();
        const next = now > lastBackupTimestampMs ? now : lastBackupTimestampMs + 1;
        lastBackupTimestampMs = next;
        return new Date(next);
    }

    /**
     * Strictly validate a backup filename to block path traversal and non-SQLite files.
     * Returns the resolved absolute path inside backupDir, or null if invalid.
     */
    function resolveBackupFilePath(name: string): string | null {
        if (typeof name !== 'string' || !name) return null;
        if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
            return null;
        }
        if (path.basename(name) !== name) return null;
        if (!SAFE_BACKUP_NAME_RE.test(name)) return null;

        const baseDir = path.resolve(backupDir);
        const resolved = path.resolve(baseDir, name);
        if (!resolved.startsWith(baseDir + path.sep)) return null;
        return resolved;
    }

    function readBackupManifest(): BackupManifest {
        const exportDir = getBackupExportDir();
        const fallback: BackupManifest = {
            version: 1,
            updatedAt: new Date().toISOString(),
            entries: {},
            exportStatus: defaultExportStatus(),
        };
        if (!fs.existsSync(manifestPath)) return fallback;
        try {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<BackupManifest>;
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
        writeJsonAtomic(manifestPath, manifest);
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
     * Writes to a temporary file, removes credentials and sessions, verifies PRAGMA integrity_check, computes SHA-256,
     * renames atomically, writes the hashed audit archive, updates manifest.json, optionally exports to
     * BACKUP_EXPORT_DIR, and enforces per-tier retention caps.
     * Returns the absolute backup file path.
     */
    async function backupDatabase(label: BackupTier | string = 'manual'): Promise<string> {
        ensureSecureDir(backupDir);
        const tier = normalizeBackupTier(label);
        const createdDate = nextBackupTimestamp();
        const stamp = createdDate.toISOString().replace(/[:.]/g, '-');
        let fileName = `bsms-${stamp}-${tier}.sqlite`;
        if (fs.existsSync(path.join(backupDir, fileName))) {
            fileName = `bsms-${stamp}-${Math.random().toString(36).slice(2, 6)}-${tier}.sqlite`;
        }
        const dest = path.join(backupDir, fileName);
        const tmpPath = path.join(backupDir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);

        try {
            await deps.requireDb().backup(tmpPath);
            ensureSecureFile(tmpPath);
            scrubBackupFile(tmpPath);

            const integrity = verifySqliteFile(tmpPath);
            if (integrity.ok === false) {
                throw new Error(`Backup verification failed: ${integrity.error}`);
            }

            const sha256 = computeFileSha256(tmpPath);
            const stat = fs.statSync(tmpPath);
            fs.renameSync(tmpPath, dest);
            const backupStem = dest.slice(0, -'.sqlite'.length);
            deps.writeAuditArchive(backupStem);
            copyReceiptsSnapshot(`${backupStem}.receipts`);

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
        if (!fs.existsSync(backupDir)) return;
        const caps = getBackupRetentionCaps();
        const pending = readPendingRestore();
        const filesOnDisk = fs.readdirSync(backupDir).filter(f => f.endsWith('.sqlite') && !f.startsWith('.'));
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
            const stat = fs.statSync(path.join(backupDir, name));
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
                // A restart takes a shutdown backup; it must not evict the staged one.
                if (pending?.status === 'pending' && old.name === pending.backupName) continue;
                const stem = old.name.slice(0, -'.sqlite'.length);
                for (const file of [old.name, `${stem}.audit.jsonl`, `${stem}.audit.sha256.json`]) {
                    try { fs.unlinkSync(path.join(backupDir, file)); } catch { /* best effort */ }
                }
                try { fs.rmSync(path.join(backupDir, `${stem}.receipts`), { recursive: true, force: true }); } catch { /* best effort */ }
                delete manifest.entries[old.name];
            }
        }
    }

    function listBackups(): BackupListItem[] {
        if (!fs.existsSync(backupDir)) return [];
        const manifest = readBackupManifest();
        return fs.readdirSync(backupDir)
            .filter(f => f.endsWith('.sqlite') && !f.startsWith('.'))
            .map(f => {
                const stat = fs.statSync(path.join(backupDir, f));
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

    function readPendingRestore(): PendingRestoreMarker | null {
        if (!fs.existsSync(pendingRestorePath)) return null;
        try {
            const parsed = JSON.parse(fs.readFileSync(pendingRestorePath, 'utf8')) as Partial<PendingRestoreMarker>;
            if (!parsed || typeof parsed.backupName !== 'string' || typeof parsed.status !== 'string') {
                return null;
            }
            return parsed as PendingRestoreMarker;
        } catch {
            return null;
        }
    }

    function getBackupStatus(): {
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

    function stageBackupRestore(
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
        writeJsonAtomic(pendingRestorePath, marker);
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
            writeJsonAtomic(pendingRestorePath, failedMarker);
        } catch (err) {
            console.error('[restore] Could not update failed pending-restore marker:', err instanceof Error ? err.message : err);
        }
    }

    function savePreRestoreSafetyCopy(): string | null {
        if (!fs.existsSync(dbPath)) return null;
        ensureSecureDir(backupDir);

        const createdDate = nextBackupTimestamp();
        const stamp = createdDate.toISOString().replace(/[:.]/g, '-');
        let fileName = `bsms-${stamp}-pre-restore.sqlite`;
        if (fs.existsSync(path.join(backupDir, fileName))) {
            fileName = `bsms-${stamp}-${Math.random().toString(36).slice(2, 6)}-pre-restore.sqlite`;
        }
        const dest = path.join(backupDir, fileName);

        // Checkpoint any existing WAL data into the main DB file before moving it aside.
        try {
            const existing = new Database(dbPath);
            try {
                existing.pragma('wal_checkpoint(TRUNCATE)');
            } finally {
                existing.close();
            }
        } catch {
            // Live DB may be damaged; still move it aside so recovery can proceed.
        }

        fs.copyFileSync(dbPath, dest);
        ensureSecureFile(dest);
        try { copyReceiptsSnapshot(`${dest.slice(0, -'.sqlite'.length)}.receipts`); } catch { /* best effort */ }

        try {
            scrubBackupFile(dest);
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
        if (!fs.existsSync(pendingRestorePath)) return null;

        let marker: PendingRestoreMarker;
        try {
            marker = JSON.parse(fs.readFileSync(pendingRestorePath, 'utf8')) as PendingRestoreMarker;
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
        const dbDir = path.dirname(dbPath);
        if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
        const tmpRestorePath = path.join(dbDir, `.${path.basename(dbPath)}.restoring.${process.pid}.tmp`);

        try {
            // Copy first: saving the safety copy prunes its tier, which may hold the source.
            fs.copyFileSync(resolved, tmpRestorePath);
            preRestoreBackup = savePreRestoreSafetyCopy();

            for (const suffix of ['-wal', '-shm']) {
                const walFile = `${dbPath}${suffix}`;
                if (fs.existsSync(walFile)) {
                    fs.unlinkSync(walFile);
                }
            }

            ensureSecureFile(tmpRestorePath);
            fs.renameSync(tmpRestorePath, dbPath);
            restoreReceiptsSnapshot(`${resolved.slice(0, -'.sqlite'.length)}.receipts`);
            fs.unlinkSync(pendingRestorePath);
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
     * Backups written before credentials moved out of SQLite may still hold them in
     * plaintext. Scrub every unrecorded backup and add it to the manifest.
     */
    function scrubLegacyBackups(): number {
        if (!fs.existsSync(backupDir)) return 0;
        const manifest = readBackupManifest();
        let scrubbed = 0;
        for (const name of fs.readdirSync(backupDir)) {
            const filePath = resolveBackupFilePath(name);
            if (!filePath || manifest.entries[name]) continue;
            const tmpPath = path.join(backupDir, `.${name}.${process.pid}.${Date.now()}.tmp`);
            try {
                const { mtime } = fs.statSync(filePath);
                fs.copyFileSync(filePath, tmpPath);
                ensureSecureFile(tmpPath);
                scrubBackupFile(tmpPath);
                const integrity = verifySqliteFile(tmpPath);
                if (integrity.ok === false) throw new Error(integrity.error);
                fs.utimesSync(tmpPath, mtime, mtime);
                fs.renameSync(tmpPath, filePath);
                manifest.entries[name] = {
                    name,
                    label: inferBackupTierFromName(name),
                    createdAt: mtime.toISOString(),
                    sizeBytes: fs.statSync(filePath).size,
                    sha256: computeFileSha256(filePath),
                    integrityCheck: 'ok',
                    verifiedAt: new Date().toISOString(),
                };
                scrubbed += 1;
            } catch (err) {
                fs.rmSync(tmpPath, { force: true });
                console.warn(`[backup] Could not scrub older backup ${name}:`, err instanceof Error ? err.message : err);
            }
        }
        if (scrubbed > 0) saveBackupManifest(manifest);
        return scrubbed;
    }

    const api: BackupStore = {
        backupDir,
        backupDatabase,
        listBackups,
        readBackupManifest,
        resolveBackupFilePath,
        readPendingRestore,
        getBackupStatus,
        stageBackupRestore,
        scrubLegacyBackups,
    };
    return { ...api, applyPendingRestoreIfPresent };
}
