import { Request, Response } from 'express';
import { getSecretStore, KNOWN_SECRET_NAMES } from '../services/secretStore.js';
import { UrlValidationError, validateGspUrl } from '../security/urlValidation.js';

const SECRET_NAMES = new Set<string>(KNOWN_SECRET_NAMES);

export async function getSecret(name: string): Promise<string | undefined> {
    const value = await getSecretStore().get(name);
    return value && value.trim() ? value.trim() : undefined;
}

function mask(value: string): string {
    if (value.length <= 6) return '••••••';
    return `${value.slice(0, 3)}••••${value.slice(-3)}`;
}

/** Admin-only: store a server-side secret. Values never leave the server again unmasked. */
export async function putSecretHandler(req: Request, res: Response): Promise<void> {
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
    if (name === 'eInvoiceGspUrl' && trimmed) {
        try {
            await validateGspUrl(trimmed);
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            throw err;
        }
    }

    try {
        const store = getSecretStore();
        if (!trimmed) {
            await store.delete(name);
        } else {
            await store.set(name, trimmed);
        }

        const secrets = await store.getAll();
        res.json({
            ok: true,
            configured: Object.fromEntries([...SECRET_NAMES].map(n => [n, !!secrets[n]])),
        });
    } catch (err) {
        console.error('[secrets] Failed to persist secret:', err instanceof Error ? err.message : err);
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to store secret' });
    }
}

/** Admin-only: which secrets are configured, masked — never raw values. */
export async function listSecretsHandler(_req: Request, res: Response): Promise<void> {
    try {
        const secrets = await getSecretStore().getAll();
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
