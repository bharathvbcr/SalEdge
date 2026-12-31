import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';

const SECRET_NAMES = new Set(['geminiApiKey', 'eInvoiceApiKey', 'eInvoiceGspUrl']);
const SECRETS_KEY = '_secrets';

type SecretsMap = Record<string, string>;

function mask(value: string): string {
    if (value.length <= 6) return '••••••';
    return `${value.slice(0, 3)}••••${value.slice(-3)}`;
}

export function createSecretsRoutes(db: DbStore = getDefaultDb()) {
    function readSecrets(): SecretsMap {
        return (db.getData<SecretsMap>(SECRETS_KEY)?.value) || {};
    }

    function writeSecrets(map: SecretsMap): void {
        db.setData(SECRETS_KEY, map);
    }

    function getSecret(name: string): string | undefined {
        const value = readSecrets()[name];
        return value && value.trim() ? value.trim() : undefined;
    }

    /** Admin-only: store a server-side secret. Values never leave the server again unmasked. */
    function putSecretHandler(req: Request, res: Response): void {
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

        const secrets = readSecrets();
        const cleared = !value.trim();
        if (cleared) {
            delete secrets[name];
        } else {
            secrets[name] = value.trim();
        }
        writeSecrets(secrets);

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

        res.json({
            ok: true,
            configured: Object.fromEntries([...SECRET_NAMES].map(n => [n, !!secrets[n]])),
        });
    }

    /** Admin-only: which secrets are configured, masked — never raw values. */
    function listSecretsHandler(_req: Request, res: Response): void {
        const secrets = readSecrets();
        res.json({
            configured: Object.fromEntries(
                [...SECRET_NAMES].map(n => [
                    n,
                    { set: !!secrets[n], preview: secrets[n] ? mask(secrets[n]) : null },
                ])
            ),
        });
    }

    return {
        getSecret,
        putSecretHandler,
        listSecretsHandler,
    };
}
