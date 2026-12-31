import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import {
    normalizeFirmScopeDb,
    serializePeriodCloseRow,
    type PeriodCloseInput,
    type PeriodCloseType,
} from '../ledgerStore.js';
import { broadcastPeriodCloses } from './events.js';

const VALID_PERIOD_TYPES = new Set<PeriodCloseType>(['daily', 'monthly', 'yearly']);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(dateStr: string): boolean {
    if (!DATE_KEY_RE.test(dateStr)) return false;
    const [y, m, d] = dateStr.split('-').map(Number);
    if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isFiniteNumber(val: unknown): val is number {
    return typeof val === 'number' && Number.isFinite(val);
}

function validateSnapshot(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const requiredFields = ['revenue', 'expenses', 'grossProfit', 'netProfit', 'transactionCount'] as const;
    for (const field of requiredFields) {
        if (!isFiniteNumber(obj[field])) return null;
    }
    const snapshot: Record<string, unknown> = {
        revenue: obj.revenue,
        expenses: obj.expenses,
        grossProfit: obj.grossProfit,
        netProfit: obj.netProfit,
        transactionCount: obj.transactionCount,
    };
    const optionalFields = ['cashIn', 'upiIn', 'cardIn', 'cashExpenses'] as const;
    for (const field of optionalFields) {
        if (obj[field] !== undefined) {
            if (!isFiniteNumber(obj[field])) return null;
            snapshot[field] = obj[field];
        }
    }
    return snapshot;
}

/** Staff need to know which periods are locked, not the profit figures of the close. */
function pickLockFields(close: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        ['id', 'date', 'year', 'month', 'firmId', 'closedAt']
            .filter(field => close[field] !== undefined)
            .map(field => [field, close[field]]),
    );
}

export function createCloseRoutes(db: DbStore = getDefaultDb()) {
    const { getPeriodCloseByKey, listPeriodCloses, upsertPeriodCloseWithAudit, deletePeriodCloseWithAudit } = db;

    function listClosesHandler(req: Request, res: Response): void {
        const periodTypeParam = typeof req.query.periodType === 'string' ? req.query.periodType : undefined;
        const firmIdParam = typeof req.query.firmId === 'string' ? req.query.firmId : undefined;

        if (periodTypeParam && !VALID_PERIOD_TYPES.has(periodTypeParam as PeriodCloseType)) {
            res.status(400).json({ error: 'Invalid periodType. Must be daily, monthly, or yearly.' });
            return;
        }

        const isAdmin = req.user?.role === 'admin';
        const rows = listPeriodCloses({
            periodType: periodTypeParam as PeriodCloseType | undefined,
            firmId: firmIdParam,
        });

        const dailyCloses: Record<string, unknown>[] = [];
        const monthlyCloses: Record<string, unknown>[] = [];
        const yearlyCloses: Record<string, unknown>[] = [];
        const closes = rows.map(row => {
            const full = serializePeriodCloseRow(row);
            const serialized = isAdmin ? full : pickLockFields(full);
            if (row.period_type === 'daily') dailyCloses.push(serialized);
            else if (row.period_type === 'monthly') monthlyCloses.push(serialized);
            else yearlyCloses.push(serialized);
            return {
                ...serialized,
                periodType: row.period_type,
                periodKey: row.period_key,
                firmScope: row.firm_scope,
            };
        });

        res.json({ closes, dailyCloses, monthlyCloses, yearlyCloses });
    }

    function upsertCloseHandler(req: Request, res: Response): void {
        const body = req.body as Record<string, unknown>;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            res.status(400).json({ error: 'Invalid request body' });
            return;
        }

        const periodType = body.periodType as PeriodCloseType;
        if (!VALID_PERIOD_TYPES.has(periodType)) {
            res.status(400).json({ error: 'periodType must be one of daily, monthly, or yearly' });
            return;
        }

        if (body.firmId !== undefined && body.firmId !== null) {
            if (typeof body.firmId !== 'string' || body.firmId.trim().length > 128) {
                res.status(400).json({ error: 'firmId must be a valid string' });
                return;
            }
        }

        const { firmScope, firmId } = normalizeFirmScopeDb(body.firmId as string | undefined);

        let periodKey = '';
        let expectedCash: number | null = null;
        let countedCash: number | null = null;
        let countedUpi: number | null = null;
        let countedCard: number | null = null;
        let variance: number | null = null;
        let monthlyBreakdown: unknown[] | undefined;

        if (periodType === 'daily') {
            if (typeof body.date !== 'string' || !isValidCalendarDate(body.date.trim())) {
                res.status(400).json({ error: 'date must be a valid YYYY-MM-DD calendar date' });
                return;
            }
            if (!isFiniteNumber(body.expectedCash) || !isFiniteNumber(body.countedCash)) {
                res.status(400).json({ error: 'expectedCash and countedCash must be finite numbers' });
                return;
            }
            if (body.countedUpi !== undefined && body.countedUpi !== null && !isFiniteNumber(body.countedUpi)) {
                res.status(400).json({ error: 'countedUpi must be a finite number' });
                return;
            }
            if (body.countedCard !== undefined && body.countedCard !== null && !isFiniteNumber(body.countedCard)) {
                res.status(400).json({ error: 'countedCard must be a finite number' });
                return;
            }
            periodKey = body.date.trim();
            expectedCash = body.expectedCash;
            countedCash = body.countedCash;
            countedUpi = isFiniteNumber(body.countedUpi) ? body.countedUpi : null;
            countedCard = isFiniteNumber(body.countedCard) ? body.countedCard : null;
            variance = isFiniteNumber(body.variance)
                ? Math.round(body.variance * 100) / 100
                : Math.round((countedCash - expectedCash) * 100) / 100;
        } else if (periodType === 'monthly') {
            const year = Number(body.year);
            const month = Number(body.month);
            if (!Number.isInteger(year) || year < 2000 || year > 2100) {
                res.status(400).json({ error: 'year must be an integer between 2000 and 2100' });
                return;
            }
            if (!Number.isInteger(month) || month < 1 || month > 12) {
                res.status(400).json({ error: 'month must be an integer between 1 and 12' });
                return;
            }
            periodKey = `${year}-${String(month).padStart(2, '0')}`;
        } else {
            const year = Number(body.year);
            if (!Number.isInteger(year) || year < 2000 || year > 2100) {
                res.status(400).json({ error: 'year must be an integer between 2000 and 2100' });
                return;
            }
            if (body.monthlyBreakdown !== undefined && !Array.isArray(body.monthlyBreakdown)) {
                res.status(400).json({ error: 'monthlyBreakdown must be an array' });
                return;
            }
            periodKey = String(year);
            monthlyBreakdown = Array.isArray(body.monthlyBreakdown) ? body.monthlyBreakdown : [];
        }

        const snapshot = validateSnapshot(body.snapshot);
        if (!snapshot) {
            res.status(400).json({ error: 'snapshot must include finite revenue, expenses, grossProfit, netProfit, and transactionCount' });
            return;
        }

        const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim().slice(0, 2000) : null;

        const input: PeriodCloseInput = {
            periodType,
            periodKey,
            firmId,
            snapshot,
            monthlyBreakdown,
            expectedCash,
            countedCash,
            countedUpi,
            countedCard,
            variance,
            notes,
            closedByUserId: req.user?.userId ?? null,
            closedByUsername: req.user?.username ?? 'unknown',
            closedByRole: req.user?.role ?? 'staff',
        };

        // Staff may close the day they worked; everything that locks more or
        // rewrites an existing close needs an admin.
        if (req.user?.role !== 'admin' && (periodType !== 'daily' || getPeriodCloseByKey(periodType, periodKey, firmScope))) {
            res.status(403).json({ error: 'Only admins can change an existing close or close a month or year.' });
            return;
        }

        const { row, created, auditId } = upsertPeriodCloseWithAudit(input, ({ row: savedRow, created: wasCreated }) => ({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'staff',
            action: wasCreated ? 'PERIOD_CLOSE' : 'PERIOD_CLOSE_UPDATE',
            entityType: 'PeriodClose',
            entityId: savedRow.id,
            details: `${wasCreated ? 'Closed' : 'Updated'} ${periodType} period ${periodKey} (firm: ${firmScope})${notes ? ` — ${notes}` : ''}`,
            snapshot: JSON.stringify(serializePeriodCloseRow(savedRow)),
        }));

        broadcastPeriodCloses();
        const close = serializePeriodCloseRow(row);
        res.status(created ? 201 : 200).json({ ok: true, created, close, auditId });
    }

    function reopenCloseHandler(req: Request, res: Response): void {
        const id = req.params.id;
        if (!id || typeof id !== 'string') {
            res.status(400).json({ error: 'Close id is required' });
            return;
        }

        const rawReason = (req.body && typeof req.body === 'object' ? (req.body as { reason?: unknown }).reason : undefined)
            ?? req.query.reason;
        const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim().slice(0, 500) : '';

        const { deleted, auditId } = deletePeriodCloseWithAudit(id, existing => ({
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'admin',
            action: 'PERIOD_REOPEN',
            entityType: 'PeriodClose',
            entityId: existing.id,
            details: `Reopened ${existing.period_type} period ${existing.period_key} (firm: ${existing.firm_scope})${reason ? ` — Reason: ${reason}` : ''}`,
            snapshot: JSON.stringify(serializePeriodCloseRow(existing)),
        }));

        if (!deleted) {
            res.status(404).json({ error: 'Period close not found' });
            return;
        }

        broadcastPeriodCloses();
        res.json({ ok: true, reopened: serializePeriodCloseRow(deleted), auditId });
    }

    return {
        listClosesHandler,
        upsertCloseHandler,
        reopenCloseHandler,
    };
}
