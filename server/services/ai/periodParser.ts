import { REPORT_PERIOD_LABELS, type ReportPeriod } from '../../../utils/reportPeriods.ts';

const VALID_REPORT_PERIODS = new Set<string>(Object.keys(REPORT_PERIOD_LABELS));

export function isValidReportPeriod(value: unknown): value is ReportPeriod {
    return typeof value === 'string' && VALID_REPORT_PERIODS.has(value);
}

/**
 * Parses a client-supplied local date key (`YYYY-MM-DD`) into a local calendar
 * Date (at 12:00 local time to avoid DST midnight ambiguity). Falls back to
 * `new Date()` when omitted or invalid.
 */
export function parseReferenceDateKey(dateKey: unknown): Date {
    if (dateKey instanceof Date && !Number.isNaN(dateKey.getTime())) {
        return dateKey;
    }
    if (typeof dateKey !== 'string') {
        return new Date();
    }
    const trimmed = dateKey.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!match) {
        return new Date();
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const candidate = new Date(year, month - 1, day, 12, 0, 0, 0);
    if (
        candidate.getFullYear() !== year
        || candidate.getMonth() !== month - 1
        || candidate.getDate() !== day
    ) {
        return new Date();
    }
    return candidate;
}

interface PeriodPattern {
    period: ReportPeriod;
    regex: RegExp;
}

const PERIOD_PATTERNS: PeriodPattern[] = [
    { period: 'prev_year', regex: /\b(?:last|previous|prior)\s+year\b/i },
    { period: 'this_year', regex: /\b(?:this|current)\s+year\b|\byear\s+to\s+date\b|\bytd\b/i },
    { period: 'prev_month', regex: /\b(?:last|previous|prior)\s+month\b/i },
    { period: 'month', regex: /\b(?:this|current)\s+month\b|\bmonth\s+to\s+date\b|\bmtd\b/i },
    { period: 'prev_week', regex: /\b(?:last|previous|prior)\s+week\b/i },
    { period: 'this_week', regex: /\b(?:this|current)\s+week\b|\bweek\s+to\s+date\b|\bwtd\b/i },
    { period: 'last30', regex: /\b(?:last|past)\s+(?:30|thirty)\s+days?\b|\b30\s+days?\b/i },
    { period: 'last7', regex: /\b(?:last|past)\s+(?:7|seven)\s+days?\b|\b7\s+days?\b/i },
    { period: 'today', regex: /\btoday\b/i },
];

/**
 * Deterministically infers a ReportPeriod from explicit period phrases in a
 * user's chat prompt. When multiple periods appear (e.g. "How are sales this
 * month compared to last month?"), the earliest phrase in the message wins
 * (breaking ties by longest match). Falls back to `fallback` when no phrase matches.
 */
export function inferReportPeriodFromMessage(
    message: string,
    fallback: ReportPeriod = 'last30',
): ReportPeriod {
    if (!message || typeof message !== 'string') {
        return fallback;
    }

    let bestPeriod: ReportPeriod | null = null;
    let bestIndex = Number.POSITIVE_INFINITY;
    let bestLength = 0;

    for (const { period, regex } of PERIOD_PATTERNS) {
        const match = regex.exec(message);
        if (!match || match.index === undefined) continue;
        const matchLength = match[0].length;
        if (
            match.index < bestIndex
            || (match.index === bestIndex && matchLength > bestLength)
        ) {
            bestPeriod = period;
            bestIndex = match.index;
            bestLength = matchLength;
        }
    }

    return bestPeriod ?? fallback;
}
