/**
 * Tiered backups, off-host export, staged cold restore, pre-reset snapshot
 * recovery, and drained graceful shutdown tests.
 *
 * Uses isolated temp directories and never touches the developer's data/ folder.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// ---------------------------------------------------------------------------
// Part 1: Direct DB-layer unit tests (isolated BSMS_DATA_DIR & DATABASE_PATH)
// ---------------------------------------------------------------------------

const UNIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-backup-unit-'));
const UNIT_DB = path.join(UNIT_DIR, 'bsms.sqlite');
process.env.BSMS_DATA_DIR = UNIT_DIR;
process.env.DATABASE_PATH = UNIT_DB;
process.env.BACKUP_RETENTION_MANUAL = '3';
process.env.BACKUP_RETENTION_SCHEDULED = '2';
process.env.BACKUP_RETENTION_SHUTDOWN = '2';

const dbMod = await import('../server/db.ts');
dbMod.initDb();
dbMod.seedUsersIfEmpty();

after(() => {
    try { dbMod.closeDb(); } catch { /* ignore */ }
    try { fs.rmSync(UNIT_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('backups: verification, manifest, tiered retention, and off-host export', () => {
    it('verifies PRAGMA integrity_check and records matching SHA-256 in manifest.json', async () => {
        delete process.env.BACKUP_EXPORT_DIR;
        dbMod.setData('inventory', [{ id: 'B-1', model: 'Exide 150Ah' }]);

        const filePath = await dbMod.backupDatabase('manual');
        const fileName = path.basename(filePath);
        assert.ok(fs.existsSync(filePath), 'backup file should exist');
        assert.ok(fs.existsSync(dbMod.BACKUP_MANIFEST_PATH), 'manifest.json should exist');

        const manifest = dbMod.readBackupManifest();
        const entry = manifest.entries[fileName];
        assert.ok(entry, 'manifest must contain an entry for the backup');
        assert.equal(entry.label, 'manual');
        assert.equal(entry.integrityCheck, 'ok');
        assert.equal(entry.sha256, dbMod.computeFileSha256(filePath));

        const check = dbMod.verifySqliteFile(filePath, true);
        assert.equal(check.ok, true);
    });

    it('enforces independent per-tier retention so frequent shutdowns never evict manual or scheduled backups', async () => {
        delete process.env.BACKUP_EXPORT_DIR;

        // Create 2 more manual (total 3, cap = 3) and 2 scheduled (cap = 2).
        const m2 = path.basename(await dbMod.backupDatabase('manual'));
        const m3 = path.basename(await dbMod.backupDatabase('manual'));
        const s1 = path.basename(await dbMod.backupDatabase('scheduled'));
        const s2 = path.basename(await dbMod.backupDatabase('scheduled'));

        // Now create 5 shutdown backups (cap = 2).
        const shutdowns: string[] = [];
        for (let i = 0; i < 5; i++) {
            shutdowns.push(path.basename(await dbMod.backupDatabase('shutdown')));
        }

        const listed = dbMod.listBackups();
        const manualList = listed.filter(b => b.label === 'manual');
        const scheduledList = listed.filter(b => b.label === 'scheduled');
        const shutdownList = listed.filter(b => b.label === 'shutdown');

        assert.equal(manualList.length, 3, 'manual tier keeps its 3 backups');
        assert.equal(scheduledList.length, 2, 'scheduled tier keeps its 2 backups');
        assert.equal(shutdownList.length, 2, 'shutdown tier pruned to its cap of 2');

        assert.ok(manualList.some(b => b.name === m2));
        assert.ok(manualList.some(b => b.name === m3));
        assert.ok(scheduledList.some(b => b.name === s1));
        assert.ok(scheduledList.some(b => b.name === s2));
        // Only the 2 newest shutdown backups survive.
        assert.deepEqual(
            shutdownList.map(b => b.name).sort(),
            shutdowns.slice(-2).sort()
        );
    });

    it('exports verified backup and .sha256 atomically when BACKUP_EXPORT_DIR is configured', async () => {
        const exportDir = path.join(UNIT_DIR, 'external-usb');
        process.env.BACKUP_EXPORT_DIR = exportDir;

        const filePath = await dbMod.backupDatabase('manual');
        const fileName = path.basename(filePath);
        const exportedSqlite = path.join(exportDir, fileName);
        const exportedSha = path.join(exportDir, `${fileName}.sha256`);

        assert.ok(fs.existsSync(exportedSqlite), 'exported .sqlite must exist');
        assert.ok(fs.existsSync(exportedSha), 'exported .sha256 must exist');

        const localHash = dbMod.computeFileSha256(filePath);
        const exportedHash = dbMod.computeFileSha256(exportedSqlite);
        assert.equal(exportedHash, localHash);
        assert.equal(fs.readFileSync(exportedSha, 'utf8').trim(), `${localHash}  ${fileName}`);

        const status = dbMod.getBackupStatus();
        assert.equal(status.exportStatus.enabled, true);
        assert.equal(status.exportStatus.lastStatus, 'ok');
        assert.equal(status.exportStatus.lastError, null);
        assert.equal(status.exportStatus.lastExportedFile, fileName);
    });

    it('preserves local verified backup and reports export warning when BACKUP_EXPORT_DIR is unavailable', async () => {
        // Point BACKUP_EXPORT_DIR to a regular file so mkdir/copy fails deterministically.
        const blockerFile = path.join(UNIT_DIR, 'not-a-directory');
        fs.writeFileSync(blockerFile, 'occupied', 'utf8');
        process.env.BACKUP_EXPORT_DIR = path.join(blockerFile, 'sub');

        const filePath = await dbMod.backupDatabase('manual');
        const fileName = path.basename(filePath);

        assert.ok(fs.existsSync(filePath), 'local backup must still succeed');
        const status = dbMod.getBackupStatus();
        assert.equal(status.exportStatus.enabled, true);
        assert.equal(status.exportStatus.lastStatus, 'error');
        assert.ok(status.exportStatus.lastError && status.exportStatus.lastError.length > 0);

        const item = status.backups.find(b => b.name === fileName);
        assert.ok(item?.verified, 'local backup remains verified in manifest');
        assert.equal(item?.exported?.ok, false);

        delete process.env.BACKUP_EXPORT_DIR;
    });

    it('never evicts the backup a restore is staged from', async () => {
        const staged = path.basename(await dbMod.backupDatabase('shutdown'));
        assert.equal(dbMod.getDefaultDb().stageBackupRestore(staged, 'admin').ok, true);
        try {
            for (let i = 0; i < 3; i++) await dbMod.backupDatabase('shutdown');
            assert.ok(dbMod.listBackups().some(b => b.name === staged));
        } finally {
            fs.rmSync(path.join(UNIT_DIR, 'pending-restore.json'));
        }
    });

    it('scrubs credentials out of backups taken by older versions', () => {
        const name = 'bsms-2024-01-01T00-00-00-000Z-manual.sqlite';
        const file = path.join(dbMod.BACKUP_DIR, name);
        const old = new Database(file);
        old.exec('CREATE TABLE app_data (key TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER, updated_at TEXT)');
        old.prepare('INSERT INTO app_data VALUES (?, ?, 1, ?)').run('_secrets', '{"eInvoiceApiKey":"legacy-leak"}', 'x');
        old.prepare('INSERT INTO app_data VALUES (?, ?, 1, ?)').run('inventory', '[{"id":"KEEP"}]', 'x');
        old.close();

        assert.equal(dbMod.scrubLegacyBackups(), 1);
        const bytes = fs.readFileSync(file, 'latin1');
        assert.ok(!bytes.includes('legacy-leak'));
        assert.ok(bytes.includes('KEEP'));
        assert.equal(dbMod.listBackups().find(b => b.name === name)?.verified, true);
        assert.equal(dbMod.scrubLegacyBackups(), 0);
    });

    it('snapshot restore keeps versions rising so stale clients still conflict', () => {
        const db = dbMod.getDefaultDb();
        db.setData('expenses', ['old']);
        const snapshotKey = db.createDataSnapshot('test');
        db.setData('expenses', ['new']);
        db.setData('suppliers', ['added later']);
        const before = db.getData('expenses')!.version;
        const result = db.restoreDataSnapshot(snapshotKey, new Set(['inventory', 'expenses', 'suppliers']), 'admin');
        assert.equal(result.ok, true);
        assert.deepEqual(db.getData('expenses'), { value: ['old'], version: before + 1 });
        assert.equal(db.getData('suppliers'), null);
        assert.equal(db.putDataStrict('expenses', ['stale'], before).ok, false);
    });

    it('blocks path traversal and non-sqlite filenames in resolveBackupFilePath', () => {
        assert.equal(dbMod.resolveBackupFilePath('../bsms.sqlite'), null);
        assert.equal(dbMod.resolveBackupFilePath('..\\bsms.sqlite'), null);
        assert.equal(dbMod.resolveBackupFilePath('sub/file.sqlite'), null);
        assert.equal(dbMod.resolveBackupFilePath('manifest.json'), null);
        assert.equal(dbMod.resolveBackupFilePath('.hidden.sqlite'), null);
        assert.equal(dbMod.resolveBackupFilePath(''), null);
        assert.ok(dbMod.resolveBackupFilePath('bsms-2026-manual.sqlite')?.endsWith('bsms-2026-manual.sqlite'));
    });
});

// ---------------------------------------------------------------------------
// Part 2: End-to-end live server tests (download, staged cold restore,
//         corrupt restore abort, snapshots, auth, and drained shutdown)
// ---------------------------------------------------------------------------

interface RunningServer {
    child: ChildProcess;
    port: number;
    baseUrl: string;
    logPath: string;
    stop: (signal?: NodeJS.Signals) => Promise<number | null>;
}

async function startBuiltServer(
    dataDir: string,
    port: number,
    extraEnv: Record<string, string> = {}
): Promise<RunningServer> {
    if (!fs.existsSync('dist-server/index.cjs')) {
        throw new Error('dist-server/index.cjs not found — run `bun run build:server` before tests');
    }
    const logPath = path.join(dataDir, `server-${port}.log`);
    const logFd = fs.openSync(logPath, 'a');
    let spawnErr: Error | null = null;

    const child = spawn(process.execPath, ['dist-server/index.cjs'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: String(port),
            BSMS_DATA_DIR: dataDir,
            DATABASE_PATH: path.join(dataDir, 'bsms.sqlite'),
            BSMS_HTTPS: 'false',
            BSMS_DEV: 'false',
            SEMANTIC_LAYER_AUTO_START: 'false',
            BACKUP_INTERVAL_MINUTES: '0',
            ...extraEnv,
        },
        stdio: ['ignore', logFd, logFd],
    });
    child.on('error', err => { spawnErr = err; });

    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (spawnErr) {
            fs.closeSync(logFd);
            throw spawnErr;
        }
        if (child.exitCode !== null) {
            fs.closeSync(logFd);
            const logs = fs.readFileSync(logPath, 'utf8');
            throw new Error(`Server exited early (code ${child.exitCode}):\n${logs}`);
        }
        try {
            const res = await fetch(`${baseUrl}/api/health`);
            if (res.ok) break;
        } catch { /* wait */ }
        await new Promise(r => setTimeout(r, 150));
    }

    const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<number | null> => {
        if (child.exitCode !== null) {
            try { fs.closeSync(logFd); } catch { /* ignore */ }
            return child.exitCode;
        }
        const code = await new Promise<number | null>(resolve => {
            const killTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }, 8000);
            killTimer.unref();
            child.once('exit', exitCode => {
                clearTimeout(killTimer);
                resolve(exitCode);
            });
            child.kill(signal);
        });
        try { fs.closeSync(logFd); } catch { /* ignore */ }
        return code;
    };

    return { child, port, baseUrl, logPath, stop };
}

/** Logs in, rotating the seeded password the first time (required before any business endpoint). */
async function loginAs(baseUrl: string, username: string, seededPassword: string): Promise<string> {
    const rotatedPassword = `${seededPassword}-Rotated!1`;
    const post = (route: string, body: unknown, token?: string) => fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
    });

    const rotated = await post('/api/auth/login', { username, password: rotatedPassword });
    if (rotated.status === 200) return ((await rotated.json()) as { token: string }).token;

    const first = await post('/api/auth/login', { username, password: seededPassword });
    assert.equal(first.status, 200, `login failed for ${username}`);
    const { token } = (await first.json()) as { token: string };
    const change = await post('/api/auth/change-password', { currentPassword: seededPassword, newPassword: rotatedPassword }, token);
    assert.equal(change.status, 200);
    return ((await change.json()) as { token: string }).token;
}

describe('live server: backup download, staged cold restore, snapshots, and drained shutdown', () => {
    const E2E_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-restore-e2e-'));
    const BASE_PORT = 4120 + Math.floor(Math.random() * 100);
    let currentServer: RunningServer | null = null;

    after(async () => {
        if (currentServer) {
            await currentServer.stop('SIGTERM');
            currentServer = null;
        }
        try { fs.rmSync(E2E_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('enforces admin-only auth, downloads verified backups, and blocks traversal', async () => {
        const exportDir = path.join(E2E_DIR, 'offhost');
        currentServer = await startBuiltServer(E2E_DIR, BASE_PORT, { BACKUP_EXPORT_DIR: exportDir });
        const adminToken = await loginAs(currentServer.baseUrl, 'admin', 'admin123');
        const staffToken = await loginAs(currentServer.baseUrl, 'staff', 'staff123');

        // Seed initial data.
        const put1 = await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ value: [{ id: 'BAT-ORIG', brand: 'Amaron' }], version: 0 }),
        });
        assert.equal(put1.status, 200);

        // Staff must be rejected on backup & snapshot endpoints.
        for (const [method, url] of [
            ['GET', '/api/backup'],
            ['POST', '/api/backup'],
            ['GET', '/api/data/snapshots'],
        ] as const) {
            const staffRes: Response = await fetch(`${currentServer.baseUrl}${url}`, {
                method,
                headers: { Authorization: `Bearer ${staffToken}` },
            });
            assert.equal(staffRes.status, 403, `staff must get 403 on ${method} ${url}`);
        }

        // Admin creates a verified manual backup.
        const createRes = await fetch(`${currentServer.baseUrl}/api/backup`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as {
            ok: boolean;
            file: string;
            backup: { name: string; sha256: string; label: string };
            exportStatus: { enabled: boolean; lastStatus: string };
        };
        assert.equal(created.ok, true);
        assert.equal(created.backup.label, 'manual');
        assert.equal(created.exportStatus.enabled, true);
        assert.equal(created.exportStatus.lastStatus, 'ok');

        // Download the backup and verify bytes match SQLite header + SHA-256 header.
        const dlRes = await fetch(`${currentServer.baseUrl}/api/backup/${encodeURIComponent(created.backup.name)}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get('x-backup-sha256'), created.backup.sha256);
        const buf = Buffer.from(await dlRes.arrayBuffer());
        assert.equal(buf.subarray(0, 15).toString('utf8'), 'SQLite format 3');

        // Path traversal must be rejected with 400.
        const trav1 = await fetch(`${currentServer.baseUrl}/api/backup/${encodeURIComponent('../bsms.sqlite')}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(trav1.status, 400);

        const trav2 = await fetch(`${currentServer.baseUrl}/api/backup/manifest.json`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(trav2.status, 400);
    });

    it('lists and restores _snapshot_* entries in place without restarting', async () => {
        assert.ok(currentServer);
        const adminToken = await loginAs(currentServer.baseUrl, 'admin', 'admin123');

        // Reset creates a _snapshot_* row and clears public collections.
        const resetRes = await fetch(`${currentServer.baseUrl}/api/data/reset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ confirmText: 'RESET' }),
        });
        assert.equal(resetRes.status, 200);
        const { snapshotKey } = (await resetRes.json()) as { snapshotKey: string };

        // Verify inventory is gone after reset.
        const afterReset = await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(afterReset.status, 404);

        // List snapshots and verify our pre-reset snapshot appears.
        const listRes = await fetch(`${currentServer.baseUrl}/api/data/snapshots`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(listRes.status, 200);
        const { snapshots } = (await listRes.json()) as { snapshots: { key: string; collectionCount: number }[] };
        assert.ok(snapshots.some(s => s.key === snapshotKey && s.collectionCount >= 1));

        // Restore snapshot in place.
        const restoreRes = await fetch(
            `${currentServer.baseUrl}/api/data/snapshots/${encodeURIComponent(snapshotKey)}/restore`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${adminToken}` },
            }
        );
        assert.equal(restoreRes.status, 200);

        // Verify inventory is restored immediately without restart.
        const restored = await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(restored.status, 200);
        const body = (await restored.json()) as { data: { id: string; brand: string }[] };
        assert.deepEqual(body.data, [{ id: 'BAT-ORIG', brand: 'Amaron' }]);
    });

    it('stages a cold restore, applies it on startup with a pre-restore copy, and aborts corrupt staged restores', async () => {
        assert.ok(currentServer);
        const adminToken = await loginAs(currentServer.baseUrl, 'admin', 'admin123');

        // Find the earlier manual backup (which contains BAT-ORIG).
        const listRes = await fetch(`${currentServer.baseUrl}/api/backup`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        const listBody = (await listRes.json()) as { backups: { name: string; label: string }[] };
        const manualBackup = listBody.backups.find(b => b.label === 'manual');
        assert.ok(manualBackup, 'manual backup must exist');

        // Mutate live inventory to a different value so we can prove restore rolls it back.
        const curInv = (await (await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        })).json()) as { version: number };

        const putMutated = await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ value: [{ id: 'BAT-MUTATED', brand: 'Changed' }], version: curInv.version }),
        });
        assert.equal(putMutated.status, 200);

        // Stage restore to the earlier manual backup.
        const stageRes = await fetch(
            `${currentServer.baseUrl}/api/backup/${encodeURIComponent(manualBackup.name)}/stage-restore`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${adminToken}` },
            }
        );
        assert.equal(stageRes.status, 200);
        const pendingPath = path.join(E2E_DIR, 'pending-restore.json');
        assert.ok(fs.existsSync(pendingPath), 'pending-restore.json must be written');

        // Stop server cleanly and restart to trigger cold restore in initDb().
        const exitCode = await currentServer.stop('SIGTERM');
        assert.equal(exitCode, 0);
        currentServer = await startBuiltServer(E2E_DIR, BASE_PORT + 1);

        // Marker must be cleared after successful startup restore.
        assert.equal(fs.existsSync(pendingPath), false, 'pending-restore.json must be removed after apply');

        const oldSession = await fetch(`${currentServer.baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(oldSession.status, 401, 'a restore must sign everyone out');

        const adminToken2 = await loginAs(currentServer.baseUrl, 'admin', 'admin123');
        const invAfterRestore = (await (await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            headers: { Authorization: `Bearer ${adminToken2}` },
        })).json()) as { data: { id: string; brand: string }[] };
        assert.deepEqual(invAfterRestore.data, [{ id: 'BAT-ORIG', brand: 'Amaron' }]);

        // A pre-restore safety copy must have been saved in backups.
        const backupsAfter = (await (await fetch(`${currentServer.baseUrl}/api/backup`, {
            headers: { Authorization: `Bearer ${adminToken2}` },
        })).json()) as { backups: { name: string; label: string }[] };
        assert.ok(
            backupsAfter.backups.some(b => b.label === 'pre-restore'),
            'pre-restore safety copy must be recorded'
        );

        // Failure case: stage a restore, then corrupt the backup file before restart.
        const stageRes2 = await fetch(
            `${currentServer.baseUrl}/api/backup/${encodeURIComponent(manualBackup.name)}/stage-restore`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${adminToken2}` },
            }
        );
        assert.equal(stageRes2.status, 200);

        await currentServer.stop('SIGTERM');

        // Tamper with the staged backup file on disk.
        const stagedPath = path.join(E2E_DIR, 'backups', manualBackup.name);
        fs.writeFileSync(stagedPath, 'CORRUPTED_SQLITE_BYTES', 'utf8');

        // Restart: server must abort restore, preserve live DB, and mark pending-restore.json as failed.
        currentServer = await startBuiltServer(E2E_DIR, BASE_PORT + 2);
        const failedMarker = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as { status: string; error?: string };
        assert.equal(failedMarker.status, 'failed');
        assert.ok(failedMarker.error && failedMarker.error.length > 0);

        const adminToken3 = await loginAs(currentServer.baseUrl, 'admin', 'admin123');
        const invPreserved = (await (await fetch(`${currentServer.baseUrl}/api/data/inventory`, {
            headers: { Authorization: `Bearer ${adminToken3}` },
        })).json()) as { data: { id: string; brand: string }[] };
        assert.deepEqual(invPreserved.data, [{ id: 'BAT-ORIG', brand: 'Amaron' }]);
    });

    it('runs one drained shutdown sequence with one verified shutdown backup on repeated SIGINT/SIGTERM', async () => {
        const SHUTDOWN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-shutdown-e2e-'));
        try {
            const srv = await startBuiltServer(SHUTDOWN_DIR, BASE_PORT + 10);

            // Send repeated SIGINT and SIGTERM signals in rapid succession.
            const exitPromise = new Promise<number | null>(resolve => {
                srv.child.once('exit', code => resolve(code));
            });
            srv.child.kill('SIGINT');
            srv.child.kill('SIGTERM');
            srv.child.kill('SIGINT');

            const exitCode = await exitPromise;
            assert.equal(exitCode, 0, 'server must exit cleanly with code 0');

            // Verify exactly ONE shutdown backup was created and verified in manifest.json.
            const backupsDir = path.join(SHUTDOWN_DIR, 'backups');
            const shutdownFiles = fs.readdirSync(backupsDir).filter(f => f.endsWith('-shutdown.sqlite'));
            assert.equal(shutdownFiles.length, 1, `expected exactly 1 shutdown backup, got ${shutdownFiles.length}`);

            const manifest = JSON.parse(
                fs.readFileSync(path.join(backupsDir, 'manifest.json'), 'utf8')
            ) as { entries: Record<string, { label: string; integrityCheck: string; sha256: string }> };
            const entry = manifest.entries[shutdownFiles[0]!];
            assert.ok(entry);
            assert.equal(entry.label, 'shutdown');
            assert.equal(entry.integrityCheck, 'ok');
            assert.equal(entry.sha256.length, 64);

            // Verify the main DB opens cleanly with PRAGMA integrity_check = ok.
            const checkDb = new Database(path.join(SHUTDOWN_DIR, 'bsms.sqlite'), { readonly: true });
            const rows = checkDb.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
            checkDb.close();
            assert.deepEqual(rows, [{ integrity_check: 'ok' }]);
        } finally {
            try { fs.rmSync(SHUTDOWN_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });
});
