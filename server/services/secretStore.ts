import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    DATA_DIR,
    ensureSecureDir,
    ensureSecureFile,
    readLegacySecretsRow,
    deleteLegacySecretsRow,
} from '../db.js';

export const KNOWN_SECRET_NAMES = ['geminiApiKey', 'eInvoiceApiKey', 'eInvoiceGspUrl'] as const;
export type SecretName = (typeof KNOWN_SECRET_NAMES)[number];

export interface SecretStore {
    readonly backend: 'keychain' | 'encrypted-file';
    get(name: string): Promise<string | undefined>;
    set(name: string, value: string): Promise<void>;
    delete(name: string): Promise<void>;
    getAll(): Promise<Record<string, string>>;
}

interface EncryptedEnvelope {
    v: 1;
    alg: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
}

const DEFAULT_DEV_SECRETS_KEY = 'saledge-dev-secrets-key-change-in-production';

function deriveAesKey(rawKey: string): Buffer {
    const trimmed = rawKey.trim();
    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
        return Buffer.from(trimmed, 'hex');
    }
    return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

function resolveDesktopFallbackKey(dataDir: string): Buffer {
    // Headless Linux desktop fallback when Secret Service is unavailable:
    // derive from the per-installation desktop jwt.secret if available, or
    // from BSMS_SECRETS_KEY / JWT_SECRET without writing a new plaintext key.
    const jwtSecretPath = path.join(dataDir, 'jwt.secret');
    try {
        const material = fs.readFileSync(jwtSecretPath, 'utf8').trim();
        if (material.length >= 32) {
            return crypto.createHash('sha256').update(`secrets:${material}`, 'utf8').digest();
        }
    } catch { /* fall through */ }

    const envJwt = process.env.JWT_SECRET?.trim();
    if (envJwt) {
        return crypto.createHash('sha256').update(`secrets:${envJwt}`, 'utf8').digest();
    }
    return deriveAesKey(DEFAULT_DEV_SECRETS_KEY);
}

export class EncryptedFileSecretStore implements SecretStore {
    readonly backend = 'encrypted-file' as const;
    private readonly filePath: string;
    private readonly dataDir: string;
    private readonly explicitKey?: string;
    private readonly desktopFallback: boolean;
    private warnedDevKey = false;

    constructor(options: { dataDir?: string; secretsKey?: string; desktopFallback?: boolean } = {}) {
        this.dataDir = options.dataDir ?? DATA_DIR;
        this.filePath = path.join(this.dataDir, 'secrets.enc');
        this.explicitKey = options.secretsKey;
        this.desktopFallback = options.desktopFallback ?? false;
    }

    getFilePath(): string {
        return this.filePath;
    }

    private getKey(): Buffer {
        const configured = (this.explicitKey ?? process.env.BSMS_SECRETS_KEY)?.trim();
        if (configured) {
            return deriveAesKey(configured);
        }

        if (this.desktopFallback) {
            return resolveDesktopFallbackKey(this.dataDir);
        }

        if (process.env.BSMS_DEV === 'true' || process.env.NODE_ENV === 'test') {
            if (!this.warnedDevKey) {
                this.warnedDevKey = true;
                console.warn('[secrets] BSMS_SECRETS_KEY is unset — using development fallback key.');
            }
            return deriveAesKey(process.env.JWT_SECRET?.trim() || DEFAULT_DEV_SECRETS_KEY);
        }

        throw new Error(
            'BSMS_SECRETS_KEY is required in standalone mode to store or read secrets. '
            + 'Generate one (e.g. `openssl rand -hex 32`) and add it to .env.',
        );
    }

    private readMap(): Record<string, string> {
        if (!fs.existsSync(this.filePath)) {
            return {};
        }

        const raw = fs.readFileSync(this.filePath, 'utf8').trim();
        if (!raw) return {};

        const envelope = JSON.parse(raw) as EncryptedEnvelope;
        if (envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
            throw new Error('Unsupported secrets.enc envelope format.');
        }

        const key = this.getKey();
        const iv = Buffer.from(envelope.iv, 'base64');
        const tag = Buffer.from(envelope.tag, 'base64');
        const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        const parsed = JSON.parse(plaintext) as Record<string, unknown>;

        const result: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && v.trim()) {
                result[k] = v.trim();
            }
        }
        return result;
    }

    private writeMap(map: Record<string, string>): void {
        ensureSecureDir(this.dataDir);
        const key = this.getKey();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const plaintext = Buffer.from(JSON.stringify(map), 'utf8');
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();

        const envelope: EncryptedEnvelope = {
            v: 1,
            alg: 'aes-256-gcm',
            iv: iv.toString('base64'),
            tag: tag.toString('base64'),
            ciphertext: ciphertext.toString('base64'),
        };

        const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, `${JSON.stringify(envelope)}\n`, { encoding: 'utf8', mode: 0o600 });
        ensureSecureFile(tmpPath);
        fs.renameSync(tmpPath, this.filePath);
        ensureSecureFile(this.filePath);
    }

    async get(name: string): Promise<string | undefined> {
        const value = this.readMap()[name];
        return value && value.trim() ? value.trim() : undefined;
    }

    async set(name: string, value: string): Promise<void> {
        const map = this.readMap();
        const trimmed = value.trim();
        if (!trimmed) {
            delete map[name];
        } else {
            map[name] = trimmed;
        }
        this.writeMap(map);
    }

    async delete(name: string): Promise<void> {
        const map = this.readMap();
        if (!(name in map)) return;
        delete map[name];
        this.writeMap(map);
    }

    async getAll(): Promise<Record<string, string>> {
        return this.readMap();
    }
}

export class KeychainSecretStore implements SecretStore {
    readonly backend = 'keychain' as const;
    private readonly baseUrl: string;
    private readonly token: string;

    constructor(baseUrl: string, token: string) {
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.token = token;
    }

    private async request<T>(method: string, routePath: string, body?: unknown): Promise<T> {
        const res = await fetch(`${this.baseUrl}${routePath}`, {
            method,
            headers: {
                Authorization: `Bearer ${this.token}`,
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        });

        if (!res.ok) {
            const detail = await res.text().catch(() => res.statusText);
            throw new Error(`OS keychain bridge error (${res.status}): ${detail}`);
        }
        return (await res.json()) as T;
    }

    async isHealthy(): Promise<boolean> {
        try {
            const res = await this.request<{ ok: boolean }>('GET', '/health');
            return res.ok === true;
        } catch {
            return false;
        }
    }

    async get(name: string): Promise<string | undefined> {
        const res = await this.request<{ value: string | null }>('GET', `/secrets/${encodeURIComponent(name)}`);
        return res.value && res.value.trim() ? res.value.trim() : undefined;
    }

    async set(name: string, value: string): Promise<void> {
        const trimmed = value.trim();
        if (!trimmed) {
            await this.delete(name);
            return;
        }
        await this.request<{ ok: boolean }>('PUT', `/secrets/${encodeURIComponent(name)}`, { value: trimmed });
    }

    async delete(name: string): Promise<void> {
        await this.request<{ ok: boolean }>('DELETE', `/secrets/${encodeURIComponent(name)}`);
    }

    async getAll(): Promise<Record<string, string>> {
        const res = await this.request<{ secrets: Record<string, string> }>('GET', '/secrets');
        return res.secrets ?? {};
    }
}

let activeStore: SecretStore | null = null;

/**
 * Selects and initializes the active SecretStore backend:
 * - Tauri desktop mode with an active OS keychain bridge -> KeychainSecretStore
 * - Tauri desktop mode where OS keychain / Secret Service is unavailable ->
 *   EncryptedFileSecretStore with an explicit warning
 * - Standalone server mode -> EncryptedFileSecretStore (`DATA_DIR/secrets.enc`)
 */
export async function initSecretStore(): Promise<SecretStore> {
    const isDesktop = process.env.BSMS_DESKTOP_MANAGED === 'true';
    const bridgeUrl = process.env.BSMS_KEYCHAIN_URL?.trim();
    const bridgeToken = process.env.BSMS_KEYCHAIN_TOKEN?.trim();

    if (bridgeUrl && bridgeToken) {
        const keychainStore = new KeychainSecretStore(bridgeUrl, bridgeToken);
        if (await keychainStore.isHealthy()) {
            activeStore = keychainStore;
            console.log('[secrets] Using OS keychain secret store.');
            return activeStore;
        }
        console.warn(
            '[secrets] OS keychain bridge is unavailable (e.g. headless Linux without Secret Service). '
            + 'Falling back to encrypted file secret store (secrets.enc).',
        );
        activeStore = new EncryptedFileSecretStore({ desktopFallback: isDesktop });
        return activeStore;
    }

    if (isDesktop) {
        console.warn(
            '[secrets] OS keychain is unavailable in desktop mode (e.g. headless Linux without Secret Service). '
            + 'Falling back to encrypted file secret store (secrets.enc).',
        );
        activeStore = new EncryptedFileSecretStore({ desktopFallback: true });
        return activeStore;
    }

    activeStore = new EncryptedFileSecretStore();
    return activeStore;
}

export function getSecretStore(): SecretStore {
    if (!activeStore) {
        activeStore = new EncryptedFileSecretStore({
            desktopFallback: process.env.BSMS_DESKTOP_MANAGED === 'true',
        });
    }
    return activeStore;
}

export function setSecretStoreForTesting(store: SecretStore | null): void {
    activeStore = store;
}

/**
 * Migrates any legacy `_secrets` row out of SQLite `app_data` into the active
 * SecretStore, then deletes `_secrets` from `app_data` so neither `bsms.sqlite`
 * nor its backups ever contain secret rows.
 */
export async function migrateLegacySecretsFromDb(store: SecretStore = getSecretStore()): Promise<boolean> {
    const legacy = readLegacySecretsRow();
    if (!legacy) return false;

    const entries = Object.entries(legacy).filter(
        ([k, v]) => (KNOWN_SECRET_NAMES as readonly string[]).includes(k) && typeof v === 'string' && v.trim().length > 0,
    );

    if (entries.length > 0) {
        const existing = await store.getAll();
        for (const [name, value] of entries) {
            if (!existing[name]) {
                await store.set(name, value.trim());
            }
        }
    }

    deleteLegacySecretsRow();
    console.log(`[secrets] Migrated ${entries.length} legacy secret(s) out of SQLite into ${store.backend} store and removed _secrets from app_data.`);
    return true;
}
