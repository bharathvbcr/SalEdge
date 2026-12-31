#!/usr/bin/env node
/**
 * Release pipeline helper for SalEdge desktop releases.
 *
 * Subcommands:
 *   verify-version   Verify version parity across package.json,
 *                    src-tauri/tauri.conf.json, src-tauri/Cargo.toml, and
 *                    (outside pull_request events) the release tag.
 *   stage-artifacts  Collect platform installers from tauri-action outputs (or
 *                    the Cargo bundle directory), validate expected installer
 *                    types, copy them into a clean staging directory, and
 *                    generate SHA256SUMS-<target>.txt.
 *   verify-artifacts Verify all four platform artifact bundles downloaded in
 *                    the publish job, check SHA-256 integrity and expected
 *                    file counts, assemble release-bundle/, and write the
 *                    combined SHA256SUMS.txt.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLATFORM_SPECS = {
  'aarch64-apple-darwin': {
    artifactDir: 'release-aarch64-apple-darwin',
    requiredExtensions: ['.dmg'],
    allowedExtensions: ['.dmg'],
  },
  'x86_64-apple-darwin': {
    artifactDir: 'release-x86_64-apple-darwin',
    requiredExtensions: ['.dmg'],
    allowedExtensions: ['.dmg'],
  },
  'x86_64-pc-windows-msvc': {
    artifactDir: 'release-x86_64-pc-windows-msvc',
    requiredExtensions: ['.msi', '.exe'],
    allowedExtensions: ['.msi', '.exe'],
  },
  'x86_64-unknown-linux-gnu': {
    artifactDir: 'release-x86_64-unknown-linux-gnu',
    requiredExtensions: ['.deb', '.rpm', '.AppImage'],
    allowedExtensions: ['.deb', '.rpm', '.AppImage'],
  },
};

export function parseCargoPackageVersion(cargoTomlContent) {
  const afterPackage = cargoTomlContent.split(/^\[package\]\s*$/m)[1];
  const section = afterPackage ? afterPackage.split(/^\[/m)[0] : '';
  const versionMatch = section.match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!versionMatch) {
    throw new Error('Could not parse [package].version from src-tauri/Cargo.toml');
  }
  return versionMatch[1].trim();
}

export function verifyVersions({
  rootDir = process.cwd(),
  releaseTag = process.env.RELEASE_TAG ?? '',
  eventName = process.env.EVENT_NAME ?? '',
} = {}) {
  const pkgPath = path.join(rootDir, 'package.json');
  const tauriConfPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json');
  const cargoTomlPath = path.join(rootDir, 'src-tauri', 'Cargo.toml');

  const pkgVersion = String(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? '').trim();
  const tauriVersion = String(JSON.parse(fs.readFileSync(tauriConfPath, 'utf8')).version ?? '').trim();
  const cargoVersion = parseCargoPackageVersion(fs.readFileSync(cargoTomlPath, 'utf8'));

  if (!pkgVersion || !tauriVersion || !cargoVersion) {
    throw new Error(
      `Missing version in manifests (package.json="${pkgVersion}", tauri.conf.json="${tauriVersion}", Cargo.toml="${cargoVersion}")`
    );
  }

  if (pkgVersion !== tauriVersion || pkgVersion !== cargoVersion) {
    throw new Error(
      `Manifest version mismatch: package.json=${pkgVersion}, src-tauri/tauri.conf.json=${tauriVersion}, src-tauri/Cargo.toml=${cargoVersion}`
    );
  }

  const requireTagCheck = eventName !== 'pull_request';
  if (requireTagCheck) {
    if (!releaseTag) {
      throw new Error('RELEASE_TAG is required for non-PR release runs');
    }
    if (!releaseTag.startsWith('v')) {
      throw new Error(`Release tag "${releaseTag}" must start with "v" (expected "v${pkgVersion}")`);
    }
    const tagVersion = releaseTag.slice(1);
    if (tagVersion !== pkgVersion) {
      throw new Error(
        `Release tag "${releaseTag}" (version ${tagVersion}) does not match manifests (${pkgVersion})`
      );
    }
  }

  return {
    version: pkgVersion,
    releaseTag: requireTagCheck ? releaseTag : null,
  };
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function matchesExtension(filename, extensions) {
  const lower = filename.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Never descend into macOS .app bundles
      if (entry.name.endsWith('.app')) continue;
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export function parseArtifactPathsInput(raw) {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      // Fall through to newline parsing
    }
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * @param {{ target?: string, outDir?: string, rootDir?: string, artifactPathsRaw?: string }} [options]
 */
export function stageArtifacts({
  target = '',
  outDir = '',
  rootDir = process.cwd(),
  artifactPathsRaw = process.env.ARTIFACT_PATHS ?? '',
} = {}) {
  const spec = PLATFORM_SPECS[target];
  if (!spec) {
    throw new Error(
      `Unsupported target "${target ?? '(none)'}". Expected one of: ${Object.keys(PLATFORM_SPECS).join(', ')}`
    );
  }
  if (!outDir) {
    throw new Error('--out-dir is required');
  }

  let candidates = parseArtifactPathsInput(artifactPathsRaw).filter((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  if (candidates.length === 0) {
    const bundleDirs = [
      path.join(rootDir, 'src-tauri', 'target', target, 'release', 'bundle'),
      path.join(rootDir, 'src-tauri', 'target', 'release', 'bundle'),
    ];
    for (const bundleDir of bundleDirs) {
      const found = walkFiles(bundleDir);
      if (found.length > 0) {
        candidates = found;
        break;
      }
    }
  }

  const installerFiles = candidates.filter((filePath) =>
    matchesExtension(path.basename(filePath), spec.allowedExtensions)
  );

  if (installerFiles.length === 0) {
    throw new Error(
      `No installer files found for target ${target} (allowed: ${spec.allowedExtensions.join(', ')})`
    );
  }

  for (const reqExt of spec.requiredExtensions) {
    const hasExt = installerFiles.some((filePath) =>
      matchesExtension(path.basename(filePath), [reqExt])
    );
    if (!hasExt) {
      throw new Error(
        `Missing required "${reqExt}" installer for target ${target}. Found: ${installerFiles.map((f) => path.basename(f)).join(', ')}`
      );
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const seenNames = new Set();
  const staged = [];
  for (const srcPath of installerFiles) {
    const name = path.basename(srcPath);
    if (seenNames.has(name)) {
      throw new Error(`Duplicate installer filename "${name}" for target ${target}`);
    }
    const stat = fs.statSync(srcPath);
    if (stat.size === 0) {
      throw new Error(`Installer file "${srcPath}" is empty (0 bytes)`);
    }
    seenNames.add(name);
    const destPath = path.join(outDir, name);
    fs.copyFileSync(srcPath, destPath);
    staged.push({ name, sha256: sha256File(destPath), size: stat.size });
  }

  staged.sort((a, b) => a.name.localeCompare(b.name));
  const checksumFile = `SHA256SUMS-${target}.txt`;
  const checksumContent = staged.map((item) => `${item.sha256}  ${item.name}`).join('\n') + '\n';
  fs.writeFileSync(path.join(outDir, checksumFile), checksumContent, 'utf8');

  return {
    target,
    checksumFile,
    files: staged,
  };
}

export function parseChecksumLines(content, sourceLabel) {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error(`Checksum manifest "${sourceLabel}" is empty`);
  }

  const entries = [];
  const seen = new Set();
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) {
      throw new Error(`Malformed checksum line in "${sourceLabel}": "${line}"`);
    }
    const [, hash, filename] = match;
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new Error(`Unsafe filename "${filename}" in "${sourceLabel}"`);
    }
    if (seen.has(filename)) {
      throw new Error(`Duplicate filename "${filename}" in "${sourceLabel}"`);
    }
    seen.add(filename);
    entries.push({ hash, filename });
  }
  return entries;
}

export function verifyArtifacts({ inDir, outDir } = {}) {
  if (!inDir || !outDir) {
    throw new Error('--in-dir and --out-dir are required');
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const combinedEntries = [];
  const globalNames = new Set();
  const perPlatformCounts = {};

  for (const [target, spec] of Object.entries(PLATFORM_SPECS)) {
    const platformDir = path.join(inDir, spec.artifactDir);
    if (!fs.existsSync(platformDir) || !fs.statSync(platformDir).isDirectory()) {
      throw new Error(`Missing platform artifact directory: ${spec.artifactDir}`);
    }

    const checksumFilename = `SHA256SUMS-${target}.txt`;
    const checksumPath = path.join(platformDir, checksumFilename);
    if (!fs.existsSync(checksumPath)) {
      throw new Error(`Missing checksum file "${checksumFilename}" in ${spec.artifactDir}`);
    }

    const entries = parseChecksumLines(fs.readFileSync(checksumPath, 'utf8'), checksumFilename);
    const diskFiles = fs
      .readdirSync(platformDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== checksumFilename)
      .map((entry) => entry.name)
      .sort();

    const expectedNames = entries.map((e) => e.filename).sort();
    if (
      diskFiles.length !== expectedNames.length ||
      diskFiles.some((name, idx) => name !== expectedNames[idx])
    ) {
      throw new Error(
        `Artifact file mismatch in ${spec.artifactDir}: disk=[${diskFiles.join(', ')}], manifest=[${expectedNames.join(', ')}]`
      );
    }

    for (const reqExt of spec.requiredExtensions) {
      const hasExt = expectedNames.some((name) => matchesExtension(name, [reqExt]));
      if (!hasExt) {
        throw new Error(
          `Missing required "${reqExt}" installer in ${spec.artifactDir}. Found: ${expectedNames.join(', ')}`
        );
      }
    }

    for (const { hash, filename } of entries) {
      if (!matchesExtension(filename, spec.allowedExtensions)) {
        throw new Error(`Unexpected file "${filename}" in ${spec.artifactDir}`);
      }
      const filePath = path.join(platformDir, filename);
      const stat = fs.statSync(filePath);
      if (stat.size === 0) {
        throw new Error(`Installer "${filename}" in ${spec.artifactDir} is empty`);
      }
      const actualHash = sha256File(filePath);
      if (actualHash !== hash) {
        throw new Error(
          `SHA-256 mismatch for "${filename}" in ${spec.artifactDir}: expected ${hash}, got ${actualHash}`
        );
      }
      if (globalNames.has(filename)) {
        throw new Error(`Filename collision across platform artifacts: "${filename}"`);
      }
      globalNames.add(filename);
      fs.copyFileSync(filePath, path.join(outDir, filename));
      combinedEntries.push({ hash: actualHash, filename, target });
    }

    perPlatformCounts[target] = entries.length;
  }

  combinedEntries.sort((a, b) => a.filename.localeCompare(b.filename));
  const combinedManifest =
    combinedEntries.map((item) => `${item.hash}  ${item.filename}`).join('\n') + '\n';
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), combinedManifest, 'utf8');

  return {
    totalInstallers: combinedEntries.length,
    perPlatformCounts,
    checksumFile: path.join(outDir, 'SHA256SUMS.txt'),
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for --${key}`);
      }
      opts[key] = value;
      i += 1;
    }
  }
  return opts;
}

function main(argv) {
  const [command, ...rest] = argv;
  const opts = parseArgs(rest);

  if (command === 'verify-version') {
    const result = verifyVersions({
      rootDir: opts['root-dir'] ?? process.cwd(),
      releaseTag: opts.tag ?? process.env.RELEASE_TAG ?? '',
      eventName: opts.event ?? process.env.EVENT_NAME ?? '',
    });
    console.log(
      result.releaseTag
        ? `Verified version parity: ${result.releaseTag} matches package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml (${result.version})`
        : `Verified manifest version parity across package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml (${result.version})`
    );
    return;
  }

  if (command === 'stage-artifacts') {
    const result = stageArtifacts({
      target: opts.target,
      outDir: opts['out-dir'],
      rootDir: opts['root-dir'] ?? process.cwd(),
      artifactPathsRaw: process.env.ARTIFACT_PATHS ?? '',
    });
    console.log(`Staged ${result.files.length} installer(s) for ${result.target}:`);
    for (const file of result.files) {
      console.log(`  ${file.sha256}  ${file.name} (${(file.size / 1e6).toFixed(2)} MB)`);
    }
    return;
  }

  if (command === 'verify-artifacts') {
    const result = verifyArtifacts({
      inDir: opts['in-dir'],
      outDir: opts['out-dir'],
    });
    console.log(
      `Verified ${result.totalInstallers} installer(s) across ${Object.keys(result.perPlatformCounts).length} platforms:`
    );
    for (const [target, count] of Object.entries(result.perPlatformCounts)) {
      console.log(`  ${target}: ${count} file(s)`);
    }
    console.log(`Combined checksums written to ${result.checksumFile}`);
    return;
  }

  throw new Error(
    `Unknown command "${command ?? '(none)'}". Usage: node scripts/release-tools.mjs <verify-version|stage-artifacts|verify-artifacts> [options]`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
