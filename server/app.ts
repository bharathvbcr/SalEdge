import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { getDefaultDb, type DbStore } from './db.js';
import { createAuth } from './auth.js';
import { rateLimit, type RateLimitOptions } from './rateLimit.js';
import { createDataRoutes } from './routes/data.js';
import { createAuditRoutes } from './routes/audit.js';
import { createSecretsRoutes } from './routes/secrets.js';
import { createEInvoiceRoutes } from './routes/einvoice.js';
import { createUsersRoutes } from './routes/users.js';
import { createWorkspaceRoutes } from './routes/workspace.js';
import { createAiRoutes, type AiRouteDeps } from './routes/ai.js';
import { createExportRoutes } from './routes/exports.js';
import { createReceiptRoutes } from './routes/receipts.js';
import { createDataEventsHandler } from './routes/events.js';
import { createCloseRoutes } from './routes/closes.js';
import { createCheckoutHandler } from './routes/checkout.js';
import { createCommandRoutes } from './routes/commands.js';
import { createWorkflowHandler } from './routes/workflows.js';
import { createOpsRouter } from './routes/ops.js';
import { createSaleQueueRoutes } from './routes/saleQueue.js';
import { getLanAddresses } from './networkInfo.js';
import { isLoopbackHost } from './security/urlValidation.js';
import type { SecretStore } from './services/secretStore.js';
import type { DnsLookupFn } from './security/urlValidation.js';
import type { GspTransportFn } from './services/gsp/index.js';
import { PREFERRED_API_PORT } from './portUtils.js';
import { getDevFrontendPort, resolveHttpsAvailable } from './devRuntime.js';

export interface CreateAppOptions {
    db?: DbStore;
    allowRegistration?: boolean;
    allowedOrigins?: string[];
    distPath?: string;
    isDevMode?: boolean;
    serveFrontend?: boolean;
    getListeningPort?: () => number;
    getServerUsesHttps?: () => boolean;
    /** Interface the server listens on; loopback means phones cannot pair. */
    getBindHost?: () => string;
    /** Per-launch token the desktop shell uses to recognise the server it started. */
    instanceToken?: string;
    authRateLimit?: RateLimitOptions;
    registerRateLimit?: RateLimitOptions;
    /** Replaces the DNS-pinned GSP transport (tests). */
    gspTransport?: GspTransportFn;
    /** Defaults to the process-wide SecretStore. */
    secretStore?: SecretStore;
    /** Override DNS resolution for GSP URL checks (tests). */
    resolveDns?: DnsLookupFn;
    aiDeps?: Omit<AiRouteDeps, 'getSecret'>;
}

/** Parse TRUST_PROXY: true/false, a hop count, or an Express proxy expression. */
export function parseTrustProxy(raw: string | undefined): boolean | number | string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    return trimmed;
}

/** Key authenticated route limiters by userId with client IP fallback. */
const userOrIpKey = (req: express.Request): string =>
    req.user?.userId !== undefined ? `user:${req.user.userId}` : `ip:${req.ip ?? 'unknown'}`;

export function createApp(options: CreateAppOptions = {}): express.Express {
    const db = options.db ?? getDefaultDb();
    const app = express();

    // Disabled by default so direct LAN clients cannot spoof X-Forwarded-For.
    const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
    if (trustProxy !== undefined) {
        app.set('trust proxy', trustProxy);
    }

    const distPath = options.distPath ?? path.resolve(process.cwd(), 'dist');
    const isDevMode = options.isDevMode ?? (process.env.BSMS_DEV === 'true');
    const serveFrontend = options.serveFrontend ?? fs.existsSync(distPath);
    const isServingBuiltFrontend = !isDevMode && serveFrontend;
    const getListeningPort = options.getListeningPort ?? (() => PREFERRED_API_PORT);
    const getServerUsesHttps = options.getServerUsesHttps ?? (() => false);
    const getBindHost = options.getBindHost ?? (() => '127.0.0.1');
    const instanceToken = options.instanceToken ?? (process.env.BSMS_INSTANCE_TOKEN?.trim() || undefined);

    const auth = createAuth({
        db,
        allowRegistration: options.allowRegistration,
        isCookieSecure: getServerUsesHttps,
    });
    const usersRoutes = createUsersRoutes(db);
    const dataRoutes = createDataRoutes(db);
    const auditRoutes = createAuditRoutes(db);
    const workspaceRoutes = createWorkspaceRoutes(db);
    const secretsRoutes = createSecretsRoutes(db, { store: options.secretStore, resolveDns: options.resolveDns });
    const einvoiceRoutes = createEInvoiceRoutes({
        db,
        getSecret: secretsRoutes.getSecret,
        transport: options.gspTransport,
        resolveDns: options.resolveDns,
    });
    const exportRoutes = createExportRoutes(db);
    const receiptRoutes = createReceiptRoutes(db);
    const closeRoutes = createCloseRoutes(db);
    const commandRoutes = createCommandRoutes(db);
    const saleQueueRoutes = createSaleQueueRoutes(db);
    const aiRoutes = createAiRoutes({
        db,
        getSecret: secretsRoutes.getSecret,
        ...options.aiDeps,
    });

    // ---------------------------------------------------------------------------
    // Security hardening
    // ---------------------------------------------------------------------------

    /**
     * Pin CORS to explicit origins instead of reflecting any origin with
     * credentials. Localhost (any port) is always allowed for development;
     * extra LAN/browser origins can be added via ALLOWED_ORIGINS="https://a,https://b".
     */
    const extraOrigins = options.allowedOrigins ?? (process.env.ALLOWED_ORIGINS ?? '')
        .split(',')
        .map(o => o.trim())
        .filter(Boolean);

    /**
     * CORS policy:
     *  - no Origin (curl / same-origin GET navigations) → allowed;
     *  - localhost origins → allowed (development front-ends);
     *  - SAME-ORIGIN requests → allowed. Browsers DO attach an Origin header to
     *    same-origin POSTs, and the mobile companion loads its UI from THIS very
     *    server over a LAN IP — without this rule every phone POST was 403'd and
     *    QR pairing was broken by default.
     *  - anything else requires an explicit ALLOWED_ORIGINS entry.
     */
    app.use(cors((req, callback) => {
        const origin = req.headers.origin;
        if (!origin) return callback(null, { origin: false, credentials: true });

        let allowed = extraOrigins.includes(origin);
        if (!allowed) {
            try {
                const parsed = new URL(origin);
                const hostHeader = req.headers.host ?? '';
                allowed = /^(localhost|127\.0\.0\.1)$/.test(parsed.hostname)
                    || parsed.host === hostHeader; // same machine, same port we served from
            } catch {
                allowed = false;
            }
        }

        if (allowed) return callback(null, { origin: true, credentials: true });
        callback(null, { origin: false, credentials: true });
    }));

    // Minimal helmet-equivalent headers (no external dependency). Mirrors the
    // Tauri production CSP so both packaging modes behave identically.
    app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader(
            'Content-Security-Policy',
            [
                "default-src 'self' http://localhost:* http://127.0.0.1:*",
                "script-src 'self'",
                "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
                "font-src 'self' data: https://fonts.gstatic.com",
                "img-src 'self' data: blob:",
                "connect-src 'self' ws: wss: http://localhost:* http://127.0.0.1:*",
                "object-src 'none'",
                "base-uri 'self'",
                "frame-ancestors 'none'",
            ].join('; ')
        );
        next();
    });

    app.use(express.json({ limit: '10mb' }));

    // Brute-force protection for credential endpoints (per-IP fixed window).
    const authRateLimiter = rateLimit(options.authRateLimit ?? { windowMs: 15 * 60 * 1000, max: 20 });
    const registerRateLimiter = rateLimit(options.registerRateLimit ?? { windowMs: 60 * 60 * 1000, max: 10 });

    // Every limiter owns its store; authenticated routes are budgeted per user.
    const perUser = (windowMs: number, max: number) => rateLimit({ windowMs, max, keyExtractor: userOrIpKey });
    const changePasswordRateLimiter = perUser(15 * 60 * 1000, 10);
    const auditReadRateLimiter = perUser(60 * 1000, 60);
    const auditWriteRateLimiter = perUser(60 * 1000, 30);
    const backupCreateRateLimiter = perUser(15 * 60 * 1000, 10);
    const restoreRateLimiter = perUser(15 * 60 * 1000, 10);
    const backupListRateLimiter = perUser(60 * 1000, 30);
    const aiExtractRateLimiter = perUser(60 * 1000, 20);
    const aiInsightsRateLimiter = perUser(60 * 1000, 20);
    const aiTestConnectionRateLimiter = perUser(60 * 1000, 20);
    const aiOllamaModelsRateLimiter = perUser(60 * 1000, 30);
    const aiSemanticStatusRateLimiter = perUser(60 * 1000, 60);
    const aiChatRateLimiter = perUser(60 * 1000, 30);

    // ---------------------------------------------------------------------------
    // Routes
    // ---------------------------------------------------------------------------

    app.get('/api/health', (_req, res) => {
        res.json({
            status: 'ok',
            storage: 'sqlite',
            port: getListeningPort(),
            ...(instanceToken ? { instanceToken } : {}),
        });
    });

    app.get('/api/network-info', auth.authMiddleware, (_req, res) => {
        const listeningPort = getListeningPort();
        const frontendPort = isServingBuiltFrontend ? listeningPort : getDevFrontendPort(listeningPort);
        const httpsAvailable = resolveHttpsAvailable({ isServingBuiltFrontend, serverUsesHttps: getServerUsesHttps() });
        // In dev mode phones connect to Vite, which listens on the LAN and proxies to this server.
        const loopbackOnly = !isDevMode && isLoopbackHost(getBindHost());
        res.json({
            lanHosts: loopbackOnly ? [] : getLanAddresses(),
            loopbackOnly,
            apiPort: listeningPort,
            frontendPort,
            protocol: httpsAvailable ? 'https' : 'http',
            httpsAvailable,
        });
    });

    app.post('/api/auth/login', authRateLimiter, auth.loginHandler);
    app.post('/api/auth/register', registerRateLimiter, auth.registerHandler);
    app.post('/api/auth/change-password', auth.authMiddleware, changePasswordRateLimiter, auth.changePasswordHandler);
    app.post('/api/auth/logout', auth.authMiddleware, auth.logoutHandler);
    app.post('/api/auth/logout-all', auth.authMiddleware, auth.logoutAllHandler);
    app.get('/api/auth/me', auth.authMiddleware, auth.meHandler);

    app.get('/api/users', auth.authMiddleware, auth.adminMiddleware, usersRoutes.listUsersHandler);
    app.post('/api/users', auth.authMiddleware, auth.adminMiddleware, usersRoutes.createUserHandler);
    app.patch('/api/users/:id', auth.authMiddleware, auth.adminMiddleware, usersRoutes.updateUserHandler);

    const { workspaceGuard, liveOnly } = workspaceRoutes;
    app.get('/api/workspace/status', auth.authMiddleware, workspaceRoutes.getWorkspaceStatusHandler);
    app.post('/api/workspace/provision', auth.authMiddleware, auth.adminMiddleware, workspaceRoutes.provisionWorkspaceHandler);
    app.post('/api/workspace/mode', auth.authMiddleware, workspaceRoutes.switchWorkspaceModeHandler);
    app.post('/api/workspace/checklist', auth.authMiddleware, auth.adminMiddleware, workspaceRoutes.updateChecklistStateHandler);

    app.get('/api/data', auth.authMiddleware, dataRoutes.getAllDataHandler);
    app.get('/api/data/snapshots', auth.authMiddleware, auth.adminMiddleware, dataRoutes.listSnapshotsHandler);
    app.post('/api/data/snapshots/:key/restore', auth.authMiddleware, auth.adminMiddleware, restoreRateLimiter, workspaceGuard, dataRoutes.restoreSnapshotHandler);
    app.get('/api/data/events', auth.authMiddleware, createDataEventsHandler(db));
    app.get('/api/data/:key', auth.authMiddleware, dataRoutes.getDataHandler);
    // Whole collections are admin-only; everyone else changes books through the scoped routes below.
    app.put('/api/data/:key', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, dataRoutes.putDataHandler);
    app.patch('/api/data/:key', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, dataRoutes.patchDataHandler);
    app.post('/api/data/import', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, dataRoutes.bulkImportHandler);
    app.post('/api/data/reset', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, dataRoutes.resetDataHandler);

    // The only way bills are recorded or edited.
    app.post('/api/checkout', auth.authMiddleware, workspaceGuard, createCheckoutHandler(db, saleQueueRoutes.broadcastQueueUpdate));

    // One SQLite transaction per workflow.
    app.post('/api/commands/stock/add', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.addStockCommandHandler);
    app.post('/api/commands/stock/update-quantity', auth.authMiddleware, workspaceGuard, commandRoutes.updateStockQuantityCommandHandler);
    app.post('/api/commands/stock/adjust', auth.authMiddleware, workspaceGuard, commandRoutes.adjustStockCommandHandler);
    app.post('/api/commands/stock/stock-take', auth.authMiddleware, workspaceGuard, commandRoutes.performStockTakeCommandHandler);
    app.post('/api/commands/transactions/delete', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.deleteTransactionCommandHandler);
    app.post('/api/commands/purchases/add', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.addPurchaseCommandHandler);
    app.post('/api/commands/purchases/import', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.importPurchasesCommandHandler);
    app.post('/api/commands/purchases/update', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.updatePurchaseCommandHandler);
    app.post('/api/commands/purchases/delete', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, commandRoutes.deletePurchaseCommandHandler);
    app.post('/api/commands/notifications/sync-due-reminders', auth.authMiddleware, workspaceGuard, commandRoutes.syncDueRemindersCommandHandler);
    app.post('/api/commands/workflows/:name', auth.authMiddleware, workspaceGuard, createWorkflowHandler(db));

    app.use('/api/ops', auth.authMiddleware, workspaceGuard, createOpsRouter(db));

    app.get('/api/sale-queue', auth.authMiddleware, saleQueueRoutes.getSaleQueueHandler);
    app.get('/api/sale-queue/events', auth.authMiddleware, saleQueueRoutes.streamSaleQueueHandler);
    app.post('/api/sale-queue', auth.authMiddleware, workspaceGuard, saleQueueRoutes.addSaleQueueItemHandler);
    app.delete('/api/sale-queue', auth.authMiddleware, workspaceGuard, saleQueueRoutes.clearSaleQueueHandler);
    app.post('/api/sale-queue/claim', auth.authMiddleware, workspaceGuard, saleQueueRoutes.claimSaleQueueHandler);
    app.post('/api/sale-queue/release', auth.authMiddleware, workspaceGuard, saleQueueRoutes.releaseSaleQueueHandler);
    app.post('/api/sale-queue/complete', auth.authMiddleware, workspaceGuard, saleQueueRoutes.completeSaleQueueHandler);
    app.delete('/api/sale-queue/:inventoryItemId', auth.authMiddleware, workspaceGuard, saleQueueRoutes.removeSaleQueueItemHandler);

    app.get('/api/closes', auth.authMiddleware, closeRoutes.listClosesHandler);
    app.post('/api/closes', auth.authMiddleware, workspaceGuard, closeRoutes.upsertCloseHandler);
    app.delete('/api/closes/:id', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, closeRoutes.reopenCloseHandler);

    app.get('/api/audit', auth.authMiddleware, auth.adminMiddleware, auditReadRateLimiter, auditRoutes.listAuditHandler);
    // Fixed paths must be registered before the :id route below.
    app.get('/api/audit/verify', auth.authMiddleware, auth.adminMiddleware, auditReadRateLimiter, auditRoutes.verifyAuditHandler);
    app.get('/api/audit/export', auth.authMiddleware, auth.adminMiddleware, auditReadRateLimiter, auditRoutes.exportAuditHandler);
    app.get('/api/audit/:id', auth.authMiddleware, auth.adminMiddleware, auditReadRateLimiter, auditRoutes.getAuditSnapshotHandler);
    app.post('/api/audit', auth.authMiddleware, auditWriteRateLimiter, auditRoutes.createAuditHandler);

    app.get('/api/secrets', auth.authMiddleware, auth.adminMiddleware, secretsRoutes.listSecretsHandler);
    app.put('/api/secrets/:name', auth.authMiddleware, auth.adminMiddleware, secretsRoutes.putSecretHandler);

    app.post('/api/einvoice/generate', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, liveOnly, einvoiceRoutes.generateEInvoiceHandler);
    app.post('/api/einvoice/ewaybill', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, liveOnly, einvoiceRoutes.generateEWayBillHandler);
    app.post('/api/einvoice/cancel', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, liveOnly, einvoiceRoutes.cancelEInvoiceHandler);
    app.post('/api/einvoice/ewaybill/cancel', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, liveOnly, einvoiceRoutes.cancelEWayBillHandler);
    app.get('/api/einvoice/status/:transactionId', auth.authMiddleware, einvoiceRoutes.getEInvoiceStatusHandler);

    app.post('/api/backup', auth.authMiddleware, auth.adminMiddleware, backupCreateRateLimiter, dataRoutes.createBackupHandler);
    app.get('/api/backup', auth.authMiddleware, auth.adminMiddleware, backupListRateLimiter, dataRoutes.listBackupsHandler);
    app.get('/api/backup/:name', auth.authMiddleware, auth.adminMiddleware, backupListRateLimiter, dataRoutes.downloadBackupHandler);
    app.post('/api/backup/:name/stage-restore', auth.authMiddleware, auth.adminMiddleware, restoreRateLimiter, dataRoutes.stageRestoreHandler);

    app.post('/api/ai/extract-purchase-invoice', auth.authMiddleware, auth.adminMiddleware, aiExtractRateLimiter, aiRoutes.extractPurchaseInvoiceHandler);
    app.post('/api/ai/insights', auth.authMiddleware, auth.adminMiddleware, aiInsightsRateLimiter, aiRoutes.insightsHandler);
    app.post('/api/ai/test-connection', auth.authMiddleware, auth.adminMiddleware, aiTestConnectionRateLimiter, aiRoutes.testConnectionHandler);
    app.post('/api/ai/ollama-models', auth.authMiddleware, auth.adminMiddleware, aiOllamaModelsRateLimiter, aiRoutes.ollamaModelsHandler);
    app.post('/api/ai/semantic-status', auth.authMiddleware, auth.adminMiddleware, aiSemanticStatusRateLimiter, aiRoutes.semanticStatusHandler);
    app.post('/api/ai/chat', auth.authMiddleware, auth.adminMiddleware, aiChatRateLimiter, aiRoutes.chatHandler);

    // Exports expose whole ledgers, so every export route is admin-only.
    app.get('/api/exports/party-statement', auth.authMiddleware, auth.adminMiddleware, exportRoutes.partyStatementHandler);
    app.get('/api/exports/stock-valuation', auth.authMiddleware, auth.adminMiddleware, exportRoutes.stockValuationHandler);
    app.get('/api/exports/aging', auth.authMiddleware, auth.adminMiddleware, exportRoutes.agingExportHandler);
    app.get('/api/exports/ca-pack', auth.authMiddleware, auth.adminMiddleware, exportRoutes.caPackExportHandler);

    // Server-side expense receipt file storage (admin-only).
    app.post('/api/expenses/receipts', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, receiptRoutes.uploadReceiptHandler);
    app.get('/api/expenses/receipts/:id', auth.authMiddleware, auth.adminMiddleware, receiptRoutes.downloadReceiptHandler);
    app.delete('/api/expenses/receipts/:id', auth.authMiddleware, auth.adminMiddleware, workspaceGuard, receiptRoutes.deleteReceiptHandler);

    if (serveFrontend && fs.existsSync(distPath)) {
        app.use(express.static(distPath));
        app.get(/^(?!\/api).*/, (_req, res) => {
            res.sendFile(path.join(distPath, 'index.html'));
        });
    }

    // ---------------------------------------------------------------------------
    // Error handling
    // ---------------------------------------------------------------------------

    // Malformed JSON bodies → clean 400 instead of Express's default HTML page.
    app.use((err: Error & { type?: string; status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (err.type === 'entity.parse.failed') {
            res.status(400).json({ error: 'Malformed request body' });
            return;
        }
        next(err);
    });

    // Central error handler: log details server-side, never leak internals.
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        console.error('[server] Unhandled error:', err.stack || err.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    return app;
}
