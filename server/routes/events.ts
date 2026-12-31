import { Request, Response } from 'express';
import { getDefaultDb, type DbStore, type WorkspaceId } from '../db.js';
import { STAFF_READABLE_KEYS } from '../staffAccess.js';

/** Open streams with whether they belong to an admin. */
const sseClients = new Map<Response, boolean>();
const HEARTBEAT_INTERVAL_MS = 25_000;
// Announced on this stream although they live outside app_data.
const PSEUDO_KEYS = new Set(['periodCloses', 'saleQueue']);

function visibleVersions(versions: Record<string, number>, isAdmin: boolean): Record<string, number> {
    if (isAdmin) return versions;
    return Object.fromEntries(
        Object.entries(versions).filter(([key]) => STAFF_READABLE_KEYS.has(key) || PSEUDO_KEYS.has(key)),
    );
}

function writeSseEvent(res: Response, event: string, payload: unknown): boolean {
    try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        return true;
    } catch {
        sseClients.delete(res);
        return false;
    }
}

/**
 * Authenticated Server-Sent Events stream (`GET /api/data/events`).
 * Broadcasts committed collection versions to connected devices so idle tabs
 * and paired mobile devices refresh promptly without polling.
 */
export function createDataEventsHandler(db: DbStore = getDefaultDb()) {
    return function dataEventsHandler(req: Request, res: Response): void {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const isAdmin = req.user?.role === 'admin';
        sseClients.set(res, isAdmin);

        writeSseEvent(res, 'connected', {
            // periodCloses and saleQueue live outside app_data; the pseudo versions
            // make a (re)connecting client refresh them too.
            versions: visibleVersions({ ...db.getAllDataVersions(), periodCloses: Date.now(), saleQueue: Date.now() }, isAdmin),
            workspace: db.getActiveWorkspace(),
            ts: new Date().toISOString(),
        });

        const heartbeat = setInterval(() => {
            try {
                res.write(': keepalive\n\n');
            } catch {
                clearInterval(heartbeat);
                sseClients.delete(res);
            }
        }, HEARTBEAT_INTERVAL_MS);
        heartbeat.unref();

        const cleanup = () => {
            clearInterval(heartbeat);
            sseClients.delete(res);
        };

        req.on('close', cleanup);
        res.on('error', cleanup);
    };
}

/** Broadcast newly committed collection versions to all connected SSE clients. */
export function broadcastDataVersions(versions: Record<string, number>): void {
    if (sseClients.size === 0) return;
    if (Object.keys(versions).length === 0) return;
    const ts = new Date().toISOString();
    for (const [client, isAdmin] of [...sseClients]) {
        const visible = visibleVersions(versions, isAdmin);
        if (Object.keys(visible).length > 0) writeSseEvent(client, 'versions', { versions: visible, ts });
    }
}

/** Tell connected clients that a period was closed or reopened. */
export function broadcastPeriodCloses(): void {
    broadcastDataVersions({ periodCloses: Date.now() });
}

/**
 * Tell connected clients that the books were replaced as a whole (reset, restore
 * or workspace switch). Versions restart afterwards, so a client holding older
 * state cannot catch up incrementally.
 */
export function broadcastDataReset(workspace: WorkspaceId): void {
    for (const client of [...sseClients.keys()]) {
        writeSseEvent(client, 'reset', { reset: true, workspace, ts: new Date().toISOString() });
    }
}

/** Close all open SSE streams on server shutdown so the process exits cleanly. */
export function closeAllEventStreams(): void {
    for (const client of [...sseClients.keys()]) {
        try {
            client.end();
        } catch { /* ignore */ }
    }
    sseClients.clear();
}
