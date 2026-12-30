export interface PlatformSpec {
  artifactDir: string;
  requiredExtensions: string[];
  allowedExtensions: string[];
}

export type ReleaseTarget =
  | 'aarch64-apple-darwin'
  | 'x86_64-apple-darwin'
  | 'x86_64-pc-windows-msvc'
  | 'x86_64-unknown-linux-gnu';

export const PLATFORM_SPECS: Record<ReleaseTarget, PlatformSpec>;

export function parseCargoPackageVersion(cargoTomlContent: string): string;

export interface VerifyVersionsOptions {
  rootDir?: string;
  releaseTag?: string;
  eventName?: string;
}

export interface VerifyVersionsResult {
  version: string;
  releaseTag: string | null;
}

export function verifyVersions(options?: VerifyVersionsOptions): VerifyVersionsResult;

export function sha256File(filePath: string): string;

export function parseArtifactPathsInput(raw?: string): string[];

export interface StageArtifactsOptions {
  target?: string;
  outDir?: string;
  rootDir?: string;
  artifactPathsRaw?: string;
}

export interface StagedFile {
  name: string;
  sha256: string;
  size: number;
}

export interface StageArtifactsResult {
  target: string;
  checksumFile: string;
  files: StagedFile[];
}

export function stageArtifacts(options?: StageArtifactsOptions): StageArtifactsResult;

export interface ChecksumEntry {
  hash: string;
  filename: string;
}

export function parseChecksumLines(content: string, sourceLabel: string): ChecksumEntry[];

export interface VerifyArtifactsOptions {
  inDir?: string;
  outDir?: string;
}

export interface VerifyArtifactsResult {
  totalInstallers: number;
  perPlatformCounts: Record<string, number>;
  checksumFile: string;
}

export function verifyArtifacts(options?: VerifyArtifactsOptions): VerifyArtifactsResult;
