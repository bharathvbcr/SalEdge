/**
 * Local-calendar date helpers.
 *
 * Transactions store `date` as the UTC-midnight ISO of the LOCAL calendar day
 * chosen at entry (`new Date('YYYY-MM-DD').toISOString()`), so string
 * prefixes like '2026-08-22' mean the shop's local day. Formatting "now" via
 * toISOString() shifts IST evenings/mornings into the previous/next UTC day
 * and misaligns every range filter — always derive keys from local getters.
 */
export function toDateKeyLocal(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function todayKeyLocal(): string {
    return toDateKeyLocal(new Date());
}

export const DUE_DATE_PRESETS = [7, 15, 30] as const;

/**
 * Adds a number of calendar days to a YYYY-MM-DD local date key (falling back
 * to today if the input is empty or malformed) and returns a YYYY-MM-DD key.
 */
export function addDaysToDateKey(baseDateKey: string, days: number): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseDateKey.trim());
    const base = match
        ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
        : new Date();
    base.setDate(base.getDate() + days);
    return toDateKeyLocal(base);
}

/**
 * Resolves a default YYYY-MM-DD due date from a base invoice date key and
 * optional party payment terms (in whole days, where 0 = due on receipt).
 * Falls back to `fallbackDays` when party terms are not configured, or returns
 * '' if neither is provided.
 */
export function resolveDefaultDueDate(
    baseDateKey: string,
    partyTermsDays?: number,
    fallbackDays?: number
): string {
    const days =
        typeof partyTermsDays === 'number' && Number.isFinite(partyTermsDays) && partyTermsDays >= 0
            ? Math.floor(partyTermsDays)
            : typeof fallbackDays === 'number' && Number.isFinite(fallbackDays) && fallbackDays >= 0
                ? Math.floor(fallbackDays)
                : undefined;
    if (days === undefined) return '';
    return addDaysToDateKey(baseDateKey || todayKeyLocal(), days);
}
