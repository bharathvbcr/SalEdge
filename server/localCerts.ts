import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import selfsigned from 'selfsigned';
import { getLanAddresses } from './networkInfo.js';

// Desktop bundles redirect all writable state out of the (signed, read-only)
// .app bundle via BSMS_DATA_DIR; plain deployments keep repo-root defaults.
const DATA_ROOT = process.env.BSMS_DATA_DIR
    ? path.resolve(process.env.BSMS_DATA_DIR)
    : path.resolve(process.cwd());
const CERT_DIR = path.join(DATA_ROOT, '.certs');

export const CERT_RENEWAL_WINDOW_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface LocalCertMaterial {
    key: string;
    cert: string;
}

export interface EnsureLocalCertsOptions {
    certDir?: string;
    lanAddresses?: string[];
    now?: Date;
}

function parseSanIps(subjectAltName: string | undefined): Set<string> {
    const ips = new Set<string>();
    if (!subjectAltName) return ips;
    for (const entry of subjectAltName.split(',')) {
        const match = /^IP Address:(.+)$/i.exec(entry.trim());
        if (match) {
            ips.add(match[1].trim());
        }
    }
    return ips;
}

/**
 * Validate that a PEM certificate is parseable, does not expire within
 * `renewalWindowDays` of `now`, and covers all `requiredIps` in its SANs.
 */
export function isCertValidForIps(
    certPem: string,
    requiredIps: string[],
    now: Date = new Date(),
    renewalWindowDays: number = CERT_RENEWAL_WINDOW_DAYS,
): boolean {
    try {
        const x509 = new crypto.X509Certificate(certPem);
        const expiresAt = Date.parse(x509.validTo);
        if (!Number.isFinite(expiresAt)) return false;
        if (expiresAt - now.getTime() <= renewalWindowDays * MS_PER_DAY) {
            return false;
        }
        const sanIps = parseSanIps(x509.subjectAltName);
        return requiredIps.every(ip => sanIps.has(ip));
    } catch {
        return false;
    }
}

/** Create or load a self-signed cert for HTTPS on the local network (camera access on iOS). */
export async function ensureLocalCerts(options: EnsureLocalCertsOptions = {}): Promise<LocalCertMaterial | null> {
    if (process.env.BSMS_HTTPS === 'false') return null;

    const certDir = options.certDir ?? CERT_DIR;
    const lanAddresses = options.lanAddresses ?? getLanAddresses();
    const now = options.now ?? new Date();
    const requiredIps = [...new Set(['127.0.0.1', ...lanAddresses])];

    const keyPath = path.join(certDir, 'key.pem');
    const certPath = path.join(certDir, 'cert.pem');

    let existingValid = false;
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
        try {
            const existingKey = fs.readFileSync(keyPath, 'utf8');
            const existingCert = fs.readFileSync(certPath, 'utf8');
            // A key from another certificate (interrupted regeneration) would stop HTTPS from starting.
            if (isCertValidForIps(existingCert, requiredIps, now)
                && new crypto.X509Certificate(existingCert).checkPrivateKey(crypto.createPrivateKey(existingKey))) {
                existingValid = true;
            }
        } catch {
            existingValid = false;
        }
    }

    if (!existingValid) {
        fs.mkdirSync(certDir, { recursive: true });
        const altNames = requiredIps.map(ip => ({ type: 7 as const, ip }));
        const notBeforeDate = new Date(now);
        const notAfterDate = new Date(notBeforeDate);
        notAfterDate.setFullYear(notAfterDate.getFullYear() + 2);

        const pems = await selfsigned.generate(
            [{ name: 'commonName', value: 'SalEdge Local' }],
            {
                keySize: 2048,
                algorithm: 'sha256',
                notBeforeDate,
                notAfterDate,
                extensions: [{ name: 'subjectAltName', altNames }],
            },
        );
        fs.writeFileSync(certPath, pems.cert, 'utf8');
        fs.writeFileSync(keyPath, pems.private, 'utf8');
        // A TLS private key must never be group/world-readable.
        try {
            fs.chmodSync(certDir, 0o700);
            fs.chmodSync(certPath, 0o600);
            fs.chmodSync(keyPath, 0o600);
        } catch { /* best effort on filesystems without POSIX perms */ }
        console.log('[certs] Generated local HTTPS certificate in', certDir);
    }

    return {
        key: fs.readFileSync(keyPath, 'utf8'),
        cert: fs.readFileSync(certPath, 'utf8'),
    };
}
