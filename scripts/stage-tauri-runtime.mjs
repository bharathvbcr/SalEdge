#!/usr/bin/env node
/**
 * Stages an isolated runtime node_modules directory for Tauri desktop bundles.
 *
 * The server bundle (dist-server/index.cjs) inlines all pure-JS runtime
 * dependencies and leaves only `better-sqlite3` external. Instead of copying
 * the entire root node_modules tree (16,000+ files, ~240 MB) into the desktop
 * installer, this script populates dist-tauri-runtime/node_modules with only
 * `better-sqlite3` (including its Node 22 rebuilt native addon) and its
 * runtime loader packages (`bindings` and `file-uri-to-path`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stageRoot = path.join(repoRoot, 'dist-tauri-runtime');
const stageNodeModules = path.join(stageRoot, 'node_modules');

function resolvePackageDir(fromFile, packageName) {
    const req = createRequire(fromFile);
    const pkgJsonPath = req.resolve(`${packageName}/package.json`);
    return path.dirname(pkgJsonPath);
}

function copyEntry(srcRoot, destRoot, relPath, { optional = false } = {}) {
    const src = path.join(srcRoot, relPath);
    if (!fs.existsSync(src)) {
        if (optional) return;
        throw new Error(`Required runtime file not found: ${src}`);
    }
    const dest = path.join(destRoot, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, dereference: true });
}

function measureDir(dir) {
    let files = 0;
    let bytes = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const sub = measureDir(full);
            files += sub.files;
            bytes += sub.bytes;
        } else if (entry.isFile()) {
            files += 1;
            bytes += fs.statSync(full).size;
        }
    }
    return { files, bytes };
}

const betterSqliteDir = resolvePackageDir(path.join(repoRoot, 'package.json'), 'better-sqlite3');
const bindingsDir = resolvePackageDir(path.join(betterSqliteDir, 'package.json'), 'bindings');
const fileUriToPathDir = resolvePackageDir(path.join(bindingsDir, 'package.json'), 'file-uri-to-path');

const nativeAddon = path.join(betterSqliteDir, 'build', 'Release', 'better_sqlite3.node');
if (!fs.existsSync(nativeAddon)) {
    console.error(
        `Missing compiled better-sqlite3 native addon at ${nativeAddon}.\n` +
        'Run `npm rebuild better-sqlite3` with Node 22 before staging the desktop runtime.'
    );
    process.exit(1);
}

// Recreate cleanly on every build so stale binaries or packages never ship.
fs.rmSync(stageRoot, { recursive: true, force: true });
fs.mkdirSync(stageNodeModules, { recursive: true });

// 1. better-sqlite3: JS entrypoints + compiled native addon (no C/C++ sources in deps/ or src/)
const stagedBetterSqlite = path.join(stageNodeModules, 'better-sqlite3');
copyEntry(betterSqliteDir, stagedBetterSqlite, 'package.json');
copyEntry(betterSqliteDir, stagedBetterSqlite, 'LICENSE', { optional: true });
copyEntry(betterSqliteDir, stagedBetterSqlite, 'lib');
copyEntry(betterSqliteDir, stagedBetterSqlite, path.join('build', 'Release', 'better_sqlite3.node'));

// 2. bindings: native addon locator used by better-sqlite3
const stagedBindings = path.join(stageNodeModules, 'bindings');
copyEntry(bindingsDir, stagedBindings, 'package.json');
copyEntry(bindingsDir, stagedBindings, 'bindings.js');
copyEntry(bindingsDir, stagedBindings, 'LICENSE.md', { optional: true });

// 3. file-uri-to-path: required by bindings
const stagedFileUriToPath = path.join(stageNodeModules, 'file-uri-to-path');
copyEntry(fileUriToPathDir, stagedFileUriToPath, 'package.json');
copyEntry(fileUriToPathDir, stagedFileUriToPath, 'index.js');
copyEntry(fileUriToPathDir, stagedFileUriToPath, 'LICENSE', { optional: true });

const stats = measureDir(stageNodeModules);
const sizeMb = (stats.bytes / (1024 * 1024)).toFixed(2);
console.log(
    `Staged Tauri runtime: ${stats.files} files (${sizeMb} MB) -> ${path.relative(repoRoot, stageNodeModules)}`
);
