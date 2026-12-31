import './loadEnv.js';
import path from 'path';
import fs from 'fs';
import http from 'http';
import https from 'https';
import type { Server } from 'node:http';
import { initDb, seedUsersIfEmpty, closeDb, backupDatabase, pruneExpiredSessions, scrubLegacyBackups } from './db.js';
import { createApp } from './app.js';
import { closeAllEventStreams } from './routes/events.js';
import { closeSaleQueueStreams } from './routes/saleQueue.js';
import { isLoopbackHost } from './security/urlValidation.js';
import { initSecretStore, migrateLegacySecretsFromDb } from './services/secretStore.js';
import { ensureSemanticLayerRunning, shutdownSemanticLayer } from './services/ai/semanticLayerProcess.js';
import { logNetworkAccess } from './networkInfo.js';
import { ensureLocalCerts } from './localCerts.js';
import { findAvailablePort, parsePreferredPort, PREFERRED_API_PORT } from './portUtils.js';
import { getDevFrontendPort, resolveHttpsAvailable, writeDevRuntime } from './devRuntime.js';

initDb();
seedUsersIfEmpty();
pruneExpiredSessions();

const SESSION_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const sessionPruneTimer = setInterval(() => {
    try {
        pruneExpiredSessions();
    } catch (err) {
        console.warn('[sessions] Periodic prune failed:', err instanceof Error ? err.message : err);
    }
}, SESSION_PRUNE_INTERVAL_MS);
sessionPruneTimer.unref();

const distPath = path.resolve(process.cwd(), 'dist');
const isDevMode = process.env.BSMS_DEV === 'true';
const isServingBuiltFrontend = !isDevMode && fs.existsSync(distPath);
let serverUsesHttps = false;
let bindHost = '127.0.0.1';
let listeningPort = PREFERRED_API_PORT;

const app = createApp({
    distPath,
    isDevMode,
    getListeningPort: () => listeningPort,
    getServerUsesHttps: () => serverUsesHttps,
    getBindHost: () => bindHost,
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function resolveBindHost(usesHttps: boolean): string {
    const configured = process.env.BSMS_HOST?.trim();
    if (configured) return configured;
    if (process.env.BSMS_DESKTOP_MANAGED === 'true' || !usesHttps) {
        return '127.0.0.1';
    }
    return '0.0.0.0';
}

async function resolveApiPort(host: string): Promise<number> {
    const preferred = parsePreferredPort(process.env.PORT, PREFERRED_API_PORT);
    return findAvailablePort(host, preferred);
}

function listenServer(createServer: () => Server, port: number, host: string): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(port, host, () => resolve(server));
    });
}

let activeServer: Server | null = null;
let scheduledBackupTimer: ReturnType<typeof setInterval> | null = null;
let scheduledBackupInFlight = false;
let shuttingDown = false;

function resolveScheduledBackupIntervalMs(): number {
    const rawMs = process.env.BACKUP_SCHEDULE_INTERVAL_MS?.trim();
    if (rawMs) {
        const parsed = Number.parseInt(rawMs, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }

    const rawMinutes = process.env.BACKUP_INTERVAL_MINUTES?.trim().toLowerCase();
    if (rawMinutes !== undefined && rawMinutes !== '') {
        if (rawMinutes === 'false' || rawMinutes === '0') return 0;
        const parsed = Number.parseFloat(rawMinutes);
        return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 60_000) : 0;
    }

    // Default to every 6 hours in production; disabled by default in dev watch mode.
    return isDevMode ? 0 : 6 * 60 * 60 * 1000;
}

function startScheduledBackupTimer(): void {
    const intervalMs = resolveScheduledBackupIntervalMs();
    if (intervalMs <= 0) return;

    scheduledBackupTimer = setInterval(() => {
        if (shuttingDown || scheduledBackupInFlight) return;
        scheduledBackupInFlight = true;
        void backupDatabase('scheduled')
            .catch(err => {
                console.warn('[backup] Scheduled backup failed:', err instanceof Error ? err.message : err);
            })
            .finally(() => {
                scheduledBackupInFlight = false;
            });
    }, intervalMs);
    scheduledBackupTimer.unref();
}

async function startServer() {
    await initSecretStore();
    try {
        await migrateLegacySecretsFromDb();
    } catch (err) {
        // Keep the shop running: the plaintext row stays (backups are scrubbed
        // regardless) and the migration is retried on the next start.
        console.error('[secrets] Legacy secrets were not migrated:', err instanceof Error ? err.message : err);
    }
    try {
        const scrubbed = scrubLegacyBackups();
        if (scrubbed > 0) console.log(`[backup] Removed credentials and sessions from ${scrubbed} older backup(s).`);
    } catch (err) {
        console.warn('[backup] Could not check older backups:', err instanceof Error ? err.message : err);
    }

    const localCerts = isServingBuiltFrontend ? await ensureLocalCerts() : null;
    serverUsesHttps = !!localCerts;
    bindHost = resolveBindHost(serverUsesHttps);
    listeningPort = await resolveApiPort(bindHost);
    if (!isServingBuiltFrontend) {
        writeDevRuntime({ apiPort: listeningPort, frontendPort: getDevFrontendPort() });
    }

    const mobileProtocol = resolveHttpsAvailable({ isServingBuiltFrontend, serverUsesHttps }) ? 'https' : 'http';
    const mobilePort = isServingBuiltFrontend ? listeningPort : getDevFrontendPort(listeningPort);
    const displayHost = isLoopbackHost(bindHost) ? bindHost : 'localhost';

    if (serverUsesHttps && localCerts) {
        activeServer = await listenServer(
            () => https.createServer({ key: localCerts.key, cert: localCerts.cert }, app),
            listeningPort,
            bindHost,
        );
        console.log(`SalEdge API server running on https://${displayHost}:${listeningPort}`);
    } else {
        activeServer = await listenServer(() => http.createServer(app), listeningPort, bindHost);
        console.log(`SalEdge API server running on http://${displayHost}:${listeningPort}`);
    }

    startScheduledBackupTimer();
    if (isDevMode || !isLoopbackHost(bindHost)) {
        logNetworkAccess(mobilePort, mobileProtocol);
    }
    void ensureSemanticLayerRunning().catch(err => {
        console.warn('[semantic] startup error:', err instanceof Error ? err.message : err);
    });
}

void startServer().catch(err => {
    console.error('Failed to start API server:', err instanceof Error ? err.message : err);
    process.exit(1);
});

function closeHttpServer(server: Server | null, drainTimeoutMs = 5000): Promise<void> {
    if (!server || !server.listening) return Promise.resolve();
    return new Promise(resolve => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            server.closeIdleConnections?.();
            finish();
        }, drainTimeoutMs);
        timer.unref();

        server.close(() => finish());
        server.closeIdleConnections?.();
    });
}

async function gracefulShutdown(signal: string): Promise<void> {
    if (shuttingDown) {
        console.log(`${signal} received — shutdown already in progress`);
        return;
    }
    shuttingDown = true;
    console.log(`${signal} received — shutting down`);

    clearInterval(sessionPruneTimer);
    if (scheduledBackupTimer) {
        clearInterval(scheduledBackupTimer);
        scheduledBackupTimer = null;
    }

    const forceExit = setTimeout(() => {
        console.error('[shutdown] Timed out waiting for clean shutdown; forcing exit');
        process.exit(1);
    }, 10_000);
    forceExit.unref();

    try {
        shutdownSemanticLayer();
        // Open event streams would otherwise hold the server until the drain timeout.
        closeSaleQueueStreams();
        closeAllEventStreams();
        await closeHttpServer(activeServer, 5000);
        activeServer = null;

        // Production builds (or explicit opt-in) persist one verified shutdown backup before closing SQLite.
        if (!isDevMode || process.env.BSMS_SHUTDOWN_BACKUP === 'true') {
            try {
                await backupDatabase('shutdown');
            } catch (err) {
                console.warn('[shutdown] final backup skipped:', err instanceof Error ? err.message : err);
            }
        }
    } finally {
        try { closeDb(); } catch { /* already closed */ }
        clearTimeout(forceExit);
        process.exit(0);
    }
}

process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
if (process.env.BSMS_DESKTOP_MANAGED === 'true') {
    process.stdin.resume();
    process.stdin.on('end', () => { void gracefulShutdown('STDIN_EOF'); });
}
