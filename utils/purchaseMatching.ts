import { ProductType, Supplier } from '../types.js';

/**
 * Scored fuzzy matching for OCR/CSV-sourced supplier and product names.
 *
 * Replaces the old first-match-wins `includes()` probes, where OCR noise
 * like "a" matched the first supplier in array order and "Exide" arbitrarily
 * picked whichever of several Exide variants came first. Candidates now must
 * CLEAR a similarity threshold AND beat the runner-up by a margin; otherwise
 * the item is routed to the unmatched flow for manual selection.
 *
 * Acceptance rules:
 *  - exact (normalized) equality always wins deterministically;
 *  - otherwise best score ≥ ACCEPT_SCORE and (best − runner-up) ≥ MARGIN,
 *    or there is only one candidate above a weak floor.
 */

const ACCEPT_SCORE = 0.58;
const MARGIN = 0.1;
const AMBIGUOUS_FLOOR = 0.45;

export function normalizeName(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokenize(normalized: string): string[] {
    return normalized.split(' ').filter(Boolean);
}

/** Battery-domain discriminative attributes: capacity, voltage, tech, use-case. */
const ATTRIBUTE_PATTERN = /\b(\d+\s?ah|\d+\s?v|c\d{1,2}|lithium|ion|tubular|flat|plate|smf|gel|solar|inverter)\b/g;

interface StructuredBatteryAttrs {
    capacities: Set<string>;
    voltages: Set<string>;
    cRatings: Set<string>;
    technologies: Set<string>;
}

const CAPACITY_RE = /\b(\d+)\s?ah\b/g;
const VOLTAGE_RE = /\b(\d+)\s?v\b/g;
const CRATING_RE = /\b(c\d{1,2})\b/g;
const TECH_RE = /\b(lithium|tubular|flat\s+plate|flat|smf|gel)\b/g;

function extractAttributes(normalized: string): Set<string> {
    const attrs = new Set<string>();
    for (const m of normalized.matchAll(ATTRIBUTE_PATTERN)) {
        attrs.add(m[0].replace(/\s+/g, ''));
    }
    return attrs;
}

function extractStructuredAttrs(normalized: string): StructuredBatteryAttrs {
    const capacities = new Set<string>();
    const voltages = new Set<string>();
    const cRatings = new Set<string>();
    const technologies = new Set<string>();

    for (const m of normalized.matchAll(CAPACITY_RE)) capacities.add(`${m[1]}ah`);
    for (const m of normalized.matchAll(VOLTAGE_RE)) voltages.add(`${m[1]}v`);
    for (const m of normalized.matchAll(CRATING_RE)) cRatings.add(m[1]);
    for (const m of normalized.matchAll(TECH_RE)) {
        const raw = m[1].replace(/\s+/g, ' ');
        technologies.add(raw === 'flat plate' ? 'flat' : raw);
    }

    return { capacities, voltages, cRatings, technologies };
}

function hasDisjointConflict(a: Set<string>, b: Set<string>): boolean {
    if (a.size === 0 || b.size === 0) return false;
    for (const v of a) {
        if (b.has(v)) return false;
    }
    return true;
}

export function normalizeGstin(gstin?: string): string {
    return (gstin ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function normalizeHsn(hsn?: string): string {
    return (hsn ?? '').replace(/[^0-9]/g, '');
}

function hsnAdjustment(needleHsn?: string, candidateHsn?: string): number {
    const n = normalizeHsn(needleHsn);
    const c = normalizeHsn(candidateHsn);
    if (n.length < 4 || c.length < 4) return 0;
    if (n === c || n.startsWith(c) || c.startsWith(n)) return 0.08;
    if (n.slice(0, 4) === c.slice(0, 4)) return 0.04;
    return -0.2;
}

/**
 * Builds the canonical searchable text for a ProductType, incorporating
 * `specifications` (capacity, voltage, technology, cRating) that may not be
 * repeated verbatim in `name`.
 */
export function buildProductMatchText(product: ProductType): string {
    const base = `${product.brandName ?? ''} ${product.name ?? ''}`.trim();
    const baseNorm = normalizeName(base);
    const specs = product.specifications;
    if (!specs || typeof specs !== 'object') return base;

    const extras: string[] = [];
    for (const val of [specs.capacity, specs.voltage, specs.technology, specs.cRating]) {
        if (!val || typeof val !== 'string') continue;
        const trimmed = val.trim();
        if (!trimmed || trimmed.toUpperCase() === 'N/A') continue;
        const valNorm = normalizeName(trimmed);
        if (valNorm && !baseNorm.includes(valNorm)) {
            extras.push(trimmed);
        }
    }
    return extras.length > 0 ? `${base} ${extras.join(' ')}` : base;
}

function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Array<number>(b.length + 1);
    let curr = new Array<number>(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        curr[0] = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= b.length; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        }
        [prev, curr] = [curr, prev];
    }
    return prev[b.length];
}

function levenshteinRatio(a: string, b: string): number {
    const maxLen = Math.max(a.length, b.length);
    return maxLen === 0 ? 1 : 1 - levenshtein(a, b) / maxLen;
}

export interface PairScore { score: number }

/**
 * Similarity in [0,1]: token overlap + edit-distance blend, with bonuses for
 * meaningful containment and shared battery attributes (150Ah / 12V / C10 /
 * tubular / lithium…) and strong penalties when both strings specify
 * conflicting battery specs (e.g. 150Ah vs 100Ah, 12V vs 24V, Tubular vs Lithium).
 */
export function scorePair(needle: string, candidate: string): number {
    const n = normalizeName(needle);
    const c = normalizeName(candidate);
    if (!n || !c) return 0;
    if (n === c) return 1;

    const nTokens = new Set(tokenize(n));
    const cTokens = new Set(tokenize(c));
    let intersection = 0;
    for (const t of nTokens) if (cTokens.has(t)) intersection++;
    const union = nTokens.size + cTokens.size - intersection;
    const jaccard = union === 0 ? 0 : intersection / union;
    const levR = levenshteinRatio(n, c);

    let score = 0.55 * jaccard + 0.45 * levR;

    // A meaningful needle fully contained in the candidate is a strong signal.
    if (n.length >= 5 && c.includes(n)) {
        score = Math.max(score, 0.78);
    }

    // Shared domain attributes are highly discriminative between SKUs.
    const nAttrs = extractAttributes(n);
    const cAttrs = extractAttributes(c);
    let sharedAttrs = 0;
    for (const a of nAttrs) if (cAttrs.has(a)) sharedAttrs++;
    score = Math.min(0.98, score + Math.min(0.3, sharedAttrs * 0.15));

    // Penalize explicit battery attribute conflicts so e.g. 150Ah never matches 100Ah
    // and 24V never matches 12V.
    const nStruct = extractStructuredAttrs(n);
    const cStruct = extractStructuredAttrs(c);
    let conflictPenalty = 0;
    const hardSpecConflict =
        hasDisjointConflict(nStruct.capacities, cStruct.capacities) ||
        hasDisjointConflict(nStruct.voltages, cStruct.voltages);
    if (hasDisjointConflict(nStruct.capacities, cStruct.capacities)) conflictPenalty += 0.5;
    if (hasDisjointConflict(nStruct.voltages, cStruct.voltages)) conflictPenalty += 0.5;
    if (hasDisjointConflict(nStruct.technologies, cStruct.technologies)) conflictPenalty += 0.45;
    if (hasDisjointConflict(nStruct.cRatings, cStruct.cRatings)) conflictPenalty += 0.25;
    score -= conflictPenalty;
    if (hardSpecConflict) {
        score = Math.min(score, 0.45);
    }

    return Math.max(0, Math.min(0.98, score));
}

export interface ScoredCandidate<T> {
    item: T;
    score: number;
}

function bestMatches<T>(needle: string, candidates: T[], scoreOf: (item: T) => number): ScoredCandidate<T>[] {
    return candidates
        .map(item => ({ item, score: scoreOf(item) }))
        .sort((a, b) => b.score - a.score);
}

function acceptBest<T>(ranked: ScoredCandidate<T>[]): T | undefined {
    const best = ranked[0];
    if (!best) return undefined;

    // Exact normalized match is deterministic — no ambiguity check needed.
    if (best.score >= 1) return best.item;

    if (best.score < ACCEPT_SCORE) return undefined;

    const runnerUp = ranked[1];
    if (!runnerUp || runnerUp.score < AMBIGUOUS_FLOOR) return best.item;
    // Two plausible candidates within the margin → refuse to guess.
    return best.score - runnerUp.score >= MARGIN ? best.item : undefined;
}

export function rankSupplierCandidates(
    suppliers: Supplier[],
    name: string,
    gstin?: string,
    limit = 5,
): { match?: Supplier; matchedByGstin: boolean; candidates: ScoredCandidate<Supplier>[] } {
    const normGstin = normalizeGstin(gstin);
    if (normGstin.length >= 15) {
        const byGstin = suppliers.find(s => normalizeGstin(s.gstin) === normGstin);
        if (byGstin) {
            return { match: byGstin, matchedByGstin: true, candidates: [{ item: byGstin, score: 1 }] };
        }
    }

    const trimmed = (name ?? '').trim();
    if (!trimmed) return { matchedByGstin: false, candidates: [] };

    const ranked = bestMatches(trimmed, suppliers, s => scorePair(trimmed, s.name));
    const match = acceptBest(ranked);
    return {
        match,
        matchedByGstin: false,
        candidates: ranked.filter(c => c.score >= 0.3).slice(0, limit),
    };
}

export function rankProductCandidates(
    productTypes: ProductType[],
    name: string,
    hsnCode?: string,
    limit = 5,
): { match?: ProductType; candidates: ScoredCandidate<ProductType>[] } {
    const trimmed = (name ?? '').trim();
    if (!trimmed) return { candidates: [] };

    const ranked = bestMatches(trimmed, productTypes, p => {
        const base = scorePair(trimmed, buildProductMatchText(p));
        if (base <= 0) return 0;
        if (base >= 1) return 1;
        const adj = hsnAdjustment(hsnCode, p.hsnCode);
        return Math.max(0, Math.min(0.99, base + adj));
    });
    const match = acceptBest(ranked);
    return {
        match,
        candidates: ranked.filter(c => c.score >= 0.3).slice(0, limit),
    };
}

export function findSupplier(suppliers: Supplier[], name: string, gstin?: string): Supplier | undefined {
    return rankSupplierCandidates(suppliers, name, gstin, 2).match;
}

export function findProduct(productTypes: ProductType[], name: string, hsnCode?: string): ProductType | undefined {
    return rankProductCandidates(productTypes, name, hsnCode, 2).match;
}
