import { NextFunction, Request, Response } from 'express';

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

export interface RateLimitOptions {
    /** Sliding window length in milliseconds. */
    windowMs: number;
    /** Maximum requests allowed per window per key. */
    max: number;
    /** Builds the bucket key; defaults to client IP. */
    keyExtractor?: (req: Request) => string;
}

/**
 * Minimal fixed-window rate limiter (no external dependency).
 * Each call maintains its own isolated store and cleanup timer, emitting 429
 * with a Retry-After header once `max` requests are exceeded.
 */
export function rateLimit(options: RateLimitOptions) {
    const { windowMs, max, keyExtractor } = options;
    const store = new Map<string, RateLimitEntry>();
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of store.entries()) {
            if (entry.resetAt <= now) store.delete(key);
        }
    }, Math.max(1, Math.min(windowMs, 60_000)));
    cleanupTimer.unref();

    return (req: Request, res: Response, next: NextFunction): void => {
        const key = `${keyExtractor ? keyExtractor(req) : req.ip ?? 'unknown'}`;
        const now = Date.now();
        const entry = store.get(key);

        if (!entry || entry.resetAt <= now) {
            store.set(key, { count: 1, resetAt: now + windowMs });
            next();
            return;
        }

        if (entry.count >= max) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', retryAfterSec);
            res.status(429).json({ error: 'Too many requests. Please try again later.' });
            return;
        }

        entry.count += 1;
        next();
    };
}
