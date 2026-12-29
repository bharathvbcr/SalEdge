import dns from 'node:dns/promises';
import net from 'node:net';

export interface DnsRecord {
    address: string;
    family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>;

export interface ValidatedGspTarget {
    url: URL;
    hostname: string;
    pinnedAddress: string;
    family: 4 | 6;
}

export class SsrfValidationError extends Error {
    readonly code = 'SSRF_BLOCKED';
    constructor(message: string) {
        super(message);
        this.name = 'SsrfValidationError';
    }
}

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

function stripBrackets(host: string): string {
    if (host.startsWith('[') && host.endsWith(']')) {
        return host.slice(1, -1);
    }
    return host;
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

    const first = groups[0]!;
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

/**
 * Synchronous syntactic + literal-IP SSRF check for GSP URLs.
 * Enforces HTTPS, forbids credentials, and rejects localhost/private/link-local targets.
 */
export function validateGspUrlSyntax(rawUrl: string): URL {
    if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw new SsrfValidationError('GSP endpoint URL is required.');
    }

    let parsed: URL;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        throw new SsrfValidationError('GSP endpoint URL is not a valid URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new SsrfValidationError('GSP endpoint URL must use HTTPS (plaintext HTTP is blocked).');
    }

    if (parsed.username || parsed.password) {
        throw new SsrfValidationError('GSP endpoint URL must not include embedded credentials.');
    }

    const hostname = stripBrackets(parsed.hostname.toLowerCase());
    if (!hostname) {
        throw new SsrfValidationError('GSP endpoint URL must include a valid hostname.');
    }

    if (BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOST_SUFFIXES.some(s => hostname.endsWith(s))) {
        throw new SsrfValidationError(`GSP endpoint host "${hostname}" is blocked (local/internal hostname).`);
    }

    const ipVersion = net.isIP(hostname);
    if (ipVersion !== 0 && !isPublicIp(hostname)) {
        throw new SsrfValidationError(`GSP endpoint IP "${hostname}" is blocked (loopback, private, or link-local address).`);
    }

    return parsed;
}

const defaultLookup: DnsLookupFn = async (hostname: string) => {
    return dns.lookup(hostname, { all: true, verbatim: true });
};

/**
 * Full HTTPS + DNS-pinned SSRF validation:
 * 1. Validates URL syntax, HTTPS protocol, and literal hostnames/IPs.
 * 2. Resolves DNS and verifies EVERY returned A/AAAA record is a public IP.
 * 3. Returns the pinned IP address so outbound TLS requests connect directly to
 *    the verified IP (preventing DNS rebinding attacks).
 */
export async function validateGspUrl(
    rawUrl: string,
    options?: { lookup?: DnsLookupFn }
): Promise<ValidatedGspTarget> {
    const url = validateGspUrlSyntax(rawUrl);
    const hostname = stripBrackets(url.hostname.toLowerCase());

    const literalVersion = net.isIP(hostname);
    if (literalVersion === 4 || literalVersion === 6) {
        return {
            url,
            hostname,
            pinnedAddress: hostname,
            family: literalVersion,
        };
    }

    const lookup = options?.lookup ?? defaultLookup;
    let records: DnsRecord[];
    try {
        records = await lookup(hostname);
    } catch {
        throw new SsrfValidationError(`Could not resolve GSP endpoint hostname "${hostname}".`);
    }

    if (!records || records.length === 0) {
        throw new SsrfValidationError(`GSP endpoint hostname "${hostname}" did not resolve to any IP address.`);
    }

    for (const rec of records) {
        if (!isPublicIp(rec.address)) {
            throw new SsrfValidationError(
                `GSP endpoint hostname "${hostname}" resolves to a blocked non-public address.`
            );
        }
    }

    const chosen = records[0]!;
    return {
        url,
        hostname,
        pinnedAddress: chosen.address,
        family: chosen.family === 6 ? 6 : 4,
    };
}
