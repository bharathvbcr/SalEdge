import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildDiagnosticsBundle,
    sanitizeDiagnosticsValue,
    sanitizeString,
} from '../utils/diagnostics.ts';
import {
    configureOutboxForTesting,
    enqueueOutboxWrite,
    MemoryOutboxAdapter,
} from '../utils/offlineOutbox.ts';

describe('diagnostics sanitization and bundle builder', () => {
    beforeEach(() => {
        configureOutboxForTesting({ adapter: new MemoryOutboxAdapter() });
    });

    it('strips JWTs, Bearer tokens, passwords, secrets, and raw values', () => {
        const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOjEsInJvbGUiOiJhZG1pbiJ9.signature1234567890';
        const sanitizedStr = sanitizeString(`Auth failed for Bearer ${fakeJwt} on /api/data`);
        assert.equal(sanitizedStr.includes(fakeJwt), false);
        assert.match(sanitizedStr, /Bearer \[REDACTED\]/);

        const raw = {
            token: fakeJwt,
            password: 'super-secret-password',
            apiKey: 'AIzaSySecretKey123',
            nested: {
                authorization: `Bearer ${fakeJwt}`,
                secret: 'top-secret',
                value: [{ customerName: 'Ramesh', phone: '9876543210' }],
                safeField: 'sqlite',
            },
        };

        const cleaned = sanitizeDiagnosticsValue(raw) as Record<string, unknown>;
        assert.equal(cleaned.token, '[REDACTED]');
        assert.equal(cleaned.password, '[REDACTED]');
        assert.equal(cleaned.apiKey, '[REDACTED]');
        const nested = cleaned.nested as Record<string, unknown>;
        assert.equal(nested.authorization, '[REDACTED]');
        assert.equal(nested.secret, '[REDACTED]');
        assert.equal(nested.value, '[REDACTED]');
        assert.equal(nested.safeField, 'sqlite');
    });

    it('builds diagnostics bundle with live probes and outbox metadata without leaking business records', async () => {
        await enqueueOutboxWrite({
            userId: 42,
            key: 'transactions',
            value: [
                {
                    id: 'INV-999',
                    customerName: 'Secret Customer Name',
                    customerPhone: '9999988888',
                    total: 45000,
                },
            ],
            baseVersion: 6,
            lastError: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef123456',
        });

        const fakeError = new Error('Crash with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef123456');

        const bundle = await buildDiagnosticsBundle({
            activePage: 'Support',
            userRole: 'admin',
            userId: 42,
            fetchHealth: async () => ({ status: 'ok', storage: 'sqlite', port: 3001 }),
            fetchNetworkInfo: async () => ({
                lanHosts: ['192.168.1.25'],
                apiPort: 3001,
                frontendPort: 3000,
                protocol: 'https',
                httpsAvailable: true,
            }),
            error: fakeError,
        });

        const serialized = JSON.stringify(bundle);
        assert.equal(bundle.probes.health.ok, true);
        assert.equal(bundle.probes.health.data?.storage, 'sqlite');
        assert.equal(bundle.probes.networkInfo.ok, true);
        assert.deepEqual(bundle.probes.networkInfo.data?.lanHosts, ['192.168.1.25']);
        assert.equal(bundle.outbox.pendingCount, 1);
        assert.equal(bundle.outbox.entries[0].key, 'transactions');
        assert.equal(bundle.outbox.entries[0].baseVersion, 6);

        // Must NOT contain raw business records or JWTs
        assert.equal(serialized.includes('Secret Customer Name'), false);
        assert.equal(serialized.includes('9999988888'), false);
        assert.equal(serialized.includes('INV-999'), false);
        assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);
        assert.match(bundle.errorReport?.message ?? '', /Bearer \[REDACTED\]/);
    });
});
