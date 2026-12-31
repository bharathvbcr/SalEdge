import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { ensureLocalCerts, isCertValidForIps } from '../server/localCerts.ts';
import { getLanAddresses } from '../server/networkInfo.ts';
import { startTestApp } from './helpers/testApp.ts';
import {
    patchDevRuntime,
    readDevRuntime,
    resolveHttpsAvailable,
    writeDevRuntime,
} from '../server/devRuntime.ts';

function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeNetInfo(
    address: string,
    opts: { family?: 'IPv4' | 'IPv6'; internal?: boolean } = {},
): os.NetworkInterfaceInfo {
    const family = opts.family ?? 'IPv4';
    const internal = opts.internal ?? false;
    if (family === 'IPv6') {
        return {
            address,
            netmask: 'ffff:ffff:ffff:ffff::',
            family: 'IPv6',
            mac: '00:00:00:00:00:00',
            internal,
            cidr: `${address}/64`,
            scopeid: 0,
        };
    }
    return {
        address,
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:11:22:33:44:55',
        internal,
        cidr: `${address}/24`,
    };
}

describe('ensureLocalCerts and certificate validation', () => {
    const tempDirs: string[] = [];
    const originalBsmsHttps = process.env.BSMS_HTTPS;

    afterEach(() => {
        if (originalBsmsHttps === undefined) {
            delete process.env.BSMS_HTTPS;
        } else {
            process.env.BSMS_HTTPS = originalBsmsHttps;
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('generates a valid cert covering 127.0.0.1 and LAN IPs and reuses it when still valid', async () => {
        const certDir = makeTempDir('saledge-certs-reuse-');
        tempDirs.push(certDir);

        const first = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.42'] });
        assert.ok(first);
        assert.equal(isCertValidForIps(first.cert, ['127.0.0.1', '192.168.1.42']), true);

        const second = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.42'] });
        assert.ok(second);
        assert.equal(second.cert, first.cert);
        assert.equal(second.key, first.key);
    });

    it('regenerates cert when a new LAN IP is missing from SANs', async () => {
        const certDir = makeTempDir('saledge-certs-san-');
        tempDirs.push(certDir);

        const first = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.42'] });
        assert.ok(first);
        assert.equal(isCertValidForIps(first.cert, ['127.0.0.1', '192.168.1.99']), false);

        const regenerated = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.99'] });
        assert.ok(regenerated);
        assert.notEqual(regenerated.cert, first.cert);
        assert.equal(isCertValidForIps(regenerated.cert, ['127.0.0.1', '192.168.1.99']), true);
    });

    it('regenerates cert when 127.0.0.1 is missing from SANs', async () => {
        const certDir = makeTempDir('saledge-certs-loopback-');
        tempDirs.push(certDir);

        const notBeforeDate = new Date();
        const notAfterDate = new Date(notBeforeDate);
        notAfterDate.setFullYear(notAfterDate.getFullYear() + 1);
        const pems = await selfsigned.generate(
            [{ name: 'commonName', value: 'No Loopback' }],
            {
                keySize: 2048,
                algorithm: 'sha256',
                notBeforeDate,
                notAfterDate,
                extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '192.168.1.42' }] }],
            },
        );
        fs.writeFileSync(path.join(certDir, 'cert.pem'), pems.cert, 'utf8');
        fs.writeFileSync(path.join(certDir, 'key.pem'), pems.private, 'utf8');

        assert.equal(isCertValidForIps(pems.cert, ['127.0.0.1', '192.168.1.42']), false);

        const regenerated = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.42'] });
        assert.ok(regenerated);
        assert.notEqual(regenerated.cert, pems.cert);
        assert.equal(isCertValidForIps(regenerated.cert, ['127.0.0.1', '192.168.1.42']), true);
    });

    it('regenerates cert when expiring within 30 days', async () => {
        const certDir = makeTempDir('saledge-certs-expiry-');
        tempDirs.push(certDir);

        const now = new Date('2026-06-01T00:00:00Z');
        const expiringSoon = new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000);
        const pems = await selfsigned.generate(
            [{ name: 'commonName', value: 'Expiring Soon' }],
            {
                keySize: 2048,
                algorithm: 'sha256',
                notBeforeDate: new Date('2026-01-01T00:00:00Z'),
                notAfterDate: expiringSoon,
                extensions: [{
                    name: 'subjectAltName',
                    altNames: [
                        { type: 7, ip: '127.0.0.1' },
                        { type: 7, ip: '192.168.1.42' },
                    ],
                }],
            },
        );
        fs.writeFileSync(path.join(certDir, 'cert.pem'), pems.cert, 'utf8');
        fs.writeFileSync(path.join(certDir, 'key.pem'), pems.private, 'utf8');

        assert.equal(isCertValidForIps(pems.cert, ['127.0.0.1', '192.168.1.42'], now), false);

        const regenerated = await ensureLocalCerts({
            certDir,
            lanAddresses: ['192.168.1.42'],
            now,
        });
        assert.ok(regenerated);
        assert.notEqual(regenerated.cert, pems.cert);
        assert.equal(isCertValidForIps(regenerated.cert, ['127.0.0.1', '192.168.1.42'], now), true);

        const x509 = new crypto.X509Certificate(regenerated.cert);
        assert.ok(Date.parse(x509.validTo) - now.getTime() > 365 * 24 * 60 * 60 * 1000);
    });

    it('regenerates cert cleanly when cert.pem is corrupt or truncated', async () => {
        const certDir = makeTempDir('saledge-certs-corrupt-');
        tempDirs.push(certDir);

        fs.writeFileSync(path.join(certDir, 'cert.pem'), '-----BEGIN CERTIFICATE-----\nTRUNCATED', 'utf8');
        fs.writeFileSync(path.join(certDir, 'key.pem'), '-----BEGIN PRIVATE KEY-----\nTRUNCATED', 'utf8');

        assert.equal(isCertValidForIps('not-a-pem', ['127.0.0.1']), false);

        const regenerated = await ensureLocalCerts({ certDir, lanAddresses: ['10.0.0.15'] });
        assert.ok(regenerated);
        assert.equal(isCertValidForIps(regenerated.cert, ['127.0.0.1', '10.0.0.15']), true);
    });

    it('regenerates when key.pem belongs to another certificate', async () => {
        const certDir = makeTempDir('saledge-certs-mismatch-');
        const otherDir = makeTempDir('saledge-certs-other-');
        tempDirs.push(certDir, otherDir);
        const lanAddresses = ['192.168.1.42'];
        const first = await ensureLocalCerts({ certDir, lanAddresses });
        const other = await ensureLocalCerts({ certDir: otherDir, lanAddresses });
        fs.writeFileSync(path.join(certDir, 'key.pem'), other!.key, 'utf8');

        const repaired = await ensureLocalCerts({ certDir, lanAddresses });
        assert.notEqual(repaired!.cert, first!.cert);
        assert.ok(new crypto.X509Certificate(repaired!.cert).checkPrivateKey(crypto.createPrivateKey(repaired!.key)));
    });

    it('returns null when BSMS_HTTPS is false', async () => {
        const certDir = makeTempDir('saledge-certs-disabled-');
        tempDirs.push(certDir);
        process.env.BSMS_HTTPS = 'false';

        const result = await ensureLocalCerts({ certDir, lanAddresses: ['192.168.1.42'] });
        assert.equal(result, null);
    });
});

describe('getLanAddresses interface filtering and prioritization', () => {
    it('excludes virtual, container, and VPN adapters while keeping physical LAN adapters', () => {
        const nets: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
            lo: [makeNetInfo('127.0.0.1', { internal: true })],
            docker0: [makeNetInfo('172.17.0.1')],
            veth3a4b5c: [makeNetInfo('172.18.0.2')],
            'br-0123456789ab': [makeNetInfo('172.19.0.1')],
            virbr0: [makeNetInfo('192.168.122.1')],
            vmnet8: [makeNetInfo('192.168.145.1')],
            vboxnet0: [makeNetInfo('192.168.56.1')],
            utun3: [makeNetInfo('100.64.0.5')],
            tun0: [makeNetInfo('10.8.0.2')],
            tap0: [makeNetInfo('10.9.0.2')],
            tailscale0: [makeNetInfo('100.100.10.20')],
            wg0: [makeNetInfo('10.66.66.2')],
            wsl0: [makeNetInfo('172.24.16.1')],
            'vEthernet (WSL)': [makeNetInfo('172.28.128.1')],
            en0: [
                makeNetInfo('fe80::1', { family: 'IPv6' }),
                makeNetInfo('169.254.12.34'),
                makeNetInfo('192.168.1.50'),
            ],
        };

        assert.deepEqual(getLanAddresses(nets), ['192.168.1.50']);
    });

    it('prioritizes RFC 1918 addresses on common Wi-Fi and Ethernet adapters first', () => {
        const nets: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
            custom0: [makeNetInfo('203.0.113.10')],
            en1: [makeNetInfo('198.51.100.20')],
            usb0: [makeNetInfo('172.20.10.2')],
            'Wi-Fi': [makeNetInfo('192.168.1.77')],
            eth0: [makeNetInfo('10.0.0.12')],
        };

        assert.deepEqual(getLanAddresses(nets), [
            '192.168.1.77',
            '10.0.0.12',
            '172.20.10.2',
            '198.51.100.20',
            '203.0.113.10',
        ]);
    });

    it('falls back to unfiltered non-internal IPv4 addresses when all adapters are virtual', () => {
        const nets: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
            lo: [makeNetInfo('127.0.0.1', { internal: true })],
            docker0: [makeNetInfo('172.17.0.1')],
            utun0: [makeNetInfo('100.64.0.9')],
            'br-custom': [makeNetInfo('169.254.1.2'), makeNetInfo('192.168.200.1')],
        };

        assert.deepEqual(getLanAddresses(nets), ['172.17.0.1', '192.168.200.1', '100.64.0.9']);
    });
});

describe('dev-mode httpsAvailable resolution and devRuntime', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses serverUsesHttps when serving the built frontend', () => {
        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: true,
            serverUsesHttps: true,
            runtime: { frontendHttps: false },
            env: { TAURI_DEV_HOST: '192.168.1.5', BSMS_HTTPS: 'false' },
        }), true);

        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: true,
            serverUsesHttps: false,
            runtime: { frontendHttps: true },
            env: {},
        }), false);
    });

    it('prefers runtime.frontendHttps in dev mode when present', () => {
        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: false,
            serverUsesHttps: false,
            runtime: { frontendHttps: false },
            env: {},
        }), false);

        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: false,
            serverUsesHttps: false,
            runtime: { frontendHttps: true },
            env: { TAURI_DEV_HOST: '192.168.1.5', BSMS_HTTPS: 'false' },
        }), true);
    });

    it('falls back to TAURI_DEV_HOST and BSMS_HTTPS env vars in dev mode when runtime lacks frontendHttps', () => {
        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: false,
            serverUsesHttps: false,
            runtime: null,
            env: {},
        }), true);

        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: false,
            serverUsesHttps: false,
            runtime: {},
            env: { TAURI_DEV_HOST: '192.168.1.5' },
        }), false);

        assert.equal(resolveHttpsAvailable({
            isServingBuiltFrontend: false,
            serverUsesHttps: false,
            runtime: null,
            env: { BSMS_HTTPS: 'false' },
        }), false);
    });

    it('persists frontendHttps across patchDevRuntime and writeDevRuntime', () => {
        const dir = makeTempDir('saledge-runtime-');
        tempDirs.push(dir);
        const runtimeFile = path.join(dir, 'runtime.json');

        // Vite writes before API server starts
        patchDevRuntime({ frontendPort: 3000, frontendHttps: false }, runtimeFile);
        assert.equal(readDevRuntime(runtimeFile)?.frontendHttps, false);
        assert.equal(readDevRuntime(runtimeFile)?.frontendPort, 3000);

        // API server subsequently writes apiPort and preserves frontendHttps
        writeDevRuntime({ apiPort: 3001 }, runtimeFile);
        const afterApi = readDevRuntime(runtimeFile);
        assert.equal(afterApi?.apiPort, 3001);
        assert.equal(afterApi?.frontendPort, 3000);
        assert.equal(afterApi?.frontendHttps, false);

        // Vite updates frontendHttps to true
        patchDevRuntime({ frontendPort: 3002, frontendHttps: true }, runtimeFile);
        const afterVite = readDevRuntime(runtimeFile);
        assert.equal(afterVite?.apiPort, 3001);
        assert.equal(afterVite?.frontendPort, 3002);
        assert.equal(afterVite?.frontendHttps, true);
    });
});

describe('GET /api/network-info', () => {
    async function networkInfo(options: Parameters<typeof startTestApp>[0]) {
        const app = await startTestApp(options);
        try {
            const { token } = await app.login('admin', 'admin123');
            return (await app.request('/api/network-info', { token })).json;
        } finally {
            await app.close();
        }
    }

    it('offers LAN hosts for pairing over HTTPS and in dev mode, but not on a loopback-only server', async () => {
        const https = await networkInfo({
            isDevMode: false, serveFrontend: true, getServerUsesHttps: () => true, getBindHost: () => '0.0.0.0',
        });
        assert.deepEqual(https.lanHosts, getLanAddresses());
        assert.equal(https.loopbackOnly, false);
        assert.equal(https.protocol, 'https');

        const dev = await networkInfo({ isDevMode: true, getBindHost: () => '127.0.0.1' });
        assert.deepEqual(dev.lanHosts, getLanAddresses());

        const desktop = await networkInfo({ isDevMode: false, serveFrontend: true, getBindHost: () => '127.0.0.1' });
        assert.deepEqual(desktop.lanHosts, []);
        assert.equal(desktop.loopbackOnly, true);
    });
});
