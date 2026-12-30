import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

describe('packaged desktop runtime', () => {
    it('stages only better-sqlite3 and its minimal runtime loaders', () => {
        const stagedNodeModules = path.resolve('dist-tauri-runtime', 'node_modules');
        assert.ok(
            fs.existsSync(stagedNodeModules),
            'dist-tauri-runtime/node_modules not found — run `bun run stage:tauri-runtime` before tests'
        );

        const entries = fs.readdirSync(stagedNodeModules).sort();
        assert.deepEqual(entries, ['better-sqlite3', 'bindings', 'file-uri-to-path']);

        for (const forbidden of [
            '@tauri-apps',
            'vite',
            'typescript',
            'esbuild',
            'tailwindcss',
            'jspdf',
            'react-dom',
            'recharts',
            'core-js',
            'express',
        ]) {
            assert.ok(
                !fs.existsSync(path.join(stagedNodeModules, forbidden)),
                `Forbidden package found in staged runtime: ${forbidden}`
            );
        }

        assert.ok(
            fs.existsSync(path.join(stagedNodeModules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')),
            'Compiled better_sqlite3.node binary must be staged'
        );
        assert.ok(
            !fs.existsSync(path.join(stagedNodeModules, 'better-sqlite3', 'deps')),
            'C source tree better-sqlite3/deps should not be staged'
        );
    });

    it('boots dist-server/index.cjs in an isolated directory with only staged node_modules', () => {
        execFileSync(process.execPath, ['scripts/verify-packaged-runtime.mjs'], {
            stdio: 'inherit',
        });
    });
});
