import './loadEnv.js';
import path from 'path';
import fs from 'fs';
import http from 'http';
import https from 'https';
import type { Server } from 'node:http';
import { initDb, seedUsersIfEmpty, closeDb, backupDatabase, pruneExpiredSessions } from './db.js';
import { createApp } from './app.js';
import { initSecretStore, migrateLegacySecretsFromDb } from './services/secretStore.js';
import { ensureSemanticLayerRunning, shutdownSemanticLayer } from './services/ai/semanticLayerProcess.js';
import { logNetworkAccess } from './networkInfo.js';
import { ensureLocalCerts } from './localCerts.js';
import { findAvailablePort, parsePreferredPort, PREFERRED_API_PORT } from './portUtils.js';
import { getDevFrontendPort, writeDevRuntime } from './devRuntime.js';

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
let listeningPort = PREFERRED_API_PORT;

const app = createApp({
    distPath,
    isDevMode,
    getListeningPort: () => listeningPort,
    getServerUsesHttps: () => serverUsesHttps,
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function resolveApiPort(): Promise<number> {
    const preferred = parsePreferredPort(process.env.PORT, PREFERRED_API_PORT);
    return findAvailablePort('0.0.0.0', preferred);
}

function listenServer(createServer: () => Server, port: number): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(port, () => resolve(server));
    });
}

let activeServer: Server | null = null;

async function startServer() {
    await initSecretStore();
    try {
        await migrateLegacySecretsFromDb();
    } catch (err) {
        // Keep the shop running: the plaintext row stays (backups are scrubbed
        // regardless) and the migration is retried on the next start.
        console.error('[secrets] Legacy secrets were not migrated:', err instanceof Error ? err.message : err);
    }

    listeningPort = await resolveApiPort();
    if (!isServingBuiltFrontend) {
        writeDevRuntime({ apiPort: listeningPort, frontendPort: getDevFrontendPort() });
    }

    const localCerts = isServingBuiltFrontend ? await ensureLocalCerts() : null;
    serverUsesHttps = !!localCerts;
    const mobileProtocol = serverUsesHttps ? 'https' : 'http';
    const mobilePort = isServingBuiltFrontend ? listeningPort : getDevFrontendPort(listeningPort);

    if (serverUsesHttps && localCerts) {
        activeServer = await listenServer(
            () => https.createServer({ key: localCerts.key, cert: localCerts.cert }, app),
            listeningPort,
        );
        console.log(`SalEdge API server running on https://localhost:${listeningPort}`);
    } else {
        activeServer = await listenServer(() => http.createServer(app), listeningPort);
        console.log(`SalEdge API server running on http://localhost:${listeningPort}`);
    }

    logNetworkAccess(mobilePort, mobileProtocol);
    void ensureSemanticLayerRunning().catch(err => {
        console.warn('[semantic] startup error:', err instanceof Error ? err.message : err);
    });
}

void startServer().catch(err => {
    console.error('Failed to start API server:', err instanceof Error ? err.message : err);
    process.exit(1);
});

let shuttingDown = false;

function gracefulShutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received — shutting down`);
    let exiting = false;
    const exit = () => { if (!exiting) { exiting = true; process.exit(0); } };

    clearInterval(sessionPruneTimer);
    shutdownSemanticLayer();

    // Production builds persist one last online backup before closing.
    const finish = () => {
        try { closeDb(); } catch { /* already closed */ }
        exit();
    };

    if (!isDevMode) {
        const forceExit = setTimeout(exit, 8000);
        forceExit.unref();
        backupDatabase('shutdown')
            .then(finish)
            .catch(err => {
                console.warn('[shutdown] final backup skipped:', err instanceof Error ? err.message : err);
                finish();
            });
        return;
    }

    try { closeDb(); } catch { /* already closed */ }
    exit();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
if (process.env.BSMS_DESKTOP_MANAGED === 'true') {
    process.stdin.resume();
    process.stdin.on('end', () => gracefulShutdown('STDIN_EOF'));
}
