import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createApp, type CreateAppOptions } from '../../server/app.ts';
import { createDb, type DbStore } from '../../server/db.ts';
import { EncryptedFileSecretStore } from '../../server/services/secretStore.ts';

export interface TestAppOptions extends Omit<CreateAppOptions, 'db'> {
    seedUsers?: boolean;
    /**
     * Seeded accounts must rotate their password before a session may touch
     * business endpoints. Suites that are not about that flow start with it done.
     */
    seededPasswordsRotated?: boolean;
}

export interface ApiResponse<T = any> {
    status: number;
    headers: Headers;
    json: T;
    text: string;
}

export interface TestAppHandle {
    baseUrl: string;
    port: number;
    db: DbStore;
    tmpDir: string;
    server: http.Server;
    request<T = any>(
        route: string,
        init?: {
            method?: string;
            token?: string;
            body?: unknown;
            rawBody?: string;
            headers?: Record<string, string>;
        },
    ): Promise<ApiResponse<T>>;
    login(username: string, password: string): Promise<{
        token: string;
        mustChangePassword: boolean;
        user: { id: number; username: string; displayName: string; role: 'admin' | 'staff'; mustChangePassword: boolean };
    }>;
    close(): Promise<void>;
}

export async function startTestApp(options: TestAppOptions = {}): Promise<TestAppHandle> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-api-test-'));
    const db = createDb({ dataDir: tmpDir });
    db.init();
    if (options.seedUsers !== false) {
        db.seedUsersIfEmpty();
        if (options.seededPasswordsRotated !== false) {
            for (const user of db.listUsers()) db.clearMustChangePasswordFlag(user.id);
        }
    }

    let port = 0;
    const app = createApp({
        db,
        allowRegistration: options.allowRegistration ?? false,
        allowedOrigins: options.allowedOrigins,
        isDevMode: options.isDevMode ?? true,
        serveFrontend: options.serveFrontend ?? false,
        getListeningPort: () => port,
        getServerUsesHttps: options.getServerUsesHttps ?? (() => false),
        getBindHost: options.getBindHost,
        authRateLimit: options.authRateLimit,
        registerRateLimit: options.registerRateLimit,
        gspTransport: options.gspTransport,
        secretStore: options.secretStore
            ?? new EncryptedFileSecretStore({ dataDir: tmpDir, secretsKey: 'test-secrets-key' }),
        resolveDns: options.resolveDns ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
        aiDeps: {
            geminiEnvKey: null,
            ...options.aiDeps,
        },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });

    port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    async function request<T = any>(
        route: string,
        init: {
            method?: string;
            token?: string;
            body?: unknown;
            rawBody?: string;
            headers?: Record<string, string>;
        } = {},
    ): Promise<ApiResponse<T>> {
        const headers: Record<string, string> = {
            ...(init.headers ?? {}),
        };
        if (init.token) {
            headers.Authorization = `Bearer ${init.token}`;
        }
        let bodyStr: string | undefined;
        if (init.rawBody !== undefined) {
            bodyStr = init.rawBody;
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
        } else if (init.body !== undefined) {
            bodyStr = JSON.stringify(init.body);
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
        }

        const res = await fetch(`${baseUrl}${route}`, {
            method: init.method ?? 'GET',
            headers,
            body: bodyStr,
        });
        const text = await res.text();
        let json: T = undefined as T;
        try {
            json = JSON.parse(text) as T;
        } catch {
            // non-JSON response
        }
        return { status: res.status, headers: res.headers, json, text };
    }

    async function login(username: string, password: string) {
        const res = await request<{
            token: string;
            mustChangePassword: boolean;
            user: { id: number; username: string; displayName: string; role: 'admin' | 'staff'; mustChangePassword: boolean };
        }>('/api/auth/login', {
            method: 'POST',
            body: { username, password },
        });
        if (res.status !== 200) {
            throw new Error(`Login failed for ${username} (${res.status}): ${res.text}`);
        }
        return res.json;
    }

    async function close(): Promise<void> {
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    return {
        baseUrl,
        port,
        db,
        tmpDir,
        server,
        request,
        login,
        close,
    };
}
