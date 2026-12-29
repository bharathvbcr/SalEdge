import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Isolate DATABASE_PATH before dynamically importing server modules so
// server/db.ts never points at the developer's real data/ directory.
const TMP_DB = path.join(os.tmpdir(), `saledge-allowlist-test-${process.pid}.sqlite`);
process.env.DATABASE_PATH = TMP_DB;

const { ALLOWED_KEYS } = await import('../server/routes/data.ts');

const CLIENT_CONTEXT_FILES = [
    'context/AppDataContext.tsx',
    'context/MasterDataContext.tsx',
    'context/ConfigContext.tsx',
    'context/NotificationContext.tsx',
] as const;

function extractUseApiStorageKeys(filePath: string): string[] {
    const source = fs.readFileSync(filePath, 'utf8');
    const regex = /\buseApiStorage(?:<[^>]+>)?\(\s*['"]([^'"]+)['"]/g;
    const keys: string[] = [];
    for (const match of source.matchAll(regex)) {
        if (match[1]) keys.push(match[1]);
    }
    return keys;
}

describe('server data ALLOWED_KEYS parity with client useApiStorage hooks', () => {
    it('includes dailyCloses, monthlyCloses, and yearlyCloses', () => {
        for (const key of ['dailyCloses', 'monthlyCloses', 'yearlyCloses']) {
            assert.ok(ALLOWED_KEYS.has(key), `ALLOWED_KEYS must include ${key}`);
        }
    });

    it('matches every useApiStorage key declared across client context providers', () => {
        const clientKeys = new Set<string>();

        for (const relPath of CLIENT_CONTEXT_FILES) {
            const keys = extractUseApiStorageKeys(relPath);
            assert.ok(keys.length > 0, `Expected at least one useApiStorage key in ${relPath}`);
            for (const key of keys) {
                clientKeys.add(key);
            }
        }

        const missingFromServer = [...clientKeys].filter(k => !ALLOWED_KEYS.has(k)).sort();
        const extraOnServer = [...ALLOWED_KEYS].filter(k => !clientKeys.has(k)).sort();

        assert.deepEqual(
            missingFromServer,
            [],
            `Client useApiStorage keys missing from server ALLOWED_KEYS: ${missingFromServer.join(', ')}`,
        );
        assert.deepEqual(
            extraOnServer,
            [],
            `Server ALLOWED_KEYS entries not used by any client useApiStorage hook: ${extraOnServer.join(', ')}`,
        );
    });
});
