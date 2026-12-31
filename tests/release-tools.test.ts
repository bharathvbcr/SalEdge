import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCargoPackageVersion,
  verifyVersions,
  stageArtifacts,
  verifyArtifacts,
  sha256File,
} from '../scripts/release-tools.mjs';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeManifests(dir: string, { pkg, tauri, cargo }: { pkg: string; tauri: string; cargo: string }): void {
  fs.mkdirSync(path.join(dir, 'src-tauri'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'saledge', version: pkg }));
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ productName: 'SalEdge', version: tauri })
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.toml'),
    `[package]\nname = "saledge-desktop"\nversion = "${cargo}"\nedition = "2021"\n\n[dependencies]\ntauri = { version = "2.11.3" }\n`
  );
}

describe('release-tools', () => {
  describe('parseCargoPackageVersion', () => {
    it('extracts [package].version and ignores dependency versions', () => {
      const toml = `[package]\nname = "app"\nversion = "1.2.3"\n\n[dependencies]\nserde = { version = "9.9.9" }\n`;
      assert.equal(parseCargoPackageVersion(toml), '1.2.3');
    });

    it('throws when [package].version is missing', () => {
      assert.throws(() => parseCargoPackageVersion('[dependencies]\nserde = "1.0"\n'));
    });
  });

  describe('verifyVersions', () => {
    it('passes when all three manifests and release tag match', () => {
      const dir = makeTempDir('saledge-ver-ok-');
      try {
        writeManifests(dir, { pkg: '0.2.3', tauri: '0.2.3', cargo: '0.2.3' });
        const res = verifyVersions({ rootDir: dir, releaseTag: 'v0.2.3', eventName: 'push' });
        assert.deepEqual(res, { version: '0.2.3', releaseTag: 'v0.2.3' });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('passes on pull_request without requiring a v* tag', () => {
      const dir = makeTempDir('saledge-ver-pr-');
      try {
        writeManifests(dir, { pkg: '0.2.3', tauri: '0.2.3', cargo: '0.2.3' });
        const res = verifyVersions({ rootDir: dir, releaseTag: '4/merge', eventName: 'pull_request' });
        assert.deepEqual(res, { version: '0.2.3', releaseTag: null });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails when package.json version differs from tauri.conf.json or Cargo.toml', () => {
      const dir = makeTempDir('saledge-ver-mismatch-');
      try {
        writeManifests(dir, { pkg: '0.2.4', tauri: '0.2.3', cargo: '0.2.3' });
        assert.throws(
          () => verifyVersions({ rootDir: dir, releaseTag: 'v0.2.3', eventName: 'push' }),
          /Manifest version mismatch/
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails when Cargo.toml version differs even on pull_request', () => {
      const dir = makeTempDir('saledge-ver-cargo-');
      try {
        writeManifests(dir, { pkg: '0.2.3', tauri: '0.2.3', cargo: '0.2.2' });
        assert.throws(
          () => verifyVersions({ rootDir: dir, releaseTag: '4/merge', eventName: 'pull_request' }),
          /Manifest version mismatch/
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails when release tag does not match manifest version', () => {
      const dir = makeTempDir('saledge-ver-tag-');
      try {
        writeManifests(dir, { pkg: '0.2.3', tauri: '0.2.3', cargo: '0.2.3' });
        assert.throws(
          () => verifyVersions({ rootDir: dir, releaseTag: 'v0.2.4', eventName: 'push' }),
          /does not match manifests/
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('stageArtifacts & verifyArtifacts', () => {
    it('stages all 4 platforms and verifies checksums and combined SHA256SUMS.txt', () => {
      const work = makeTempDir('saledge-artifacts-');
      try {
        const rawDir = path.join(work, 'raw');
        const downloadedDir = path.join(work, 'downloaded');
        const bundleDir = path.join(work, 'release-bundle');
        fs.mkdirSync(rawDir, { recursive: true });

        const platformFiles = {
          'aarch64-apple-darwin': ['SalEdge_0.2.3_aarch64.dmg'],
          'x86_64-apple-darwin': ['SalEdge_0.2.3_x64.dmg'],
          'x86_64-pc-windows-msvc': ['SalEdge_0.2.3_x64_en-US.msi', 'SalEdge_0.2.3_x64-setup.exe'],
          'x86_64-unknown-linux-gnu': [
            'SalEdge_0.2.3_amd64.deb',
            'SalEdge-0.2.3-1.x86_64.rpm',
            'SalEdge_0.2.3_amd64.AppImage',
          ],
        };

        for (const [target, filenames] of Object.entries(platformFiles)) {
          const paths = filenames.map((name) => {
            const p = path.join(rawDir, name);
            fs.writeFileSync(p, `binary-content-for-${name}`);
            return p;
          });
          const stageOut = path.join(downloadedDir, `release-${target}`);
          const staged = stageArtifacts({
            target,
            outDir: stageOut,
            artifactPathsRaw: JSON.stringify(paths),
          });
          assert.equal(staged.files.length, filenames.length);
          assert.ok(fs.existsSync(path.join(stageOut, `SHA256SUMS-${target}.txt`)));
        }

        const verified = verifyArtifacts({ inDir: downloadedDir, outDir: bundleDir });
        assert.equal(verified.totalInstallers, 7);
        assert.ok(fs.existsSync(path.join(bundleDir, 'SHA256SUMS.txt')));

        const combinedLines = fs
          .readFileSync(path.join(bundleDir, 'SHA256SUMS.txt'), 'utf8')
          .trim()
          .split('\n');
        assert.equal(combinedLines.length, 7);
        for (const line of combinedLines) {
          const [hash, name] = line.split('  ');
          assert.equal(sha256File(path.join(bundleDir, name)), hash);
        }
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    });

    it('rejects staging when a required installer extension is missing', () => {
      const work = makeTempDir('saledge-missing-ext-');
      try {
        const msiPath = path.join(work, 'SalEdge_0.2.3_x64_en-US.msi');
        fs.writeFileSync(msiPath, 'msi-bytes');
        assert.throws(
          () =>
            stageArtifacts({
              target: 'x86_64-pc-windows-msvc',
              outDir: path.join(work, 'out'),
              artifactPathsRaw: JSON.stringify([msiPath]),
            }),
          /Missing required "\.exe" installer/
        );
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    });

    it('rejects verification if a checksum is tampered with', () => {
      const work = makeTempDir('saledge-tamper-');
      try {
        const rawDir = path.join(work, 'raw');
        const downloadedDir = path.join(work, 'downloaded');
        fs.mkdirSync(rawDir, { recursive: true });

        const platformFiles = {
          'aarch64-apple-darwin': ['SalEdge_0.2.3_aarch64.dmg'],
          'x86_64-apple-darwin': ['SalEdge_0.2.3_x64.dmg'],
          'x86_64-pc-windows-msvc': ['SalEdge_0.2.3_x64_en-US.msi', 'SalEdge_0.2.3_x64-setup.exe'],
          'x86_64-unknown-linux-gnu': [
            'SalEdge_0.2.3_amd64.deb',
            'SalEdge-0.2.3-1.x86_64.rpm',
            'SalEdge_0.2.3_amd64.AppImage',
          ],
        };

        for (const [target, filenames] of Object.entries(platformFiles)) {
          const paths = filenames.map((name) => {
            const p = path.join(rawDir, name);
            fs.writeFileSync(p, `content-${name}`);
            return p;
          });
          stageArtifacts({
            target,
            outDir: path.join(downloadedDir, `release-${target}`),
            artifactPathsRaw: JSON.stringify(paths),
          });
        }

        // Tamper with one file after staging
        fs.writeFileSync(
          path.join(downloadedDir, 'release-aarch64-apple-darwin', 'SalEdge_0.2.3_aarch64.dmg'),
          'tampered-bytes'
        );

        assert.throws(
          () => verifyArtifacts({ inDir: downloadedDir, outDir: path.join(work, 'out') }),
          /SHA-256 mismatch/
        );
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    });

    it('rejects verification if one platform artifact bundle is missing', () => {
      const work = makeTempDir('saledge-missing-plat-');
      try {
        const downloadedDir = path.join(work, 'downloaded');
        fs.mkdirSync(downloadedDir, { recursive: true });
        assert.throws(
          () => verifyArtifacts({ inDir: downloadedDir, outDir: path.join(work, 'out') }),
          /Missing platform artifact directory: release-aarch64-apple-darwin/
        );
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    });
  });

  describe('workflow governance invariants', () => {
    it('enforces least-privilege permissions, preflight, build-only tauri-action@v1, and environment gate in release.yml', () => {
      const releaseYml = fs
        .readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8')
        .replace(/^\s*#.*$/gm, '');
      assert.match(releaseYml, /^permissions:\s*\n\s+contents:\s+read/m);
      assert.match(releaseYml, /pull_request:\s*\n\s+paths:\s*\n\s+-\s+'\.github\/workflows\/release\.yml'/m);
      assert.match(releaseYml, /tauri-apps\/tauri-action@v1/);
      assert.doesNotMatch(releaseYml, /tauri-apps\/tauri-action@v0/);
      assert.doesNotMatch(releaseYml, /bun run build:desktop/);
      assert.doesNotMatch(releaseYml, /releaseDraft:\s*false/);
      assert.match(releaseYml, /environment:\s+production-release/);
      assert.match(releaseYml, /if:\s+github\.event_name != 'pull_request'/);
      // Only publish-release has contents: write
      const writeMatches = releaseYml.match(/contents:\s+write/g) ?? [];
      assert.equal(writeMatches.length, 1);
    });

    it('enables cargo fmt --check in ci.yml', () => {
      const ciYml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
      assert.match(ciYml, /cargo fmt --manifest-path src-tauri\/Cargo\.toml --check/);
    });
  });
});
