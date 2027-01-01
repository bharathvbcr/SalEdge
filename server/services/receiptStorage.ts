import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ExpenseReceiptAttachment, ExpenseReceiptMimeType } from '../../types.js';
import type { WorkspaceId } from '../db.js';
import { ensureSecureDir, ensureSecureFile } from '../security/fileModes.js';

export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024; // 5 MB strict per-file limit

const MIME_TO_EXT: Record<ExpenseReceiptMimeType, 'jpg' | 'png' | 'pdf'> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'application/pdf': 'pdf',
};

const EXT_TO_MIME: Record<string, ExpenseReceiptMimeType> = {
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.pdf': 'application/pdf',
};

const SAFE_RECEIPT_ID_RE = /^rcpt_[0-9]+_[a-f0-9]{12}\.(jpg|png|pdf)$/;

export class ReceiptStorageError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(message: string, status: number, code: string) {
        super(message);
        this.name = 'ReceiptStorageError';
        this.status = status;
        this.code = code;
    }
}

export function isAllowedReceiptMime(mimeType: string): mimeType is ExpenseReceiptMimeType {
    return mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'application/pdf';
}

export function verifyReceiptMagicBytes(buffer: Buffer, mimeType: ExpenseReceiptMimeType): boolean {
    if (mimeType === 'image/jpeg') {
        return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (mimeType === 'image/png') {
        return (
            buffer.length >= 8
            && buffer[0] === 0x89
            && buffer[1] === 0x50
            && buffer[2] === 0x4e
            && buffer[3] === 0x47
            && buffer[4] === 0x0d
            && buffer[5] === 0x0a
            && buffer[6] === 0x1a
            && buffer[7] === 0x0a
        );
    }
    return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

export function sanitizeReceiptFilename(rawName: string, mimeType: ExpenseReceiptMimeType): string {
    const ext = MIME_TO_EXT[mimeType];
    const base = path.basename(String(rawName || '').replace(/\\/g, '/'));
    const stemRaw = base.replace(/\.[^.]+$/, '');
    const stem = stemRaw
        .replace(/[^A-Za-z0-9._ -]/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^\.+/, '')
        .trim()
        .slice(0, 80);
    return `${stem || 'receipt'}.${ext}`;
}

export function getReceiptsRootDir(dataDir: string): string {
    return path.join(dataDir, 'receipts');
}

export function getWorkspaceReceiptsDir(dataDir: string, workspace: WorkspaceId): string {
    return path.join(getReceiptsRootDir(dataDir), workspace);
}

export function resolveReceiptFilePath(dataDir: string, workspace: WorkspaceId, receiptId: string): string | null {
    if (typeof receiptId !== 'string' || !SAFE_RECEIPT_ID_RE.test(receiptId)) {
        return null;
    }
    const baseDir = path.resolve(getWorkspaceReceiptsDir(dataDir, workspace));
    const resolved = path.resolve(baseDir, receiptId);
    if (!resolved.startsWith(baseDir + path.sep)) {
        return null;
    }
    return resolved;
}

export function saveReceiptFile(
    dataDir: string,
    workspace: WorkspaceId,
    input: { filename: string; mimeType: string; buffer: Buffer }
): ExpenseReceiptAttachment {
    const mime = String(input.mimeType || '').trim().toLowerCase();
    if (!isAllowedReceiptMime(mime)) {
        throw new ReceiptStorageError(
            'Unsupported receipt file type. Only JPEG, PNG, and PDF files are allowed.',
            400,
            'invalid_mime_type'
        );
    }
    const buf = input.buffer;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new ReceiptStorageError('Receipt file is empty.', 400, 'empty_file');
    }
    if (buf.length > MAX_RECEIPT_BYTES) {
        throw new ReceiptStorageError(
            `Receipt file exceeds the ${Math.round(MAX_RECEIPT_BYTES / (1024 * 1024))} MB limit.`,
            413,
            'file_too_large'
        );
    }
    if (!verifyReceiptMagicBytes(buf, mime)) {
        throw new ReceiptStorageError(
            'File contents do not match the declared file type.',
            400,
            'invalid_file_signature'
        );
    }

    const dir = getWorkspaceReceiptsDir(dataDir, workspace);
    ensureSecureDir(getReceiptsRootDir(dataDir));
    ensureSecureDir(dir);

    const ext = MIME_TO_EXT[mime];
    const id = `rcpt_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const targetPath = path.join(dir, id);
    const tmpPath = path.join(dir, `.${id}.${process.pid}.tmp`);

    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    ensureSecureFile(tmpPath);
    fs.renameSync(tmpPath, targetPath);

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return {
        id,
        filename: sanitizeReceiptFilename(input.filename, mime),
        mimeType: mime,
        sizeBytes: buf.length,
        uploadedAt: new Date().toISOString(),
        sha256,
    };
}

export function readReceiptFile(
    dataDir: string,
    workspace: WorkspaceId,
    receiptId: string
): { buffer: Buffer; mimeType: ExpenseReceiptMimeType; filePath: string } | null {
    const filePath = resolveReceiptFilePath(dataDir, workspace, receiptId);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return null;
    }
    const ext = path.extname(receiptId).toLowerCase();
    const mimeType = EXT_TO_MIME[ext];
    if (!mimeType) return null;
    return {
        buffer: fs.readFileSync(filePath),
        mimeType,
        filePath,
    };
}

export function receiptFileExists(dataDir: string, workspace: WorkspaceId, receiptId: string): boolean {
    const filePath = resolveReceiptFilePath(dataDir, workspace, receiptId);
    return Boolean(filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile());
}

export function deleteReceiptFile(dataDir: string, workspace: WorkspaceId, receiptId: string): boolean {
    const filePath = resolveReceiptFilePath(dataDir, workspace, receiptId);
    if (!filePath) {
        throw new ReceiptStorageError('Invalid receipt ID.', 400, 'invalid_receipt_id');
    }
    if (!fs.existsSync(filePath)) {
        return false;
    }
    fs.unlinkSync(filePath);
    return true;
}
