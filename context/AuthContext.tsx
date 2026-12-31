import React, { createContext, useContext, useState, ReactNode, useEffect, useCallback } from 'react';
import { UserRole } from '../types.ts';
import { api, ApiError, ApiUser, clearToken, getToken, setToken, UNAUTHORIZED_EVENT } from '../utils/api.ts';
import { TEST_LOGIN_ENABLED, getAutoLoginAccount } from '../utils/testLogin.ts';
import { clearAiChatDraft } from '../utils/offlineDraftStore.ts';
import { clearUserOutbox, setOutboxActiveUser } from '../utils/offlineOutbox.ts';

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

interface AuthContextType {
    user: ApiUser | null;
    userRole: UserRole | null;
    login: (username: string, password: string) => Promise<boolean>;
    register: (username: string, password: string, displayName?: string) => Promise<boolean>;
    changePassword: (currentPassword: string, newPassword: string) => Promise<string | null>;
    logout: () => void;
    isAuthenticated: boolean;
    isLoading: boolean;
    allowRegistration: boolean;
    updateActivity: () => void;
    lastActivity: number;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<ApiUser | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [allowRegistration, setAllowRegistration] = useState(false);
    const [lastActivity, setLastActivity] = useState<number>(Date.now());

    useEffect(() => {
        setOutboxActiveUser(user?.id ?? null);
    }, [user?.id]);

    const endSession = useCallback((discardOutbox: boolean) => {
        const currentUserId = user?.id ?? null;
        // Notify the server first while the Bearer token / cookie is still present
        // so only this device's session is revoked immediately.
        void api.logout().catch(() => { /* best effort if already expired or offline */ });
        clearToken();
        api.invalidateHydration();
        setOutboxActiveUser(null);
        clearAiChatDraft();
        if (discardOutbox && currentUserId !== null) {
            void clearUserOutbox(currentUserId).catch(() => { /* storage unavailable */ });
        }
        // Queues/intents live in sessionStorage keyed only by tab — on a shared
        // phone they would leak the previous user's scans into the next session.
        try {
            const stale: string[] = [];
            for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i);
                if (k && k.startsWith('bsms_')) stale.push(k);
            }
            stale.forEach(k => sessionStorage.removeItem(k));
        } catch { /* storage unavailable */ }
        setUser(null);
    }, [user?.id]);

    const logout = useCallback(() => endSession(true), [endSession]);

    const updateActivity = useCallback(() => {
        setLastActivity(Date.now());
    }, []);

    useEffect(() => {
        const tryAutoLogin = () => {
            // Dev/testing-only: skip the login screen when a bypass is requested
            // (?autologin=admin|staff or VITE_AUTO_LOGIN). The TEST_LOGIN_ENABLED
            // guard is a compile-time literal, so this whole block — and the
            // imported testLogin module — is tree-shaken out of production builds.
            if (TEST_LOGIN_ENABLED) {
                const auto = getAutoLoginAccount();
                if (auto) {
                    console.warn(
                        `[test-login] Auto-login bypass active — signing in as "${auto.username}". This must never be enabled in production.`,
                    );
                    login(auto.username, auto.password).finally(() => setIsLoading(false));
                    return;
                }
            }
            setIsLoading(false);
        };

        // Always probe /api/auth/me on boot so HttpOnly cookie sessions also restore
        // even when localStorage has no Bearer token.
        api.me()
            .then(({ user: me, allowRegistration: allow }) => {
                setUser(me);
                setAllowRegistration(allow);
                setIsLoading(false);
            })
            .catch(err => {
                // Only clear the stored token when the server explicitly rejects it.
                // On a transient server outage during reload, keeping the token lets
                // a subsequent reload resume seamlessly once the server comes back.
                if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
                    clearToken();
                }
                tryAutoLogin();
            });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (!user) return;

        const checkTimeout = () => {
            if (Date.now() - lastActivity > SESSION_TIMEOUT_MS) {
                // Nobody chose to discard anything here: unsynced edits stay queued
                // under this user id until the same user signs in again.
                endSession(false);
            }
        };

        const interval = setInterval(checkTimeout, 60000);
        return () => clearInterval(interval);
    }, [user, lastActivity, endSession]);

    useEffect(() => {
        if (!user) return;

        const handleActivity = () => updateActivity();
        window.addEventListener('click', handleActivity);
        window.addEventListener('keydown', handleActivity);
        window.addEventListener('scroll', handleActivity);

        return () => {
            window.removeEventListener('click', handleActivity);
            window.removeEventListener('keydown', handleActivity);
            window.removeEventListener('scroll', handleActivity);
        };
    }, [user, updateActivity]);

    // The API layer clears the stored token whenever the server rejects it
    // (expired JWT, deactivated account). End the session here so the lock
    // screen appears instead of an app that looks logged in but cannot save.
    useEffect(() => {
        const onUnauthorized = () => {
            setUser(null);
            setLastActivity(Date.now());
        };
        window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
        return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    }, []);

    const login = async (username: string, password: string): Promise<boolean> => {
        try {
            const { token, user: loggedInUser } = await api.login(username, password);
            setToken(token);
            // Verify the session before committing auth state — otherwise a
            // failed verification leaves the app mounted behind an error.
            const me = await api.me();
            setUser(loggedInUser);
            setLastActivity(Date.now());
            setAllowRegistration(me.allowRegistration);
            return true;
        } catch {
            clearToken();
            return false;
        }
    };

    const register = async (username: string, password: string, displayName?: string): Promise<boolean> => {
        try {
            const { token, user: newUser } = await api.register(username, password, displayName);
            setToken(token);
            setUser(newUser);
            setLastActivity(Date.now());
            setAllowRegistration(false);
            return true;
        } catch {
            return false;
        }
    };

    /** Returns an error message on failure, null on success. */
    const changePassword = async (currentPassword: string, newPassword: string): Promise<string | null> => {
        try {
            const { token, user: updatedUser } = await api.changePassword(currentPassword, newPassword);
            if (token) setToken(token);
            api.invalidateHydration();
            setUser(updatedUser);
            setLastActivity(Date.now());
            return null;
        } catch (err) {
            return err instanceof Error ? err.message : 'Password change failed';
        }
    };

    return (
        <AuthContext.Provider value={{
            user,
            userRole: user?.role ?? null,
            login,
            register,
            changePassword,
            logout,
            isAuthenticated: user !== null,
            isLoading,
            allowRegistration,
            updateActivity,
            lastActivity,
        }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
