import type { AiActionContext, AiBusinessSnapshot, AiChatAction, AiChatResult } from '../../../types.js';
import { validateChatResponse } from './jsonUtils.js';
import type { SemanticCacheDomain } from './ragChunks.js';

export type TemplateSlotFormat = 'inr' | 'pct' | 'count' | 'text';
export type TemplateGuardOp = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';

export interface TemplateGuard {
    slot: string;
    op: TemplateGuardOp;
    value: number;
}

export interface IntentTemplate {
    version: 1;
    kind: 'metric' | 'navigation';
    replyTemplate: string;
    actionsTemplate?: AiChatAction[];
    requiredSlots: string[];
    guards: TemplateGuard[];
    domains: SemanticCacheDomain[];
    /** Normalized wording of the question; similar embeddings alone cannot tell "payables" from "receivables". */
    querySignature?: string;
}

export type HydrationResult =
    | { ok: true; result: AiChatResult }
    | { ok: false; reason: 'invalid_template' | 'query_mismatch' | 'guard_failed' | 'missing_slot' | 'unsafe_action' | 'validation_failed'; detail?: string };

interface SlotDescriptor {
    path: string;
    format: TemplateSlotFormat;
    domain: SemanticCacheDomain;
    resolve: (snapshot: AiBusinessSnapshot, actionContext: AiActionContext) => number | string | null | undefined;
}

const SLOT_DESCRIPTORS: SlotDescriptor[] = [
    { path: 'period', format: 'text', domain: 'sales', resolve: s => s.period },
    { path: 'periodStartDate', format: 'text', domain: 'sales', resolve: s => s.periodStartDate },
    { path: 'periodEndDate', format: 'text', domain: 'sales', resolve: s => s.periodEndDate },
    { path: 'asOfDate', format: 'text', domain: 'receivables', resolve: s => s.asOfDate },
    { path: 'sales.revenueExTax', format: 'inr', domain: 'sales', resolve: s => s.sales?.revenueExTax },
    { path: 'sales.returnsValue', format: 'inr', domain: 'sales', resolve: s => s.sales?.returnsValue },
    { path: 'sales.cogs', format: 'inr', domain: 'sales', resolve: s => s.sales?.cogs },
    { path: 'sales.grossProfit', format: 'inr', domain: 'sales', resolve: s => s.sales?.grossProfit },
    { path: 'sales.operatingExpenses', format: 'inr', domain: 'sales', resolve: s => s.sales?.operatingExpenses },
    { path: 'sales.netProfit', format: 'inr', domain: 'sales', resolve: s => s.sales?.netProfit },
    { path: 'sales.grossMarginPct', format: 'pct', domain: 'sales', resolve: s => s.sales?.grossMarginPct },
    { path: 'sales.netMarginPct', format: 'pct', domain: 'sales', resolve: s => s.sales?.netMarginPct },
    { path: 'sales.transactionCount', format: 'count', domain: 'sales', resolve: s => s.sales?.transactionCount },
    { path: 'momGrowth.growthPercent', format: 'pct', domain: 'sales', resolve: s => s.momGrowth?.growthPercent },
    { path: 'momGrowth.month', format: 'text', domain: 'sales', resolve: s => s.momGrowth?.month },
    { path: 'inventory.lowStockProductCount', format: 'count', domain: 'inventory', resolve: s => s.inventory?.lowStockProductCount },
    { path: 'inventory.slowMovingProductCount', format: 'count', domain: 'inventory', resolve: s => s.inventory?.slowMovingProductCount },
    { path: 'receivables.overdueInvoiceCount', format: 'count', domain: 'receivables', resolve: s => s.receivables?.overdueInvoiceCount },
    { path: 'receivables.upcomingDueInvoiceCount', format: 'count', domain: 'receivables', resolve: s => s.receivables?.upcomingDueInvoiceCount },
    { path: 'receivables.agingAmountInr.current', format: 'inr', domain: 'receivables', resolve: s => s.receivables?.agingAmountInr?.current },
    { path: 'receivables.agingAmountInr.days31_60', format: 'inr', domain: 'receivables', resolve: s => s.receivables?.agingAmountInr?.days31_60 },
    { path: 'receivables.agingAmountInr.days61_90', format: 'inr', domain: 'receivables', resolve: s => s.receivables?.agingAmountInr?.days61_90 },
    { path: 'receivables.agingAmountInr.over90', format: 'inr', domain: 'receivables', resolve: s => s.receivables?.agingAmountInr?.over90 },
    { path: 'receivables.agingAmountInr.total', format: 'inr', domain: 'receivables', resolve: s => s.receivables?.agingAmountInr?.total },
    { path: 'payables.overdueBillCount', format: 'count', domain: 'payables', resolve: s => s.payables?.overdueBillCount },
    { path: 'payables.upcomingDueBillCount', format: 'count', domain: 'payables', resolve: s => s.payables?.upcomingDueBillCount },
    { path: 'payables.agingAmountInr.current', format: 'inr', domain: 'payables', resolve: s => s.payables?.agingAmountInr?.current },
    { path: 'payables.agingAmountInr.days31_60', format: 'inr', domain: 'payables', resolve: s => s.payables?.agingAmountInr?.days31_60 },
    { path: 'payables.agingAmountInr.days61_90', format: 'inr', domain: 'payables', resolve: s => s.payables?.agingAmountInr?.days61_90 },
    { path: 'payables.agingAmountInr.over90', format: 'inr', domain: 'payables', resolve: s => s.payables?.agingAmountInr?.over90 },
    { path: 'payables.agingAmountInr.total', format: 'inr', domain: 'payables', resolve: s => s.payables?.agingAmountInr?.total },
    { path: 'actions.cashBalance', format: 'inr', domain: 'actions', resolve: (_s, a) => a?.cashBalance },
    { path: 'actions.bankBalance', format: 'inr', domain: 'actions', resolve: (_s, a) => a?.bankBalance },
];

const SLOT_MAP = new Map<string, SlotDescriptor>(SLOT_DESCRIPTORS.map(d => [d.path, d]));

const SAFE_NAVIGATION_ACTIONS = new Set<AiChatAction['type']>([
    'navigate',
    'reports_filter',
    'inventory_search',
    'open_service_job',
]);

/** Actions that only move or filter the UI and never write to the books. */
export function isReadOnlyAction(action: AiChatAction): boolean {
    return SAFE_NAVIGATION_ACTIONS.has(action.type);
}

const QUERY_STOP_WORDS = new Set([
    'a', 'an', 'the', 'is', 'are', 'was', 'were', 'my', 'our', 'me', 'us', 'you', 'please', 'show',
    'tell', 'give', 'what', 'whats', 'how', 'much', 'many', 'of', 'for', 'to', 'in', 'on', 'can', 'could',
]);

/** Ordered content words of a question, so "customers owe" and "owe customers" stay distinct. */
export function buildQuerySignature(query: string): string {
    return query
        .toLowerCase()
        .replace(/['’]/g, '')
        .split(/[^\p{L}\p{M}\p{N}]+/u)
        .filter(word => word && !QUERY_STOP_WORDS.has(word))
        .join(' ');
}

const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_.]+)(?::(inr|pct|count|text))?\}\}/g;

const POSITIVE_WORDS_RE = /\b(grew|growth|up|increased|increase|rose|higher|positive|gain|profit|profitable|surplus)\b/i;
const NEGATIVE_WORDS_RE = /\b(declined|decline|dropped|drop|down|fell|lower|negative|loss|deficit|shrunk)\b/i;
const TREND_WORDS_RE = /\b(grew|growing|growth|up|increas\w*|rose|rising|higher|improv\w*|declin\w*|drop\w*|down|fell|falling|lower|shrunk|shrank)\b/i;
/** Claims that no slot or guard can re-check against a newer snapshot. */
const UNVERIFIABLE_CLAIM_RE = /\b(best|worst|better|worse|top|highest|lowest|biggest|largest|smallest|most|least|mostly|healthy|strong|weak|good|poor|great|double[ds]?|half|twice|one|two|three|four|five|six|seven|eight|nine|ten|dozen|hundred|thousand|lakhs?|crores?)\b/i;
const ZERO_COUNT_WORDS_RE = /\b(no\s+overdue|zero\s+overdue|none\s+overdue|no\s+low[\s-]stock|zero\s+low[\s-]stock|all\s+caught\s+up)\b/i;

export function formatSlotValue(value: number | string, format: TemplateSlotFormat): string {
    if (format === 'text') {
        return String(value);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        throw new Error(`Non-finite numeric value for format ${format}`);
    }
    if (format === 'inr') {
        const sign = num < 0 ? '-' : '';
        const abs = Math.abs(num);
        const hasFraction = Math.abs(abs - Math.round(abs)) > 1e-6;
        const formatted = abs.toLocaleString('en-IN', {
            minimumFractionDigits: hasFraction ? 2 : 0,
            maximumFractionDigits: hasFraction ? 2 : 0,
        });
        return `${sign}₹${formatted}`;
    }
    if (format === 'pct') {
        const rounded = Math.round(num * 100) / 100;
        return `${rounded}%`;
    }
    // count
    return String(Math.round(num));
}

function resolveSlot(
    slotPath: string,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): { descriptor: SlotDescriptor; value: number | string } | null {
    const descriptor = SLOT_MAP.get(slotPath);
    if (!descriptor) return null;
    const raw = descriptor.resolve(snapshot, actionContext);
    if (raw === undefined || raw === null) return null;
    if (descriptor.format === 'text') {
        const str = String(raw).trim();
        if (!str) return null;
        return { descriptor, value: str };
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    return { descriptor, value: num };
}

function evaluateGuard(
    guard: TemplateGuard,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): boolean {
    const resolved = resolveSlot(guard.slot, snapshot, actionContext);
    if (!resolved || typeof resolved.value !== 'number') return false;
    const val = resolved.value;
    switch (guard.op) {
        case 'gt': return val > guard.value;
        case 'gte': return val >= guard.value;
        case 'lt': return val < guard.value;
        case 'lte': return val <= guard.value;
        case 'eq': return Math.abs(val - guard.value) < 1e-9;
        case 'neq': return Math.abs(val - guard.value) >= 1e-9;
        default: return false;
    }
}

function validateTemplateActions(
    actions: AiChatAction[] | undefined,
    actionContext: AiActionContext,
): boolean {
    if (!actions || actions.length === 0) return true;
    const allowedPages = new Set(actionContext.allowedPages ?? []);
    const knownParties = new Set(
        (actionContext.parties ?? []).map(p => p.name.trim().toLowerCase()),
    );

    for (const action of actions) {
        if (!action || typeof action !== 'object') return false;
        // Never hydrate customer PII or contact phone numbers via templates.
        if ('customerPhone' in action && action.customerPhone) return false;
        if ('partyName' in action && action.partyName) {
            if (!knownParties.has(action.partyName.trim().toLowerCase())) {
                return false;
            }
        }
        if (action.type === 'navigate' && allowedPages.size > 0 && !allowedPages.has(action.page)) {
            return false;
        }
    }
    return true;
}

export function isIntentTemplate(raw: unknown): raw is IntentTemplate {
    if (!raw || typeof raw !== 'object') return false;
    const obj = raw as Record<string, unknown>;
    return (
        obj.version === 1 &&
        (obj.kind === 'metric' || obj.kind === 'navigation') &&
        typeof obj.replyTemplate === 'string' &&
        obj.replyTemplate.trim().length > 0 &&
        Array.isArray(obj.requiredSlots) &&
        Array.isArray(obj.guards) &&
        Array.isArray(obj.domains)
    );
}

export function hydrateTemplate(
    rawTemplate: unknown,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
    query?: string,
): HydrationResult {
    if (!isIntentTemplate(rawTemplate)) {
        return { ok: false, reason: 'invalid_template', detail: 'Template schema invalid.' };
    }

    if (
        query !== undefined &&
        rawTemplate.querySignature !== undefined &&
        rawTemplate.querySignature !== buildQuerySignature(query)
    ) {
        return { ok: false, reason: 'query_mismatch', detail: 'Template answers a differently worded question.' };
    }

    // 1. Evaluate all explicit polarity / threshold guards first.
    for (const guard of rawTemplate.guards) {
        if (!evaluateGuard(guard, snapshot, actionContext)) {
            return {
                ok: false,
                reason: 'guard_failed',
                detail: `Guard failed for ${guard.slot} ${guard.op} ${guard.value}`,
            };
        }
    }

    // 2. Verify every required slot is present and valid in the live snapshot/actionContext.
    for (const slotPath of rawTemplate.requiredSlots) {
        const resolved = resolveSlot(slotPath, snapshot, actionContext);
        if (!resolved) {
            return { ok: false, reason: 'missing_slot', detail: `Missing required slot: ${slotPath}` };
        }
    }

    // 3. Hydrate all {{slot:format}} placeholders in replyTemplate.
    let missingSlot: string | null = null;
    const hydratedReply = rawTemplate.replyTemplate.replace(
        PLACEHOLDER_RE,
        (_match, slotPath: string, explicitFormat?: TemplateSlotFormat) => {
            const resolved = resolveSlot(slotPath, snapshot, actionContext);
            if (!resolved) {
                missingSlot = slotPath;
                return _match;
            }
            const fmt = explicitFormat ?? resolved.descriptor.format;
            return formatSlotValue(resolved.value, fmt);
        },
    );

    if (missingSlot) {
        return { ok: false, reason: 'missing_slot', detail: `Missing placeholder slot: ${missingSlot}` };
    }

    // Reject if any unreplaced mustache token remains.
    if (/\{\{[^}]+\}\}/.test(hydratedReply)) {
        return { ok: false, reason: 'invalid_template', detail: 'Unreplaced placeholder remained after hydration.' };
    }

    // 4. Validate actions against actionContext (no PII, no invented party names).
    if (!validateTemplateActions(rawTemplate.actionsTemplate, actionContext)) {
        return { ok: false, reason: 'unsafe_action', detail: 'Template action failed safety validation.' };
    }

    try {
        const validated = validateChatResponse({
            reply: hydratedReply,
            actions: rawTemplate.actionsTemplate,
        }, actionContext);
        if (validated.rejectedActions) {
            return { ok: false, reason: 'unsafe_action', detail: validated.rejectedActions[0]?.reason };
        }
        return { ok: true, result: validated };
    } catch (err) {
        return {
            ok: false,
            reason: 'validation_failed',
            detail: err instanceof Error ? err.message : 'Response validation failed.',
        };
    }
}

/**
 * True when template text still states something about the data that hydration
 * would not refresh: a leftover number, a product name, a trend or a ranking.
 */
function hasStaleLiteral(
    replyTemplate: string,
    usedSlots: Set<string>,
    snapshot: AiBusinessSnapshot,
): boolean {
    const literal = replyTemplate.replace(PLACEHOLDER_RE, ' ');
    if (/\p{N}/u.test(literal) || UNVERIFIABLE_CLAIM_RE.test(literal)) return true;
    if (TREND_WORDS_RE.test(literal) && !usedSlots.has('momGrowth.growthPercent')) return true;
    if (
        /\b(no|zero|none|nothing|nil|all\s+caught\s+up)\b/i.test(literal) &&
        ![...usedSlots].some(slot => slot.endsWith('Count'))
    ) return true;
    const lower = literal.toLowerCase();
    return (snapshot.topProducts ?? []).some(product => {
        const name = product.name?.trim().toLowerCase();
        return Boolean(name) && lower.includes(name);
    });
}

function escapeRegExp(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildNumberPatterns(value: number, format: TemplateSlotFormat): RegExp[] {
    const patterns: RegExp[] = [];
    if (format === 'inr') {
        const abs = Math.abs(value);
        const signPrefix = value < 0 ? '(?:-\\s*)?' : '';
        const hasFraction = Math.abs(abs - Math.round(abs)) > 1e-6;
        const inFmt = abs.toLocaleString('en-IN', {
            minimumFractionDigits: hasFraction ? 2 : 0,
            maximumFractionDigits: hasFraction ? 2 : 0,
        });
        const usFmt = abs.toLocaleString('en-US', {
            minimumFractionDigits: hasFraction ? 2 : 0,
            maximumFractionDigits: hasFraction ? 2 : 0,
        });
        const plain = hasFraction ? abs.toFixed(2) : String(Math.round(abs));
        const variants = [...new Set([inFmt, usFmt, plain])].map(escapeRegExp);
        const numGroup = `(?:${variants.join('|')})`;
        // Match currency-prefixed forms first (₹, INR, Rs., Rs)
        patterns.push(
            new RegExp(`${signPrefix}(?:₹|INR\\s*|Rs\\.?\\s*)${numGroup}(?!\\d)`, 'gi'),
        );
    } else if (format === 'pct') {
        const rounded = Math.round(value * 100) / 100;
        const variants = [...new Set([String(rounded), rounded.toFixed(1), rounded.toFixed(2)])].map(escapeRegExp);
        patterns.push(new RegExp(`(?<!\\d)(?:${variants.join('|')})\\s*%`, 'g'));
    } else if (format === 'count') {
        // Only match counts >= 1 with word boundaries to avoid colliding with incidental digits.
        if (Math.round(value) >= 1) {
            patterns.push(new RegExp(`(?<![\\d.,₹])${escapeRegExp(String(Math.round(value)))}(?![\\d.,%])`, 'g'));
        }
    }
    return patterns;
}

function deriveGuardsForSlots(
    reply: string,
    usedSlots: Set<string>,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): TemplateGuard[] {
    const guards: TemplateGuard[] = [];
    const hasPositive = POSITIVE_WORDS_RE.test(reply);
    const hasNegative = NEGATIVE_WORDS_RE.test(reply);
    const hasZeroCount = ZERO_COUNT_WORDS_RE.test(reply);

    const signedSlots = [
        'momGrowth.growthPercent',
        'sales.netProfit',
        'sales.grossProfit',
        'sales.netMarginPct',
        'sales.grossMarginPct',
    ];

    for (const slotPath of signedSlots) {
        if (!usedSlots.has(slotPath)) continue;
        const resolved = resolveSlot(slotPath, snapshot, actionContext);
        if (!resolved || typeof resolved.value !== 'number') continue;

        if (resolved.value > 0 && hasPositive) {
            guards.push({ slot: slotPath, op: 'gt', value: 0 });
        } else if (resolved.value < 0 && hasNegative) {
            guards.push({ slot: slotPath, op: 'lt', value: 0 });
        } else if (resolved.value >= 0 && slotPath.endsWith('Profit') && /\bprofit\b/i.test(reply)) {
            guards.push({ slot: slotPath, op: 'gte', value: 0 });
        } else if (resolved.value < 0) {
            guards.push({ slot: slotPath, op: 'lt', value: 0 });
        } else if (resolved.value > 0) {
            guards.push({ slot: slotPath, op: 'gte', value: 0 });
        }
    }

    const countSlots = [
        'receivables.overdueInvoiceCount',
        'payables.overdueBillCount',
        'inventory.lowStockProductCount',
        'inventory.slowMovingProductCount',
    ];
    for (const slotPath of countSlots) {
        if (!usedSlots.has(slotPath)) continue;
        const resolved = resolveSlot(slotPath, snapshot, actionContext);
        if (!resolved || typeof resolved.value !== 'number') continue;
        if (resolved.value === 0 && hasZeroCount) {
            guards.push({ slot: slotPath, op: 'eq', value: 0 });
        } else if (resolved.value > 0) {
            guards.push({ slot: slotPath, op: 'gt', value: 0 });
        }
    }

    return guards;
}

/**
 * Attempt to parameterize a deterministic single-turn chat response into a
 * reusable Tier 2 intent template with typed slot placeholders and explicit
 * polarity/threshold guards.
 *
 * Returns null for open-ended analysis, mutating actions, or responses that
 * cannot be safely parameterized without ambiguity.
 */
export function extractIntentTemplate(
    query: string,
    result: AiChatResult,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): IntentTemplate | null {
    const trimmedQuery = query.trim();
    if (!trimmedQuery || !result.reply?.trim()) return null;

    // A reply that promises an action the server refused must not be replayed.
    if (result.rejectedActions?.length) return null;

    const actions = result.actions ?? [];
    // Never template mutating/transactional actions or party-specific workflows.
    if (actions.some(a => !SAFE_NAVIGATION_ACTIONS.has(a.type))) {
        return null;
    }

    // Do not template replies that mention customer phone numbers or specific parties.
    if (/\b\d{10}\b/.test(result.reply)) return null;
    for (const party of actionContext.parties ?? []) {
        const name = party.name?.trim();
        if (name && name.length >= 3 && result.reply.toLowerCase().includes(name.toLowerCase())) {
            return null;
        }
    }

    // Pure navigation / filter query with no snapshot figures required.
    const isNavigationOnly = actions.length > 0 && !/[₹%]|\bINR\b|\bRs\.?\b/i.test(result.reply);
    if (isNavigationOnly) {
        if (hasStaleLiteral(result.reply, new Set(), snapshot)) return null;
        const template: IntentTemplate = {
            version: 1,
            kind: 'navigation',
            querySignature: buildQuerySignature(trimmedQuery),
            replyTemplate: result.reply,
            actionsTemplate: actions,
            requiredSlots: [],
            guards: [],
            domains: ['actions'],
        };
        return hydrateTemplate(template, snapshot, actionContext).ok ? template : null;
    }

    // Build frequency map of numeric values across slots to skip ambiguous collisions
    // (e.g. if revenueExTax === grossProfit === 50000 when cogs === 0).
    const valueCounts = new Map<string, number>();
    const resolvedNumericSlots: Array<{ descriptor: SlotDescriptor; value: number }> = [];
    for (const descriptor of SLOT_DESCRIPTORS) {
        if (descriptor.format === 'text') continue;
        const resolved = resolveSlot(descriptor.path, snapshot, actionContext);
        if (!resolved || typeof resolved.value !== 'number') continue;
        const key = `${descriptor.format}:${resolved.value}`;
        valueCounts.set(key, (valueCounts.get(key) ?? 0) + 1);
        resolvedNumericSlots.push({ descriptor, value: resolved.value });
    }

    // Prioritize currency & percentage slots first, then counts (longest/largest values first).
    const formatPriority: Record<TemplateSlotFormat, number> = { inr: 0, pct: 1, count: 2, text: 3 };
    resolvedNumericSlots.sort((a, b) => {
        const pDiff = formatPriority[a.descriptor.format] - formatPriority[b.descriptor.format];
        if (pDiff !== 0) return pDiff;
        return Math.abs(b.value) - Math.abs(a.value);
    });

    let replyTemplate = result.reply;
    const usedSlots = new Set<string>();
    const usedDomains = new Set<SemanticCacheDomain>();

    for (const { descriptor, value } of resolvedNumericSlots) {
        const freqKey = `${descriptor.format}:${value}`;
        if ((valueCounts.get(freqKey) ?? 0) > 1) {
            continue; // ambiguous numeric value shared by multiple snapshot fields
        }
        const patterns = buildNumberPatterns(value, descriptor.format);
        let replaced = false;
        for (const pattern of patterns) {
            if (pattern.test(replyTemplate)) {
                pattern.lastIndex = 0;
                replyTemplate = replyTemplate.replace(pattern, `{{${descriptor.path}:${descriptor.format}}}`);
                replaced = true;
                break;
            }
        }
        if (replaced) {
            usedSlots.add(descriptor.path);
            usedDomains.add(descriptor.domain);
        }
    }

    if (usedSlots.size === 0) {
        return null;
    }

    // Also parameterize period label if mentioned verbatim in the reply.
    if (snapshot.period && snapshot.period.length >= 3) {
        const periodRe = new RegExp(escapeRegExp(snapshot.period), 'g');
        if (periodRe.test(replyTemplate)) {
            replyTemplate = replyTemplate.replace(periodRe, '{{period:text}}');
            usedSlots.add('period');
        }
    }

    if (hasStaleLiteral(replyTemplate, usedSlots, snapshot)) return null;

    const guards = deriveGuardsForSlots(result.reply, usedSlots, snapshot, actionContext);

    const template: IntentTemplate = {
        version: 1,
        kind: 'metric',
        querySignature: buildQuerySignature(trimmedQuery),
        replyTemplate,
        ...(actions.length > 0 ? { actionsTemplate: actions } : {}),
        requiredSlots: [...usedSlots],
        guards,
        domains: [...usedDomains].sort(),
    };

    // Round-trip verification before caching the template.
    const verified = hydrateTemplate(template, snapshot, actionContext);
    if (!verified.ok) {
        return null;
    }

    return template;
}
