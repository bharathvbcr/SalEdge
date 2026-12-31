import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { getDefaultDb, type DbStore, type DbUser, type SessionScope } from './db.js';
import { hashPassword, verifyPasswordValue, isLegacyBcryptHash } from './passwords.js';

export const SESSION_COOKIE_NAME = 'saledge_session';
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const ABSOLUTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const PASSWORD_CHANGE_LIFETIME_MS = 15 * 60 * 1000;
export const ACTIVITY_TOUCH_INTERVAL_MS = 60 * 1000;

export interface AuthPayload {
    userId: number;
    username: string;
    role: 'admin' | 'staff';
    displayName: string;
    sessionId: number;
    sessionScope: SessionScope;
}

export interface AuthOptions {
    db?: DbStore;
    allowRegistration?: boolean;
    /** Whether session cookies must carry the Secure attribute (server terminates TLS). */
    isCookieSecure?: () => boolean;
}

declare global {
    namespace Express {
        interface Request {
            user?: AuthPayload;
        }
    }
}

export function generateSessionToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const key = part.slice(0, eqIdx).trim();
        if (key === name) {
            const rawVal = part.slice(eqIdx + 1).trim();
            if (!rawVal) return null;
            try {
                return decodeURIComponent(rawVal);
            } catch {
                return rawVal;
            }
        }
    }
    return null;
}

function extractSessionToken(req: Request): { token: string | null; fromCookie: boolean } {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
        const bearer = authHeader.slice(7).trim();
        if (bearer) return { token: bearer, fromCookie: false };
    }
    const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    if (cookieToken) {
        return { token: cookieToken, fromCookie: true };
    }
    return { token: null, fromCookie: false };
}

function getUserAgent(req: Request): string | null {
    const ua = req.headers['user-agent'];
    if (typeof ua !== 'string') return null;
    const trimmed = ua.trim();
    return trimmed ? trimmed.slice(0, 512) : null;
}

function isPasswordChangeAllowedRoute(req: Request): boolean {
    const routePath = `${req.baseUrl}${req.path}`.replace(/\/+$/, '');
    if (req.method === 'GET' && routePath === '/api/auth/me') return true;
    if (req.method === 'POST' && routePath === '/api/auth/change-password') return true;
    if (req.method === 'POST' && routePath === '/api/auth/logout') return true;
    return false;
}

function serializeUser(user: DbUser) {
    return {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
        mustChangePassword: user.must_change_password === 1,
    };
}

export function createAuth(options: AuthOptions = {}) {
    const db = options.db ?? getDefaultDb();
    const allowRegistration = options.allowRegistration ?? (process.env.ALLOW_REGISTRATION === 'true');
    const isCookieSecure = options.isCookieSecure ?? (() => false);

    function shouldSetSecureCookie(req: Request): boolean {
        return isCookieSecure() || req.secure;
    }

    function setSessionCookie(req: Request, res: Response, token: string, maxAgeMs: number): void {
        const maxAgeSec = Math.max(0, Math.floor(maxAgeMs / 1000));
        const parts = [
            `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
            'HttpOnly',
            'SameSite=Lax',
            'Path=/',
            `Max-Age=${maxAgeSec}`,
        ];
        if (shouldSetSecureCookie(req)) {
            parts.push('Secure');
        }
        res.setHeader('Set-Cookie', parts.join('; '));
    }

    function clearSessionCookie(req: Request, res: Response): void {
        const parts = [
            `${SESSION_COOKIE_NAME}=`,
            'HttpOnly',
            'SameSite=Lax',
            'Path=/',
            'Max-Age=0',
        ];
        if (shouldSetSecureCookie(req)) {
            parts.push('Secure');
        }
        res.setHeader('Set-Cookie', parts.join('; '));
    }

    function issueSession(
        req: Request,
        res: Response,
        user: DbUser,
        scope: SessionScope,
        lifetimeMs: number,
    ): string {
        const token = generateSessionToken();
        const tokenHash = hashSessionToken(token);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + lifetimeMs).toISOString();

        db.createSession({
            tokenHash,
            userId: user.id,
            scope,
            createdAt: nowIso,
            lastActiveAt: nowIso,
            expiresAt,
            userAgent: getUserAgent(req),
        });

        setSessionCookie(req, res, token, lifetimeMs);
        return token;
    }

    /**
     * Verify a password; when the stored hash is legacy bcrypt it is transparently
     * upgraded to scrypt so every active account converges on the stronger format.
     */
    function verifyAndUpgrade(user: DbUser, password: string): boolean {
        if (!verifyPasswordValue(password, user.password_hash)) return false;
        if (isLegacyBcryptHash(user.password_hash)) {
            try {
                db.updateUserPassword(user.id, hashPassword(password));
            } catch (err) {
                console.error('[auth] Failed to upgrade password hash:', err instanceof Error ? err.message : err);
            }
        }
        return true;
    }

    function authMiddleware(req: Request, res: Response, next: NextFunction): void {
        const { token, fromCookie } = extractSessionToken(req);
        if (!token) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const session = db.getSessionByTokenHash(hashSessionToken(token));
        if (!session || session.revoked_at !== null) {
            if (fromCookie) clearSessionCookie(req, res);
            res.status(401).json({ error: 'Invalid or expired session' });
            return;
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresAtMs = Date.parse(session.expires_at);
        const lastActiveAtMs = Date.parse(session.last_active_at);

        if (
            Number.isNaN(expiresAtMs)
            || Number.isNaN(lastActiveAtMs)
            || nowMs >= expiresAtMs
            || nowMs - lastActiveAtMs > IDLE_TIMEOUT_MS
        ) {
            db.revokeSessionById(session.id, nowIso);
            if (fromCookie) clearSessionCookie(req, res);
            res.status(401).json({ error: 'Session expired' });
            return;
        }

        const user = db.getUserById(session.user_id);
        if (!user || user.is_active !== 1) {
            db.revokeSessionById(session.id, nowIso);
            if (fromCookie) clearSessionCookie(req, res);
            res.status(401).json({ error: 'User not found or deactivated' });
            return;
        }

        const requiresPasswordChange = session.scope === 'password_change_only' || user.must_change_password === 1;
        if (requiresPasswordChange && !isPasswordChangeAllowedRoute(req)) {
            res.status(403).json({
                error: 'Password change required before accessing this resource',
                code: 'PASSWORD_CHANGE_REQUIRED',
            });
            return;
        }

        if (nowMs - lastActiveAtMs >= ACTIVITY_TOUCH_INTERVAL_MS) {
            db.touchSessionActivity(session.id, nowIso);
        }

        req.user = {
            userId: user.id,
            username: user.username,
            role: user.role,
            displayName: user.display_name,
            sessionId: session.id,
            sessionScope: session.scope,
        };
        next();
    }

    function loginHandler(req: Request, res: Response): void {
        const { username, password } = req.body as { username?: string; password?: string };
        if (!username?.trim() || !password) {
            res.status(400).json({ error: 'Username and password are required' });
            return;
        }

        const normalizedUsername = username.trim().toLowerCase();
        const user = db.getUserByUsername(normalizedUsername);
        if (!user || user.is_active !== 1 || !verifyAndUpgrade(user, password)) {
            const reason = !user
                ? 'unknown user'
                : user.is_active !== 1
                    ? 'account deactivated'
                    : 'invalid password';
            db.appendAuditLog({
                userId: user?.id,
                // Attacker-controlled: bound it before it reaches the permanent log.
                username: normalizedUsername.slice(0, 256),
                role: user?.role ?? 'unknown',
                source: 'server',
                action: 'AUTH_LOGIN_FAILED',
                entityType: 'User',
                entityId: user ? String(user.id) : normalizedUsername.slice(0, 256),
                details: `Login failed: ${reason}`,
            });
            res.status(401).json({ error: 'Invalid username or password' });
            return;
        }

        db.appendAuditLog({
            userId: user.id,
            username: user.username,
            role: user.role,
            source: 'server',
            action: 'AUTH_LOGIN',
            entityType: 'User',
            entityId: String(user.id),
            details: 'User logged in',
        });

        const mustChange = user.must_change_password === 1;
        const scope: SessionScope = mustChange ? 'password_change_only' : 'full';
        const lifetimeMs = mustChange ? PASSWORD_CHANGE_LIFETIME_MS : ABSOLUTE_LIFETIME_MS;
        const token = issueSession(req, res, user, scope, lifetimeMs);

        res.json({
            token,
            mustChangePassword: mustChange,
            user: serializeUser(user),
        });
    }

    function meHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Not authenticated' });
            return;
        }
        const current = db.getUserById(req.user.userId)!;
        res.json({
            user: serializeUser(current),
            allowRegistration: allowRegistration || db.countUsers() === 0,
        });
    }

    function registerHandler(req: Request, res: Response): void {
        const userCount = db.countUsers();
        if (!allowRegistration && userCount > 0) {
            res.status(403).json({ error: 'Registration is disabled. Ask an admin to create your account.' });
            return;
        }

        const { username, password, displayName, role } = req.body as {
            username?: string;
            password?: string;
            displayName?: string;
            role?: 'admin' | 'staff';
        };

        if (!username?.trim() || !password || password.length < 6) {
            res.status(400).json({ error: 'Username and password (min 6 chars) are required' });
            return;
        }

        if (db.getUserByUsername(username.trim().toLowerCase())) {
            res.status(409).json({ error: 'Username already exists' });
            return;
        }

        const isFirstUser = userCount === 0;
        const user = db.createUser(
            username.trim().toLowerCase(),
            password,
            displayName?.trim() || username.trim(),
            isFirstUser ? 'admin' : (role === 'admin' && req.user?.role === 'admin' ? 'admin' : 'staff')
        );

        db.appendAuditLog({
            userId: req.user?.userId ?? user.id,
            username: req.user?.username ?? user.username,
            role: req.user?.role ?? user.role,
            source: 'server',
            action: 'AUTH_REGISTER',
            entityType: 'User',
            entityId: String(user.id),
            details: `Registered user ${user.username} (role: ${user.role})`,
        });

        const token = issueSession(req, res, user, 'full', ABSOLUTE_LIFETIME_MS);
        res.status(201).json({
            token,
            mustChangePassword: false,
            user: serializeUser(user),
        });
    }

    /** Self-service password change: requires the current password, rotates session to full scope, revokes all other sessions. */
    function changePasswordHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Not authenticated' });
            return;
        }

        const { currentPassword, newPassword } = req.body as {
            currentPassword?: string;
            newPassword?: string;
        };

        if (!currentPassword || !newPassword || newPassword.length < 8) {
            res.status(400).json({ error: 'Current password and a new password (min 8 chars) are required' });
            return;
        }
        if (newPassword === currentPassword) {
            res.status(400).json({ error: 'New password must differ from the current password' });
            return;
        }

        const user = db.getUserById(req.user.userId);
        if (!user || !verifyAndUpgrade(user, currentPassword)) {
            db.appendAuditLog({
                userId: req.user.userId,
                username: req.user.username,
                role: req.user.role,
                source: 'server',
                action: 'AUTH_PASSWORD_CHANGE_FAILED',
                entityType: 'User',
                entityId: String(req.user.userId),
                details: 'Password change failed: incorrect current password',
            });
            res.status(401).json({ error: 'Current password is incorrect' });
            return;
        }

        const newToken = generateSessionToken();
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + ABSOLUTE_LIFETIME_MS).toISOString();

        db.rotateUserSessionOnPasswordChange({
            userId: user.id,
            passwordHash: hashPassword(newPassword),
            newTokenHash: hashSessionToken(newToken),
            nowIso,
            expiresAt,
            userAgent: getUserAgent(req),
        });

        setSessionCookie(req, res, newToken, ABSOLUTE_LIFETIME_MS);

        db.appendAuditLog({
            userId: user.id,
            username: user.username,
            role: user.role,
            source: 'server',
            action: 'AUTH_PASSWORD_CHANGED',
            entityType: 'User',
            entityId: String(user.id),
            details: 'User changed own password',
        });

        const fresh = db.getUserById(req.user.userId)!;
        res.json({ ok: true, token: newToken, user: serializeUser(fresh) });
    }

    function logoutHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Not authenticated' });
            return;
        }
        db.revokeSessionById(req.user.sessionId);
        clearSessionCookie(req, res);
        res.json({ ok: true });
    }

    function logoutAllHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Not authenticated' });
            return;
        }
        const revokedCount = db.revokeAllUserSessions(req.user.userId);
        clearSessionCookie(req, res);
        res.json({ ok: true, revokedCount });
    }

    function adminMiddleware(req: Request, res: Response, next: NextFunction): void {
        if (!req.user || req.user.role !== 'admin') {
            if (req.user) {
                try {
                    db.appendAuditLog({
                        userId: req.user.userId,
                        username: req.user.username,
                        role: req.user.role,
                        action: 'ADMIN_ROUTE_FORBIDDEN',
                        entityType: 'Route',
                        entityId: `${req.method} ${req.originalUrl}`,
                        details: `Blocked non-admin access to ${req.method} ${req.originalUrl}`,
                    });
                } catch { /* non-blocking */ }
            }
            res.status(403).json({ error: 'Admin access required' });
            return;
        }
        next();
    }

    return {
        authMiddleware,
        adminMiddleware,
        loginHandler,
        meHandler,
        registerHandler,
        changePasswordHandler,
        logoutHandler,
        logoutAllHandler,
    };
}
