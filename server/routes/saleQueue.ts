import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { DEFAULT_SALE_QUEUE_CLAIM_TTL_MS, type SaleQueueRow } from '../ledgerStore.js';
import { broadcastDataVersions } from './events.js';

export interface SaleQueueItemDto {
    id: number;
    inventoryItemId: string;
    firmId: string;
    scannedCode: string;
    label: string;
    serialNumber?: string;
    scannedByUserId: number;
    scannedByUsername: string;
    scannedByDisplayName: string;
    status: 'pending' | 'claimed';
    claimedByUserId: number | null;
    claimedByUsername: string | null;
    claimedAt: string | null;
    createdAt: string;
}

export interface SaleQueueSnapshotDto {
    items: SaleQueueItemDto[];
    pendingCount: number;
    claimedCount: number;
    serverTime: string;
}

function getClaimTtlMs(): number {
    const parsed = Number(process.env.SALE_QUEUE_CLAIM_TTL_MS);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return DEFAULT_SALE_QUEUE_CLAIM_TTL_MS;
}

function serializeRow(row: SaleQueueRow): SaleQueueItemDto {
    return {
        id: row.id,
        inventoryItemId: row.inventory_item_id,
        firmId: row.firm_id,
        scannedCode: row.scanned_code,
        label: row.label,
        ...(row.serial_number ? { serialNumber: row.serial_number } : {}),
        scannedByUserId: row.scanned_by_user_id,
        scannedByUsername: row.scanned_by_username,
        scannedByDisplayName: row.scanned_by_display_name,
        status: row.status,
        claimedByUserId: row.claimed_by_user_id,
        claimedByUsername: row.claimed_by_username,
        claimedAt: row.claimed_at,
        createdAt: row.created_at,
    };
}

/** Stops the timers and streams of every app instance on shutdown. */
const openQueues = new Set<() => void>();

export function closeSaleQueueStreams(): void {
    for (const close of openQueues) close();
}

export function createSaleQueueRoutes(db: DbStore = getDefaultDb()) {
    const { addSaleQueueItem, claimSaleQueue, clearSaleQueue, completeSaleQueue, listSaleQueue, releaseExpiredSaleQueueClaims, releaseSaleQueue, removeSaleQueueItem } = db;

    function buildSnapshot(): SaleQueueSnapshotDto {
        const rows = listSaleQueue(getClaimTtlMs());
        const items = rows.map(serializeRow);
        let pendingCount = 0;
        let claimedCount = 0;
        for (const item of items) {
            if (item.status === 'pending') pendingCount += 1;
            else claimedCount += 1;
        }
        return {
            items,
            pendingCount,
            claimedCount,
            serverTime: new Date().toISOString(),
        };
    }

    // ---------------------------------------------------------------------------
    // SSE connection registry & broadcasting
    // ---------------------------------------------------------------------------

    const sseClients = new Set<Response>();
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let expirySweeperTimer: NodeJS.Timeout | null = null;

    function writeSseEvent(res: Response, event: string, payload: unknown): boolean {
        if (res.writableEnded || res.destroyed) {
            sseClients.delete(res);
            return false;
        }
        try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
            return true;
        } catch {
            sseClients.delete(res);
            return false;
        }
    }

    function broadcastQueueUpdate(action: string): SaleQueueSnapshotDto {
        // Web clients follow the queue through the shared data stream, so a tab
        // never needs a second long-lived connection.
        broadcastDataVersions({ saleQueue: Date.now() });
        const snapshot = buildSnapshot();
        if (sseClients.size === 0) return snapshot;

        const payload = { type: 'update', action, ...snapshot };
        for (const client of Array.from(sseClients)) {
            writeSseEvent(client, 'update', payload);
        }
        return snapshot;
    }

    function ensureBackgroundTimers(): void {
        if (!heartbeatTimer) {
            heartbeatTimer = setInterval(() => {
                if (sseClients.size === 0) return;
                for (const client of Array.from(sseClients)) {
                    if (client.writableEnded || client.destroyed) {
                        sseClients.delete(client);
                        continue;
                    }
                    try {
                        client.write(': keepalive\n\n');
                    } catch {
                        sseClients.delete(client);
                    }
                }
            }, 25_000);
            heartbeatTimer.unref();
        }

        if (!expirySweeperTimer) {
            const ttl = getClaimTtlMs();
            const sweepIntervalMs = Math.max(100, Math.min(15_000, Math.floor(ttl / 2)));
            expirySweeperTimer = setInterval(() => {
                try {
                    const released = releaseExpiredSaleQueueClaims(getClaimTtlMs());
                    if (released > 0) {
                        broadcastQueueUpdate('claim_expired');
                    }
                } catch {
                    // DB may be closed during shutdown; ignore.
                }
            }, sweepIntervalMs);
            expirySweeperTimer.unref();
        }
    }

    function closeStreams(): void {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        if (expirySweeperTimer) {
            clearInterval(expirySweeperTimer);
            expirySweeperTimer = null;
        }
        for (const client of Array.from(sseClients)) {
            try {
                if (!client.writableEnded && !client.destroyed) {
                    client.end();
                }
            } catch { /* best effort */ }
            sseClients.delete(client);
        }
    }

    // ---------------------------------------------------------------------------
    // HTTP Route Handlers
    // ---------------------------------------------------------------------------

    function getSaleQueueHandler(_req: Request, res: Response): void {
        res.json(buildSnapshot());
    }

    function streamSaleQueueHandler(req: Request, res: Response): void {
        ensureBackgroundTimers();

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        req.socket?.setKeepAlive?.(true);
        res.flushHeaders?.();

        sseClients.add(res);

        const snapshot = buildSnapshot();
        writeSseEvent(res, 'snapshot', { type: 'snapshot', ...snapshot });

        const cleanup = () => {
            sseClients.delete(res);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
    }

    function addSaleQueueItemHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const body = req.body as {
            inventoryItemId?: unknown;
            firmId?: unknown;
            scannedCode?: unknown;
            label?: unknown;
            serialNumber?: unknown;
        };

        const inventoryItemId = typeof body?.inventoryItemId === 'string' ? body.inventoryItemId.trim() : '';
        const firmId = typeof body?.firmId === 'string' ? body.firmId.trim() : '';
        const scannedCode = typeof body?.scannedCode === 'string' ? body.scannedCode.trim() : '';
        const label = typeof body?.label === 'string' ? body.label.trim() : '';
        const serialNumber = typeof body?.serialNumber === 'string' ? body.serialNumber.trim() : undefined;

        if (!inventoryItemId || !firmId || !scannedCode || !label) {
            res.status(400).json({ error: 'inventoryItemId, firmId, scannedCode, and label are required.' });
            return;
        }

        const result = addSaleQueueItem(
            {
                inventoryItemId,
                firmId,
                scannedCode,
                label,
                serialNumber: serialNumber || undefined,
                scannedByUserId: req.user.userId,
                scannedByUsername: req.user.username,
                scannedByDisplayName: req.user.displayName,
            },
            getClaimTtlMs()
        );

        if (result.ok === false) {
            const snapshot = buildSnapshot();
            res.status(409).json({
                error: 'This battery is already in the sale queue.',
                existing: serializeRow(result.existing),
                ...snapshot,
            });
            return;
        }

        const snapshot = broadcastQueueUpdate('add');
        res.status(201).json({
            item: serializeRow(result.item),
            ...snapshot,
        });
    }

    function removeSaleQueueItemHandler(req: Request, res: Response): void {
        const inventoryItemId = req.params.inventoryItemId?.trim();
        if (!inventoryItemId) {
            res.status(400).json({ error: 'inventoryItemId is required.' });
            return;
        }

        const { removed } = removeSaleQueueItem(inventoryItemId);
        const snapshot = removed ? broadcastQueueUpdate('remove') : buildSnapshot();
        res.json({ ok: true, removed, ...snapshot });
    }

    function clearSaleQueueHandler(_req: Request, res: Response): void {
        const removedCount = clearSaleQueue({ includeClaimed: false });
        const snapshot = removedCount > 0 ? broadcastQueueUpdate('clear') : buildSnapshot();
        res.json({ ok: true, removedCount, ...snapshot });
    }

    function claimSaleQueueHandler(req: Request, res: Response): void {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const body = (req.body ?? {}) as { inventoryItemIds?: unknown };
        const inventoryItemIds = Array.isArray(body.inventoryItemIds)
            ? body.inventoryItemIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : undefined;

        ensureBackgroundTimers();
        const { claimToken, items } = claimSaleQueue(
            { userId: req.user.userId, username: req.user.username },
            { inventoryItemIds, ttlMs: getClaimTtlMs() }
        );

        const snapshot = items.length > 0 ? broadcastQueueUpdate('claim') : buildSnapshot();
        res.json({
            claimToken,
            items: items.map(serializeRow),
            pendingCount: snapshot.pendingCount,
            claimedCount: snapshot.claimedCount,
            serverTime: snapshot.serverTime,
        });
    }

    function releaseSaleQueueHandler(req: Request, res: Response): void {
        const body = (req.body ?? {}) as { claimToken?: unknown };
        const claimToken = typeof body.claimToken === 'string' ? body.claimToken.trim() : '';
        if (!claimToken) {
            res.status(400).json({ error: 'claimToken is required.' });
            return;
        }

        const { releasedCount } = releaseSaleQueue(claimToken);
        const snapshot = releasedCount > 0 ? broadcastQueueUpdate('release') : buildSnapshot();
        res.json({ ok: true, releasedCount, ...snapshot });
    }

    function completeSaleQueueHandler(req: Request, res: Response): void {
        const body = (req.body ?? {}) as { claimToken?: unknown };
        const claimToken = typeof body.claimToken === 'string' ? body.claimToken.trim() : '';
        if (!claimToken) {
            res.status(400).json({ error: 'claimToken is required.' });
            return;
        }

        const { removedCount } = completeSaleQueue(claimToken);
        const snapshot = removedCount > 0 ? broadcastQueueUpdate('complete') : buildSnapshot();
        res.json({ ok: true, removedCount, ...snapshot });
    }

    openQueues.add(closeStreams);

    return {
        broadcastQueueUpdate,
        getSaleQueueHandler,
        streamSaleQueueHandler,
        addSaleQueueItemHandler,
        removeSaleQueueItemHandler,
        clearSaleQueueHandler,
        claimSaleQueueHandler,
        releaseSaleQueueHandler,
        completeSaleQueueHandler,
    };
}
