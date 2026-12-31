import type { DailyClose, MonthlyClose, YearlyClose } from '../types.ts';

export type PeriodCloseType = 'daily' | 'monthly' | 'yearly';

export interface PeriodLockMatch {
    id: string;
    periodType: PeriodCloseType;
    periodKey: string;
    firmId?: string;
    firmScope: string;
    closedAt: string;
}

export interface DateParts {
    dateKey: string; // YYYY-MM-DD
    monthKey: string; // YYYY-MM
    yearKey: string; // YYYY
    year: number;
    month: number; // 1-12
}

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export function normalizeFirmScope(firmId?: string | null): string {
    if (!firmId) return 'all';
    const trimmed = firmId.trim();
    if (!trimmed || trimmed === 'all') return 'all';
    return trimmed;
}

export function extractDateParts(dateStr?: string | null): DateParts | null {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const trimmed = dateStr.trim();
    if (!trimmed) return null;

    const match = ISO_DATE_PREFIX_RE.exec(trimmed);
    if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            const dateKey = `${match[1]}-${match[2]}-${match[3]}`;
            return {
                dateKey,
                monthKey: `${match[1]}-${match[2]}`,
                yearKey: match[1],
                year,
                month,
            };
        }
        return null;
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    const iso = parsed.toISOString();
    const dateKey = iso.slice(0, 10);
    return {
        dateKey,
        monthKey: dateKey.slice(0, 7),
        yearKey: dateKey.slice(0, 4),
        year: Number(dateKey.slice(0, 4)),
        month: Number(dateKey.slice(5, 7)),
    };
}

function closeCoversFirm(closeFirmId: string | undefined, targetFirmId: string | undefined | null): boolean {
    // Firm-less records (such as Expense) are locked by ANY firm's close for that period.
    if (!targetFirmId || targetFirmId === 'all') return true;
    const closeScope = normalizeFirmScope(closeFirmId);
    return closeScope === 'all' || closeScope === targetFirmId;
}

export function findClientPeriodLock(
    dateStr: string | undefined | null,
    firmId: string | undefined | null,
    closes: {
        dailyCloses: DailyClose[];
        monthlyCloses: MonthlyClose[];
        yearlyCloses: YearlyClose[];
    }
): PeriodLockMatch | null {
    const parts = extractDateParts(dateStr);
    if (!parts) return null;

    const daily = closes.dailyCloses.find(
        c => c.date === parts.dateKey && closeCoversFirm(c.firmId, firmId)
    );
    if (daily) {
        return {
            id: daily.id,
            periodType: 'daily',
            periodKey: daily.date,
            firmId: daily.firmId,
            firmScope: normalizeFirmScope(daily.firmId),
            closedAt: daily.closedAt,
        };
    }

    const monthly = closes.monthlyCloses.find(
        c => c.year === parts.year && c.month === parts.month && closeCoversFirm(c.firmId, firmId)
    );
    if (monthly) {
        return {
            id: monthly.id,
            periodType: 'monthly',
            periodKey: parts.monthKey,
            firmId: monthly.firmId,
            firmScope: normalizeFirmScope(monthly.firmId),
            closedAt: monthly.closedAt,
        };
    }

    const yearly = closes.yearlyCloses.find(
        c => c.year === parts.year && closeCoversFirm(c.firmId, firmId)
    );
    if (yearly) {
        return {
            id: yearly.id,
            periodType: 'yearly',
            periodKey: parts.yearKey,
            firmId: yearly.firmId,
            firmScope: normalizeFirmScope(yearly.firmId),
            closedAt: yearly.closedAt,
        };
    }

    return null;
}

export function formatPeriodLockMessage(lock: PeriodLockMatch, actionLabel = 'modify this record'): string {
    const scopeText = lock.firmId ? ` for firm ${lock.firmId}` : '';
    return `Cannot ${actionLabel}: period is locked by ${lock.periodType} close (${lock.periodKey}${scopeText}). An admin must reopen the period first.`;
}
