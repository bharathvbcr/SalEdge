import dns from 'node:dns';
import net from 'node:net';

export class UrlValidationError extends Error {
    readonly statusCode = 400;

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

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const nums = parts.map(p => Number(p));
    if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv4(ip: string): boolean {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    const [a, b, c] = octets;

    if (a === 0) return true; // 0.0.0.0/8 (this network)
    if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast

    return false;
}

function normalizeIpv6(ip: string): string {
    return ip.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase();
}

function extractMappedIpv4(ipv6: string): string | null {
    const dotted = ipv6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return dotted[1]!;

    const hex = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
        const hi = parseInt(hex[1]!, 16);
        const lo = parseInt(hex[2]!, 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    return null;
}

function expandIpv6FirstHextet(ipv6: string): number | null {
    if (ipv6.startsWith('::')) return 0;
    const first = ipv6.split(':')[0];
    if (!first) return null;
    const parsed = parseInt(first, 16);
    return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Returns true if the given IPv4 or IPv6 address is loopback, private,
 * link-local, multicast, or otherwise non-public.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
    const ip = normalizeIpv6(rawIp.trim());
    const version = net.isIP(ip);
    if (version === 4) {
        return isPrivateOrReservedIpv4(ip);
    }
    if (version === 6) {
        if (ip === '::' || ip === '::1') return true;
        const mappedV4 = extractMappedIpv4(ip);
        if (mappedV4) return isPrivateOrReservedIpv4(mappedV4);

        // ::/128 or ::1/128 in non-compressed form
        if (/^(0+:){7}0*1?$/.test(ip)) return true;

        const first = expandIpv6FirstHextet(ip);
        if (first === null) return true;
        if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
        if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
        if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
        if (ip.startsWith('100::')) return true; // discard-only
        if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true; // documentation
        return false;
    }
    // Unparseable IP strings are treated as unsafe.
    return true;
}

export function isLoopbackHost(rawHostname: string): boolean {
    const host = normalizeIpv6(rawHostname.trim());
    if (host === 'localhost' || host === '::1') return true;
    if (net.isIP(host) === 4) {
        const octets = parseIpv4Octets(host);
        return octets !== null && octets[0] === 127;
    }
    return false;
}

export function parseAllowlist(raw: string | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(',')
        .map(entry => entry.trim().toLowerCase().replace(/\/+$/, ''))
        .filter(Boolean);
}

function stripBrackets(hostname: string): string {
    return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function matchesGspAllowlist(parsed: URL, allowlist: string[]): boolean {
    const hostname = stripBrackets(parsed.hostname);
    const host = parsed.host.toLowerCase();
    const origin = parsed.origin.toLowerCase();

    return allowlist.some(entry => {
        if (entry === hostname || entry === host || entry === origin) return true;
        if (entry.startsWith('https://')) {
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

function matchesOllamaAllowlist(parsed: URL, allowlist: string[]): boolean {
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

export interface ValidateGspUrlOptions {
    allowedHosts?: string[];
    resolveDns?: DnsLookupFn;
}

/**
 * Validates an e-Invoice GSP endpoint URL:
 * - Must be a valid URL with `https:` scheme and no embedded credentials.
 * - Host must match an explicit entry in `EINVOICE_GSP_ALLOWED_HOSTS`.
 * - Hostname must not be a private/loopback/link-local IP and all resolved
 *   DNS addresses must be public IPs.
 */
export async function validateGspUrl(
    rawUrl: string,
    options: ValidateGspUrlOptions = {},
): Promise<URL> {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new UrlValidationError('GSP URL is required.');
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new UrlValidationError('GSP URL is not a valid URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new UrlValidationError('GSP URL must use https://.');
    }

    if (parsed.username || parsed.password) {
        throw new UrlValidationError('GSP URL must not include embedded credentials.');
    }

    const allowlist = options.allowedHosts
        ? options.allowedHosts.map(h => h.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean)
        : parseAllowlist(process.env.EINVOICE_GSP_ALLOWED_HOSTS);

    if (allowlist.length === 0) {
        throw new UrlValidationError(
            'GSP host allowlist is not configured. Set EINVOICE_GSP_ALLOWED_HOSTS on the server.',
        );
    }

    if (!matchesGspAllowlist(parsed, allowlist)) {
        throw new UrlValidationError(
            `GSP host "${parsed.hostname}" is not in EINVOICE_GSP_ALLOWED_HOSTS.`,
        );
    }

    const hostname = stripBrackets(parsed.hostname);
    if (net.isIP(hostname) !== 0) {
        if (isPrivateOrReservedIp(hostname)) {
            throw new UrlValidationError('GSP URL must resolve to a public IP address.');
        }
        return parsed;
    }

    const lookup = options.resolveDns ?? defaultDnsLookup;
    let addresses: Array<{ address: string; family: number }>;
    try {
        addresses = await lookup(hostname, { all: true });
    } catch {
        throw new UrlValidationError(`Could not resolve GSP host "${hostname}".`);
    }

    if (!addresses || addresses.length === 0) {
        throw new UrlValidationError(`GSP host "${hostname}" did not resolve to any IP address.`);
    }

    for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry.address)) {
            throw new UrlValidationError(
                `GSP host "${hostname}" resolves to a non-public IP address and is blocked.`,
            );
        }
    }

    return parsed;
}

export interface ValidateOllamaUrlOptions {
    allowedHosts?: string[];
    resolveDns?: DnsLookupFn;
}

/**
 * Validates an Ollama base URL:
 * - Must be `http:` or `https:` with no embedded credentials.
 * - Loopback hosts (`localhost`, `127.0.0.1`, `::1`, `127.0.0.0/8`) are allowed.
 * - Any non-loopback host must be explicitly allowlisted in `OLLAMA_ALLOWED_HOSTS`.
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

    const allowlist = options.allowedHosts
        ? options.allowedHosts.map(h => h.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean)
        : parseAllowlist(process.env.OLLAMA_ALLOWED_HOSTS);

    if (!matchesOllamaAllowlist(parsed, allowlist)) {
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
