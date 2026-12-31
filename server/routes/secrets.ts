import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { getSecretStore, KNOWN_SECRET_NAMES, type SecretStore } from '../services/secretStore.js';
import { UrlValidationError, validateGspUrl, type DnsLookupFn } from '../security/urlValidation.js';

const SECRET_NAMES = new Set<string>(KNOWN_SECRET_NAMES);

function mask(value: string): string {
    if (value.length <= 6) return '••••••';
    return `${value.slice(0, 3)}••••${value.slice(-3)}`;
}

export interface SecretsRouteDeps {
    /** Defaults to the process-wide store chosen by initSecretStore(). */
    store?: SecretStore;
    resolveDns?: DnsLookupFn;
}

export function createSecretsRoutes(db: DbStore = getDefaultDb(), deps: SecretsRouteDeps = {}) {
    const getStore = (): SecretStore => deps.store ?? getSecretStore();

    async function getSecret(name: string): Promise<string | undefined> {
        const value = await getStore().get(name);
        return value && value.trim() ? value.trim() : undefined;
    }

    /** Admin-only: store a server-side secret. Values never leave the server again unmasked. */
    async function putSecretHandler(req: Request, res: Response): Promise<void> {
        const { name } = req.params;
        if (!SECRET_NAMES.has(name)) {
            res.status(400).json({ error: `Unknown secret name. Allowed: ${[...SECRET_NAMES].join(', ')}` });
            return;
        }

        const { value } = req.body as { value?: string };
        if (typeof value !== 'string') {
            res.status(400).json({ error: 'value (string) is required' });
            return;
        }

        const trimmed = value.trim();
        const cleared = !trimmed;

        try {
            if (name === 'eInvoiceGspUrl' && trimmed) {
                await validateGspUrl(trimmed, { resolveDns: deps.resolveDns });
            }

            const store = getStore();
            if (cleared) {
                await store.delete(name);
            } else {
                await store.set(name, trimmed);
            }

            db.appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'admin',
                source: 'server',
                action: cleared ? 'SECRET_CLEARED' : 'SECRET_UPDATED',
                entityType: 'Secret',
                entityId: name,
                details: cleared ? `Cleared server secret ${name}` : `Updated server secret ${name}`,
            });

            const secrets = await store.getAll();
            res.json({
                ok: true,
                configured: Object.fromEntries([...SECRET_NAMES].map(n => [n, !!secrets[n]])),
            });
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message, code: err.code });
                return;
            }
            console.error('[secrets] Failed to persist secret:', err instanceof Error ? err.message : err);
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to store secret' });
        }
    }

    /** Admin-only: which secrets are configured, masked — never raw values. */
    async function listSecretsHandler(_req: Request, res: Response): Promise<void> {
        try {
            const secrets = await getStore().getAll();
            res.json({
                configured: Object.fromEntries(
                    [...SECRET_NAMES].map(n => [
                        n,
                        { set: !!secrets[n], preview: secrets[n] ? mask(secrets[n]) : null },
                    ])
                ),
            });
        } catch (err) {
            console.error('[secrets] Failed to read secrets:', err instanceof Error ? err.message : err);
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read secrets' });
        }
    }

    return {
        getSecret,
        putSecretHandler,
        listSecretsHandler,
    };
}
