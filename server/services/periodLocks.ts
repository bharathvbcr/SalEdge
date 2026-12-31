import type { LedgerStore, PeriodCloseLockInfo } from '../ledgerStore.js';

type PeriodCloseLookup = Pick<LedgerStore, 'findBlockingPeriodClose'>;

/** Dated collections that must not change inside a closed period. */
const LOCKED_COLLECTION_KEYS = new Set([
    'transactions',
    'expenses',
    'purchases',
    'paymentVouchers',
]);

export class PeriodLockedError extends Error {
    readonly key: string;
    readonly lock: PeriodCloseLockInfo;

    constructor(key: string, lock: PeriodCloseLockInfo) {
        const scopeDesc = lock.firmId ? `, firm ${lock.firmId}` : '';
        super(`Cannot modify ${key}: period is locked by ${lock.periodType} close (${lock.periodKey}${scopeDesc}).`);
        this.name = 'PeriodLockedError';
        this.key = key;
        this.lock = lock;
    }
}

/** Body of the HTTP 423 response every mutating endpoint sends for a closed period. */
export function periodLockedBody(err: PeriodLockedError) {
    return { error: err.message, code: 'period_locked', locked: true, lock: err.lock, key: err.key };
}

export function findCollectionPeriodLock(db: PeriodCloseLookup, key: string, prevValue: unknown, nextValue: unknown): PeriodCloseLockInfo | null {
    if (!LOCKED_COLLECTION_KEYS.has(key)) return null;

    const prevItems = Array.isArray(prevValue) ? prevValue : [];
    const nextItems = Array.isArray(nextValue) ? nextValue : [];
    const isFirmScoped = key !== 'expenses';

    const toRecord = (item: unknown): Record<string, unknown> | null =>
        item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;

    const prevById = new Map<string, Record<string, unknown>>();
    const unkeyedChecks: Array<{ date: string; firmId?: string }> = [];

    for (const raw of prevItems) {
        const rec = toRecord(raw);
        if (!rec) continue;
        if (typeof rec.id === 'string' && rec.id) {
            prevById.set(rec.id, rec);
        } else if (typeof rec.date === 'string') {
            unkeyedChecks.push({
                date: rec.date,
                firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
            });
        }
    }

    const checks: Array<{ date: string; firmId?: string }> = [...unkeyedChecks];
    const seenNextIds = new Set<string>();

    for (const raw of nextItems) {
        const rec = toRecord(raw);
        if (!rec) continue;
        const id = typeof rec.id === 'string' && rec.id ? rec.id : null;
        if (!id) {
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
            continue;
        }
        seenNextIds.add(id);
        const prev = prevById.get(id);
        if (!prev) {
            // Created item
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
        } else if (JSON.stringify(prev) !== JSON.stringify(rec)) {
            // Modified item: check both old and new date/firm
            if (typeof prev.date === 'string') {
                checks.push({
                    date: prev.date,
                    firmId: isFirmScoped && typeof prev.firmId === 'string' ? prev.firmId : undefined,
                });
            }
            if (typeof rec.date === 'string') {
                checks.push({
                    date: rec.date,
                    firmId: isFirmScoped && typeof rec.firmId === 'string' ? rec.firmId : undefined,
                });
            }
        }
    }

    // Deleted items
    for (const [id, prev] of prevById.entries()) {
        if (!seenNextIds.has(id) && typeof prev.date === 'string') {
            checks.push({
                date: prev.date,
                firmId: isFirmScoped && typeof prev.firmId === 'string' ? prev.firmId : undefined,
            });
        }
    }

    const checkedKeys = new Set<string>();
    for (const check of checks) {
        const dedupeKey = `${check.date.slice(0, 10)}|${check.firmId ?? ''}`;
        if (checkedKeys.has(dedupeKey)) continue;
        checkedKeys.add(dedupeKey);
        const lock = db.findBlockingPeriodClose(check.date, check.firmId);
        if (lock) return lock;
    }

    return null;
}

/**
 * Throws PeriodLockedError when replacing `prevValue` with `nextValue` would add,
 * change or remove a record dated inside a closed period. Every write path for
 * dated collections has to call this.
 */
export function assertPeriodOpen(db: PeriodCloseLookup, key: string, prevValue: unknown, nextValue: unknown): void {
    const lock = findCollectionPeriodLock(db, key, prevValue, nextValue);
    if (lock) throw new PeriodLockedError(key, lock);
}
