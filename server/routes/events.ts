import { Request, Response } from 'express';
import { getAllDataVersions } from '../db.js';

const sseClients = new Set<Response>();
const HEARTBEAT_INTERVAL_MS = 25_000;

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
export function dataEventsHandler(req: Request, res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    sseClients.add(res);

    writeSseEvent(res, 'connected', {
        // periodCloses and saleQueue live outside app_data; the pseudo versions
        // make a (re)connecting client refresh them too.
        versions: { ...getAllDataVersions(), periodCloses: Date.now(), saleQueue: Date.now() },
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
}

/** Broadcast newly committed collection versions to all connected SSE clients. */
export function broadcastDataVersions(versions: Record<string, number>): void {
    if (sseClients.size === 0) return;
    if (Object.keys(versions).length === 0) return;
    const payload = { versions, ts: new Date().toISOString() };
    for (const client of [...sseClients]) {
        writeSseEvent(client, 'versions', payload);
    }
}

/** Tell connected clients that a period was closed or reopened. */
export function broadcastPeriodCloses(): void {
    broadcastDataVersions({ periodCloses: Date.now() });
}

/**
 * Tell connected clients that every collection was wiped. Versions restart from
 * 1 afterwards, so a client holding older state cannot catch up incrementally.
 */
export function broadcastDataReset(): void {
    for (const client of [...sseClients]) {
        writeSseEvent(client, 'reset', { reset: true, ts: new Date().toISOString() });
    }
}

/** Close all open SSE streams on server shutdown so the process exits cleanly. */
export function closeAllEventStreams(): void {
    for (const client of [...sseClients]) {
        try {
            client.end();
        } catch { /* ignore */ }
    }
    sseClients.clear();
}
