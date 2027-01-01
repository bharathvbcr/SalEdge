import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import {
    ReceiptStorageError,
    deleteReceiptFile,
    readReceiptFile,
    saveReceiptFile,
} from '../services/receiptStorage.js';

function decodeBase64Payload(raw: string): Buffer {
    const trimmed = raw.trim();
    // Strip optional data URI prefix (e.g. data:application/pdf;base64,...)
    const commaIdx = trimmed.indexOf(',');
    const payload = trimmed.startsWith('data:') && commaIdx !== -1
        ? trimmed.slice(commaIdx + 1)
        : trimmed;
    if (!payload || !/^[A-Za-z0-9+/=\s]+$/.test(payload)) {
        throw new ReceiptStorageError('Invalid base64 file payload.', 400, 'invalid_base64');
    }
    return Buffer.from(payload, 'base64');
}

export function createReceiptRoutes(db: DbStore = getDefaultDb()) {
    function uploadReceiptHandler(req: Request, res: Response): void {
        const body = req.body as Record<string, unknown> | undefined;
        if (!body || typeof body !== 'object') {
            res.status(400).json({ error: 'Request body is required.' });
            return;
        }
        const filename = typeof body.filename === 'string' ? body.filename : '';
        const mimeType = typeof body.mimeType === 'string' ? body.mimeType : '';
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';

        if (!mimeType || !dataBase64) {
            res.status(400).json({ error: 'mimeType and dataBase64 are required.' });
            return;
        }

        try {
            const buffer = decodeBase64Payload(dataBase64);
            const workspace = db.getActiveWorkspace();
            const receipt = saveReceiptFile(db.dataDir, workspace, {
                filename,
                mimeType,
                buffer,
            });
            db.appendAuditLog({
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'admin',
                action: 'RECEIPT_UPLOAD',
                entityType: 'ExpenseReceipt',
                entityId: receipt.id,
                details: `Uploaded expense receipt "${receipt.filename}" (${receipt.mimeType}, ${receipt.sizeBytes} bytes)`,
            });
            res.status(201).json({ receipt });
        } catch (err) {
            if (err instanceof ReceiptStorageError) {
                res.status(err.status).json({ error: err.message, code: err.code });
                return;
            }
            throw err;
        }
    }

    function downloadReceiptHandler(req: Request, res: Response): void {
        const receiptId = String(req.params.id || '');
        const workspace = db.getActiveWorkspace();
        const file = readReceiptFile(db.dataDir, workspace, receiptId);
        if (!file) {
            res.status(404).json({ error: 'Receipt file not found.' });
            return;
        }
        const rawDownloadName = typeof req.query.filename === 'string' ? req.query.filename : receiptId;
        const safeName = rawDownloadName.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 100) || receiptId;
        const disposition = req.query.download === '1' ? 'attachment' : 'inline';

        res.setHeader('Content-Type', file.mimeType);
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
        res.setHeader('Content-Length', String(file.buffer.length));
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(file.buffer);
    }

    function deleteReceiptHandler(req: Request, res: Response): void {
        const receiptId = String(req.params.id || '');
        const workspace = db.getActiveWorkspace();
        try {
            const deleted = deleteReceiptFile(db.dataDir, workspace, receiptId);
            if (deleted) {
                db.appendAuditLog({
                    userId: req.user?.userId,
                    username: req.user?.username ?? 'unknown',
                    role: req.user?.role ?? 'admin',
                    action: 'RECEIPT_DELETE',
                    entityType: 'ExpenseReceipt',
                    entityId: receiptId,
                    details: `Deleted expense receipt ${receiptId}`,
                });
            }
            res.json({ ok: true, deleted });
        } catch (err) {
            if (err instanceof ReceiptStorageError) {
                res.status(err.status).json({ error: err.message, code: err.code });
                return;
            }
            throw err;
        }
    }

    return {
        uploadReceiptHandler,
        downloadReceiptHandler,
        deleteReceiptHandler,
    };
}
