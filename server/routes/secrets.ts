import { Request, Response } from 'express';
import { getData, setData } from '../db.js';
import { validateGspUrl, SsrfValidationError, type DnsLookupFn } from '../services/gsp/ssrf.js';

const SECRET_NAMES = new Set(['geminiApiKey', 'eInvoiceApiKey', 'eInvoiceGspUrl']);
const SECRETS_KEY = '_secrets';

type SecretsMap = Record<string, string>;

let customLookupForTest: DnsLookupFn | undefined;
export function setSecretUrlLookupForTest(lookup?: DnsLookupFn): void {
    customLookupForTest = lookup;
}

function readSecrets(): SecretsMap {
    return (getData<SecretsMap>(SECRETS_KEY)?.value) || {};
}

function writeSecrets(map: SecretsMap): void {
    setData(SECRETS_KEY, map);
}

export function getSecret(name: string): string | undefined {
    const value = readSecrets()[name];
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
            await validateGspUrl(trimmed, customLookupForTest ? { lookup: customLookupForTest } : undefined);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Invalid GSP endpoint URL.';
            const code = err instanceof SsrfValidationError ? err.code : 'INVALID_URL';
            res.status(400).json({ error: message, code });
            return;
        }
    }

    const secrets = readSecrets();
    if (!trimmed) {
        delete secrets[name];
    } else {
        secrets[name] = trimmed;
    }
    writeSecrets(secrets);

    res.json({
        ok: true,
        configured: Object.fromEntries([...SECRET_NAMES].map(n => [n, !!secrets[n]])),
    });
}

/** Admin-only: which secrets are configured, masked — never raw values. */
export function listSecretsHandler(_req: Request, res: Response): void {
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
