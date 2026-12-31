import dns from 'node:dns';
import net from 'node:net';

/**
 * The only outbound-URL validator on the server. Every request whose target is
 * configurable (GSP, Ollama, semantic layer) must go through it.
 */
export class UrlValidationError extends Error {
    readonly statusCode = 400;
    readonly code = 'SSRF_BLOCKED';

    constructor(message: string) {
        super(message);
        this.name = 'UrlValidationError';
    }
}

export type DnsLookupFn = (
    hostname: string,
    options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname, options) =>
    dns.promises.lookup(hostname, options);

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'localhost.localdomain',
    'ip6-localhost',
    'ip6-loopback',
    'metadata.google.internal',
    'metadata.goog',
]);

const BLOCKED_HOST_SUFFIXES = [
    '.localhost',
    '.local',
    '.internal',
    '.localdomain',
];

function stripBrackets(hostname: string): string {
    return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function parseIpv4(ip: string): [number, number, number, number] | null {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const nums: number[] = [];
    for (const part of parts) {
        if (!/^\d+$/.test(part)) return null;
        const n = Number(part);
        if (!Number.isInteger(n) || n < 0 || n > 255) return null;
        nums.push(n);
    }
    return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isPublicIpv4(ip: string): boolean {
    const octets = parseIpv4(ip);
    if (!octets) return false;
    const [a, b, c] = octets;

    // 0.0.0.0/8 (current network / unspecified)
    if (a === 0) return false;
    // 10.0.0.0/8 (RFC1918 private)
    if (a === 10) return false;
    // 100.64.0.0/10 (RFC6598 CGNAT)
    if (a === 100 && b >= 64 && b <= 127) return false;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return false;
    // 169.254.0.0/16 (link-local / cloud metadata 169.254.169.254)
    if (a === 169 && b === 254) return false;
    // 172.16.0.0/12 (RFC1918 private)
    if (a === 172 && b >= 16 && b <= 31) return false;
    // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 192 && b === 0 && c === 0) return false;
    // 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 (TEST-NET)
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    // 192.168.0.0/16 (RFC1918 private)
    if (a === 192 && b === 168) return false;
    // 198.18.0.0/15 (benchmarking)
    if (a === 198 && (b === 18 || b === 19)) return false;
    // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
    if (a >= 224) return false;

    return true;
}

function expandIpv6(ip: string): number[] | null {
    // Strip zone index if present (e.g. fe80::1%eth0)
    const clean = ip.split('%')[0]!.toLowerCase();

    // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
    let work = clean;
    const lastColon = work.lastIndexOf(':');
    if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
        const ipv4 = parseIpv4(work.slice(lastColon + 1));
        if (!ipv4) return null;
        const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
        const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
        work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
    }

    const halves = work.split('::');
    if (halves.length > 2) return null;

    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

    const missing = 8 - (left.length + right.length);
    if (halves.length === 1 && missing !== 0) return null;
    if (halves.length === 2 && missing < 1) return null;

    const parts = [
        ...left,
        ...Array.from({ length: Math.max(0, missing) }, () => '0'),
        ...right,
    ];
    if (parts.length !== 8) return null;

    const groups: number[] = [];
    for (const part of parts) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
    }
    return groups;
}

export function isPublicIpv6(ip: string): boolean {
    const groups = expandIpv6(ip);
    if (!groups) return false;

    const allZeroExceptLast = groups.slice(0, 7).every(g => g === 0);
    // :: (unspecified) and ::1 (loopback)
    if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return false;

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
        groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
        groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    ) {
        const a = (groups[6]! >> 8) & 0xff;
        const b = groups[6]! & 0xff;
        const c = (groups[7]! >> 8) & 0xff;
        const d = groups[7]! & 0xff;
        return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }

    // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
    if (
        groups[0] === 0x0064 && groups[1] === 0xff9b &&
        groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    ) {
        const a = (groups[6]! >> 8) & 0xff;
        const b = groups[6]! & 0xff;
        const c = (groups[7]! >> 8) & 0xff;
        const d = groups[7]! & 0xff;
        return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }

    // ::/96 (deprecated IPv4-compatible addresses)
    if (groups.slice(0, 6).every(g => g === 0)) return false;

    const first = groups[0]!;
    // 2002::/16 (6to4 embeds the IPv4 relay address)
    if (first === 0x2002) {
        const hi = groups[1]!;
        const lo = groups[2]!;
        return isPublicIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    // 2001::/32 (Teredo tunnels to an obfuscated IPv4 client)
    if (first === 0x2001 && groups[1] === 0) return false;
    // fc00::/7 (Unique Local Address / private)
    if ((first & 0xfe00) === 0xfc00) return false;
    // fe80::/10 (Link-local)
    if ((first & 0xffc0) === 0xfe80) return false;
    // fec0::/10 (Deprecated site-local)
    if ((first & 0xffc0) === 0xfec0) return false;
    // ff00::/8 (Multicast)
    if ((first & 0xff00) === 0xff00) return false;
    // 2001:db8::/32 (Documentation)
    if (first === 0x2001 && groups[1] === 0x0db8) return false;
    // 100::/64 (Discard-only)
    if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false;

    return true;
}

export function isPublicIp(ip: string): boolean {
    const clean = stripBrackets(ip.trim());
    const version = net.isIP(clean);
    if (version === 4) return isPublicIpv4(clean);
    if (version === 6) return isPublicIpv6(clean);
    return false;
}

/** True for loopback, private, link-local, multicast, reserved or unparseable addresses. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
    return !isPublicIp(rawIp.split('%')[0]!);
}

export function isLoopbackHost(rawHostname: string): boolean {
    const host = stripBrackets(rawHostname.trim());
    if (host === 'localhost' || host === '::1') return true;
    return net.isIP(host) === 4 && host.startsWith('127.');
}

export function parseAllowlist(raw: string | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(',')
        .map(entry => entry.trim().toLowerCase().replace(/\/+$/, ''))
        .filter(Boolean);
}

function matchesAllowlist(parsed: URL, allowlist: string[]): boolean {
    const hostname = stripBrackets(parsed.hostname);
    const host = parsed.host.toLowerCase();
    const origin = parsed.origin.toLowerCase();

    return allowlist.some(entry => {
        if (entry === origin || entry === host || entry === hostname) return true;
        if (entry.startsWith('http://') || entry.startsWith('https://')) {
            try {
                const allowedUrl = new URL(entry);
                return allowedUrl.origin.toLowerCase() === origin;
            } catch {
                return false;
            }
        }
        return false;
    });
}

/**
 * Synchronous syntactic + literal-IP SSRF check for GSP URLs.
 * Enforces HTTPS, forbids credentials, and rejects localhost/private/link-local targets.
 */
export function validateGspUrlSyntax(rawUrl: string): URL {
    if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw new UrlValidationError('GSP endpoint URL is required.');
    }

    let parsed: URL;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        throw new UrlValidationError('GSP endpoint URL is not a valid URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new UrlValidationError('GSP endpoint URL must use HTTPS (plaintext HTTP is blocked).');
    }

    if (parsed.username || parsed.password) {
        throw new UrlValidationError('GSP endpoint URL must not include embedded credentials.');
    }

    const hostname = stripBrackets(parsed.hostname);
    if (!hostname) {
        throw new UrlValidationError('GSP endpoint URL must include a valid hostname.');
    }

    if (BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOST_SUFFIXES.some(s => hostname.endsWith(s))) {
        throw new UrlValidationError(`GSP endpoint host "${hostname}" is blocked (local/internal hostname).`);
    }

    const ipVersion = net.isIP(hostname);
    if (ipVersion !== 0 && !isPublicIp(hostname)) {
        throw new UrlValidationError(`GSP endpoint IP "${hostname}" is blocked (loopback, private, or link-local address).`);
    }

    return parsed;
}

export interface ValidateGspUrlOptions {
    /** Explicit allowlist. Defaults to EINVOICE_GSP_ALLOWED_HOSTS when that is set. */
    allowedHosts?: string[];
    resolveDns?: DnsLookupFn;
}

export interface ValidatedGspTarget {
    url: URL;
    hostname: string;
    /** Verified public address; connect to exactly this one to defeat DNS rebinding. */
    pinnedAddress: string;
    family: 4 | 6;
}

/**
 * Validates an e-Invoice GSP endpoint URL:
 * - HTTPS only, no embedded credentials, no local/internal hostname.
 * - When EINVOICE_GSP_ALLOWED_HOSTS is configured, the host must be listed. Left
 *   unset, any public host an admin enters is accepted (packaged desktop builds
 *   have no server environment to edit).
 * - Every resolved A/AAAA record must be public; the first is returned as the pin.
 */
export async function validateGspUrl(
    rawUrl: string,
    options: ValidateGspUrlOptions = {},
): Promise<ValidatedGspTarget> {
    const url = validateGspUrlSyntax(rawUrl);
    const hostname = stripBrackets(url.hostname);

    const envAllowlist = parseAllowlist(process.env.EINVOICE_GSP_ALLOWED_HOSTS);
    const allowlist = options.allowedHosts
        ? parseAllowlist(options.allowedHosts.join(','))
        : (envAllowlist.length > 0 ? envAllowlist : null);
    if (allowlist && !matchesAllowlist(url, allowlist)) {
        throw new UrlValidationError(`GSP host "${hostname}" is blocked: not in EINVOICE_GSP_ALLOWED_HOSTS.`);
    }

    const literalVersion = net.isIP(hostname);
    if (literalVersion === 4 || literalVersion === 6) {
        return { url, hostname, pinnedAddress: hostname, family: literalVersion };
    }

    const lookup = options.resolveDns ?? defaultDnsLookup;
    let records: Array<{ address: string; family: number }>;
    try {
        records = await lookup(hostname, { all: true });
    } catch {
        throw new UrlValidationError(`Could not resolve GSP endpoint hostname "${hostname}".`);
    }

    if (!records || records.length === 0) {
        throw new UrlValidationError(`GSP endpoint hostname "${hostname}" did not resolve to any IP address.`);
    }
    if (records.some(rec => !isPublicIp(rec.address))) {
        throw new UrlValidationError(`GSP endpoint hostname "${hostname}" resolves to a blocked non-public address.`);
    }

    const chosen = records[0]!;
    return { url, hostname, pinnedAddress: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

export interface ValidateOllamaUrlOptions {
    allowedHosts?: string[];
}

/**
 * Validates an Ollama base URL:
 * - Must be `http:` or `https:` with no embedded credentials.
 * - Loopback hosts (`localhost`, `127.0.0.1`, `::1`, `127.0.0.0/8`) are allowed.
 * - Any non-loopback host must be the operator's own `OLLAMA_BASE_URL` or be
 *   explicitly allowlisted in `OLLAMA_ALLOWED_HOSTS`.
 */
export async function validateOllamaBaseUrl(
    rawUrl: string,
    options: ValidateOllamaUrlOptions = {},
): Promise<string> {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new UrlValidationError('Ollama base URL is required.');
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new UrlValidationError('Ollama base URL is not a valid URL.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new UrlValidationError('Ollama base URL must use http:// or https://.');
    }

    if (parsed.username || parsed.password) {
        throw new UrlValidationError('Ollama base URL must not include embedded credentials.');
    }

    const hostname = stripBrackets(parsed.hostname);
    if (isLoopbackHost(hostname)) {
        return parsed.toString().replace(/\/$/, '');
    }

    const allowlist = parseAllowlist(options.allowedHosts
        ? options.allowedHosts.join(',')
        : [process.env.OLLAMA_ALLOWED_HOSTS, process.env.OLLAMA_BASE_URL].filter(Boolean).join(','));

    if (!matchesAllowlist(parsed, allowlist)) {
        throw new UrlValidationError(
            `Ollama host "${parsed.hostname}" is not allowed. Use a loopback host or add it to OLLAMA_ALLOWED_HOSTS.`,
        );
    }

    return parsed.toString().replace(/\/$/, '');
}

/**
 * Validates the server-managed semantic layer URL (must be http/https, no embedded credentials).
 */
export function validateSemanticLayerUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new UrlValidationError('Semantic layer URL is not a valid URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new UrlValidationError('Semantic layer URL must use http:// or https://.');
    }
    if (parsed.username || parsed.password) {
        throw new UrlValidationError('Semantic layer URL must not include embedded credentials.');
    }
    return parsed.toString().replace(/\/$/, '');
}
