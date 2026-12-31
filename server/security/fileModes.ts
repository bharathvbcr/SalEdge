import fs from 'fs';

export function ensureSecureDir(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    }
    try {
        fs.chmodSync(dirPath, 0o700);
    } catch { /* best-effort on non-POSIX filesystems */ }
}

export function ensureSecureFile(filePath: string): void {
    try {
        if (fs.existsSync(filePath)) {
            fs.chmodSync(filePath, 0o600);
        }
    } catch { /* best-effort on non-POSIX filesystems */ }
}
