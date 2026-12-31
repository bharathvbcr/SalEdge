import os from 'os';

const VIRTUAL_INTERFACE_PATTERNS: RegExp[] = [
    /^docker/i,
    /^veth/i,
    /^br-/i,
    /^virbr/i,
    /^vmnet/i,
    /^vboxnet/i,
    /^utun/i,
    /^tun(?:\d|$|[-_])/i,
    /^tap(?:\d|$|[-_])/i,
    /tailscale/i,
    /^wg(?:\d|$|[-_])/i,
    /\bwsl\b|^wsl/i,
    /vethernet/i,
];

const PREFERRED_PHYSICAL_PATTERNS: RegExp[] = [
    /^en\d+$/i,                     // macOS Wi-Fi / Ethernet (en0, en1, ...)
    /^(?:wl\w+|wlan\d+)$/i,         // Linux Wi-Fi (wlan0, wlp2s0, wlo1)
    /^(?:eth\d+|en[opsx]\w+)$/i,    // Linux Ethernet (eth0, enp3s0, eno1, ens33)
    /^(?:wi-?fi|wireless|ethernet)/i, // Windows Wi-Fi / Ethernet adapters
];

function isVirtualInterface(name: string): boolean {
    return VIRTUAL_INTERFACE_PATTERNS.some(pattern => pattern.test(name));
}

function isPreferredPhysicalInterface(name: string): boolean {
    return PREFERRED_PHYSICAL_PATTERNS.some(pattern => pattern.test(name));
}

function isRfc1918Ipv4(address: string): boolean {
    if (address.startsWith('192.168.')) return true;
    if (address.startsWith('10.')) return true;
    return /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

function candidatePriority(name: string, address: string): number {
    const rfc1918 = isRfc1918Ipv4(address);
    const preferredAdapter = isPreferredPhysicalInterface(name);
    if (rfc1918 && preferredAdapter) return 0;
    if (rfc1918) return 1;
    if (preferredAdapter) return 2;
    return 3;
}

/** Private IPv4 addresses reachable from other devices on the same LAN. */
export function getLanAddresses(nets: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
    const allCandidates: Array<{ name: string; address: string }> = [];

    for (const [name, ifaces] of Object.entries(nets)) {
        for (const net of ifaces ?? []) {
            const family = String(net.family);
            const isIpv4 = family === 'IPv4' || family === '4';
            if (!isIpv4 || net.internal) continue;
            // Skip link-local (APIPA) addresses — not useful for phone pairing.
            if (net.address.startsWith('169.254.')) continue;
            allCandidates.push({ name, address: net.address });
        }
    }

    const filtered = allCandidates.filter(c => !isVirtualInterface(c.name));
    const candidates = filtered.length > 0 ? filtered : allCandidates;

    candidates.sort((a, b) => candidatePriority(a.name, a.address) - candidatePriority(b.name, b.address));

    return [...new Set(candidates.map(c => c.address))];
}

export function buildLanUrls(port: number, path = '/?page=Mobile', protocol: 'http' | 'https' = 'http'): string[] {
    return getLanAddresses().map(ip => `${protocol}://${ip}:${port}${path}`);
}

export function logNetworkAccess(port: number, protocol: 'http' | 'https' = 'http'): void {
    const urls = buildLanUrls(port, '/?page=Mobile', protocol);
    if (urls.length === 0) {
        console.log(`Mobile companion: connect phone on same Wi‑Fi (port ${port})`);
        return;
    }
    console.log('Mobile companion — scan QR in app or open on your phone (same Wi‑Fi):');
    for (const url of urls) {
        console.log(`  ${url}`);
    }
    if (protocol === 'https') {
        console.log('  (First visit: accept the certificate warning — required for iPhone camera)');
    }
}
