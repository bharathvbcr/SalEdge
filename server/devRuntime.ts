import fs from 'fs';
import path from 'path';
import { PREFERRED_FRONTEND_PORT } from './portUtils.js';

export interface DevRuntime {
    apiPort: number;
    frontendPort?: number;
    frontendHttps?: boolean;
    updatedAt: string;
}

const RUNTIME_DIR = path.resolve(process.cwd(), '.bsms-dev');
const RUNTIME_FILE = path.join(RUNTIME_DIR, 'runtime.json');

export function readDevRuntime(runtimeFile: string = RUNTIME_FILE): DevRuntime | null {
    try {
        return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as DevRuntime;
    } catch {
        return null;
    }
}

export function writeDevRuntime(
    partial: Partial<DevRuntime> & Pick<DevRuntime, 'apiPort'>,
    runtimeFile: string = RUNTIME_FILE,
): DevRuntime {
    const existing = readDevRuntime(runtimeFile);
    const next: DevRuntime = {
        apiPort: partial.apiPort,
        frontendPort: partial.frontendPort ?? existing?.frontendPort,
        frontendHttps: partial.frontendHttps ?? existing?.frontendHttps,
        updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
    fs.writeFileSync(runtimeFile, JSON.stringify(next, null, 2));
    return next;
}

export function patchDevRuntime(
    partial: Partial<DevRuntime>,
    runtimeFile: string = RUNTIME_FILE,
): DevRuntime | null {
    const existing = readDevRuntime(runtimeFile);
    if (existing?.apiPort !== undefined || partial.apiPort !== undefined) {
        return writeDevRuntime({
            apiPort: partial.apiPort ?? existing!.apiPort,
            frontendPort: partial.frontendPort ?? existing?.frontendPort,
            frontendHttps: partial.frontendHttps ?? existing?.frontendHttps,
        }, runtimeFile);
    }
    // Vite may listen before the API seeds runtime — persist frontend metadata only.
    const frontendPort = partial.frontendPort ?? existing?.frontendPort;
    const frontendHttps = partial.frontendHttps ?? existing?.frontendHttps;
    if (frontendPort === undefined && frontendHttps === undefined) return null;
    fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
    fs.writeFileSync(runtimeFile, JSON.stringify({
        ...(frontendPort !== undefined ? { frontendPort } : {}),
        ...(frontendHttps !== undefined ? { frontendHttps } : {}),
        updatedAt: new Date().toISOString(),
    }, null, 2));
    return null;
}

export function getDevFrontendPort(fallback = PREFERRED_FRONTEND_PORT): number {
    return readDevRuntime()?.frontendPort ?? fallback;
}

export interface ResolveHttpsAvailableOptions {
    isServingBuiltFrontend: boolean;
    serverUsesHttps: boolean;
    runtime?: Pick<DevRuntime, 'frontendHttps'> | null;
    env?: NodeJS.ProcessEnv;
}

export function resolveHttpsAvailable({
    isServingBuiltFrontend,
    serverUsesHttps,
    runtime = readDevRuntime(),
    env = process.env,
}: ResolveHttpsAvailableOptions): boolean {
    if (isServingBuiltFrontend) {
        return serverUsesHttps;
    }
    if (typeof runtime?.frontendHttps === 'boolean') {
        return runtime.frontendHttps;
    }
    return !env.TAURI_DEV_HOST && env.BSMS_HTTPS !== 'false';
}
