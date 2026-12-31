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
import { createAiRoutes, type AiRouteDeps } from './routes/ai.js';
import { getLanAddresses } from './networkInfo.js';
import { PREFERRED_API_PORT } from './portUtils.js';
import { getDevFrontendPort } from './devRuntime.js';

export interface CreateAppOptions {
    db?: DbStore;
    jwtSecret?: string;
    allowRegistration?: boolean;
    allowedOrigins?: string[];
    distPath?: string;
    isDevMode?: boolean;
    serveFrontend?: boolean;
    getListeningPort?: () => number;
    getServerUsesHttps?: () => boolean;
    authRateLimit?: RateLimitOptions;
    registerRateLimit?: RateLimitOptions;
    fetchImpl?: typeof fetch;
    aiDeps?: Omit<AiRouteDeps, 'getSecret'>;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
    const db = options.db ?? getDefaultDb();
    const app = express();

    const distPath = options.distPath ?? path.resolve(process.cwd(), 'dist');
    const isDevMode = options.isDevMode ?? (process.env.BSMS_DEV === 'true');
    const serveFrontend = options.serveFrontend ?? fs.existsSync(distPath);
    const isServingBuiltFrontend = !isDevMode && serveFrontend;
    const getListeningPort = options.getListeningPort ?? (() => PREFERRED_API_PORT);
    const getServerUsesHttps = options.getServerUsesHttps ?? (() => false);

    const auth = createAuth({
        db,
        jwtSecret: options.jwtSecret,
        allowRegistration: options.allowRegistration,
    });
    const usersRoutes = createUsersRoutes(db);
    const dataRoutes = createDataRoutes(db);
    const auditRoutes = createAuditRoutes(db);
    const secretsRoutes = createSecretsRoutes(db);
    const einvoiceRoutes = createEInvoiceRoutes({
        getSecret: secretsRoutes.getSecret,
        fetchImpl: options.fetchImpl,
    });
    const aiRoutes = createAiRoutes({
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
                "script-src 'self' 'unsafe-inline'",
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

    // ---------------------------------------------------------------------------
    // Routes
    // ---------------------------------------------------------------------------

    app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok', storage: 'sqlite', port: getListeningPort() });
    });

    app.get('/api/network-info', auth.authMiddleware, (_req, res) => {
        const listeningPort = getListeningPort();
        const frontendPort = isServingBuiltFrontend ? listeningPort : getDevFrontendPort(listeningPort);
        const httpsAvailable = getServerUsesHttps() || !isServingBuiltFrontend;
        res.json({
            lanHosts: getLanAddresses(),
            apiPort: listeningPort,
            frontendPort,
            protocol: httpsAvailable ? 'https' : 'http',
            httpsAvailable,
        });
    });

    app.post('/api/auth/login', authRateLimiter, auth.loginHandler);
    app.post('/api/auth/register', registerRateLimiter, auth.registerHandler);
    app.post('/api/auth/change-password', auth.authMiddleware, auth.changePasswordHandler);
    app.get('/api/auth/me', auth.authMiddleware, auth.meHandler);

    app.get('/api/users', auth.authMiddleware, auth.adminMiddleware, usersRoutes.listUsersHandler);
    app.post('/api/users', auth.authMiddleware, auth.adminMiddleware, usersRoutes.createUserHandler);
    app.patch('/api/users/:id', auth.authMiddleware, auth.adminMiddleware, usersRoutes.updateUserHandler);

    app.get('/api/data', auth.authMiddleware, dataRoutes.getAllDataHandler);
    app.get('/api/data/:key', auth.authMiddleware, dataRoutes.getDataHandler);
    app.put('/api/data/:key', auth.authMiddleware, dataRoutes.putDataHandler);
    app.post('/api/data/import', auth.authMiddleware, auth.adminMiddleware, dataRoutes.bulkImportHandler);
    app.post('/api/data/reset', auth.authMiddleware, auth.adminMiddleware, dataRoutes.resetDataHandler);

    app.get('/api/audit', auth.authMiddleware, auth.adminMiddleware, auditRoutes.listAuditHandler);
    app.post('/api/audit', auth.authMiddleware, auditRoutes.createAuditHandler);

    app.get('/api/secrets', auth.authMiddleware, auth.adminMiddleware, secretsRoutes.listSecretsHandler);
    app.put('/api/secrets/:name', auth.authMiddleware, auth.adminMiddleware, secretsRoutes.putSecretHandler);

    app.post('/api/einvoice/generate', auth.authMiddleware, einvoiceRoutes.generateEInvoiceHandler);
    app.post('/api/einvoice/ewaybill', auth.authMiddleware, einvoiceRoutes.generateEWayBillHandler);

    app.post('/api/backup', auth.authMiddleware, auth.adminMiddleware, dataRoutes.createBackupHandler);
    app.get('/api/backup', auth.authMiddleware, auth.adminMiddleware, dataRoutes.listBackupsHandler);

    app.post('/api/ai/extract-purchase-invoice', auth.authMiddleware, auth.adminMiddleware, aiRoutes.extractPurchaseInvoiceHandler);
    app.post('/api/ai/insights', auth.authMiddleware, auth.adminMiddleware, aiRoutes.insightsHandler);
    app.post('/api/ai/test-connection', auth.authMiddleware, auth.adminMiddleware, aiRoutes.testConnectionHandler);
    app.post('/api/ai/ollama-models', auth.authMiddleware, auth.adminMiddleware, aiRoutes.ollamaModelsHandler);
    app.post('/api/ai/semantic-status', auth.authMiddleware, auth.adminMiddleware, aiRoutes.semanticStatusHandler);
    app.post('/api/ai/chat', auth.authMiddleware, auth.adminMiddleware, aiRoutes.chatHandler);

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
