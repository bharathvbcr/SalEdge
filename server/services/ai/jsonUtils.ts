import type {
    AiActionContext,
    AiChatAction,
    AiChatResult,
    AiInsightsResult,
    ExpenseCategory,
    Page,
    PaymentMethod,
    PurchaseExtractionResult,
    RejectedAiAction,
    ReportPeriodPreference,
} from '../../../types.js';

const VALID_PAGES: Page[] = [
    'Dashboard', 'Sales', 'Purchases', 'Banking', 'Customers', 'Products',
    'Expenses', 'Charging Services', 'Warranty', 'Reports', 'Settings', 'Mobile',
];

const EXPENSE_CATEGORIES: ExpenseCategory[] = [
    'Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other',
];

const PAYMENT_METHODS: PaymentMethod[] = ['Cash', 'Card', 'UPI', 'Bank Transfer'];

const VOUCHER_METHODS: PaymentVoucherMethod[] = ['Cash', 'Card', 'UPI', 'Bank Transfer', 'Cheque'];

const REPORT_PERIODS: ReportPeriodPreference[] = [
    'today', 'last7', 'last30', 'this_week', 'prev_week',
    'month', 'prev_month', 'this_year', 'prev_year',
];

const SAFE_MALFORMED_REPLY = 'Sorry, I could not format that response cleanly. Please try rephrasing your request.';

function normalizeEnumToken(val: unknown): string {
    return String(val ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, ' ');
}

function matchEnum<T extends string>(val: unknown, allowed: readonly T[]): T | undefined {
    const token = normalizeEnumToken(val);
    if (!token) return undefined;
    return allowed.find(item => normalizeEnumToken(item) === token);
}

function optionalString(val: unknown): string | undefined {
    if (val === undefined || val === null) return undefined;
    const s = String(val).trim();
    return s || undefined;
}

function requireString(obj: Record<string, unknown>, key: string): string {
    const s = optionalString(obj[key]);
    if (!s) throw new Error(`Action missing ${key}.`);
    return s;
}

function optionalNumber(val: unknown): number | undefined {
    if (val === undefined || val === null) return undefined;
    const n = Number(val);
    if (!Number.isFinite(n)) return undefined;
    return n;
}

// Hallucinated figures must never reach the books in one tap: amounts above
// this ceiling are rejected outright (the UI offers forms for large entries).
const MAX_ACTION_AMOUNT = Number(process.env.AI_MAX_ACTION_AMOUNT) || 1_000_000;

function requirePositiveAmount(val: unknown, field: string): number {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${field}.`);
    if (n > MAX_ACTION_AMOUNT) {
        throw new Error(`${field} exceeds the one-click action limit (${MAX_ACTION_AMOUNT}) — use the form instead.`);
    }
    return n;
}

function parseExpenseCategory(val: unknown, required = true): ExpenseCategory | undefined {
    if (val === undefined || val === null || String(val).trim() === '') {
        if (required) throw new Error('Invalid expense category.');
        return undefined;
    }
    const cat = matchEnum(val, EXPENSE_CATEGORIES);
    if (!cat) throw new Error(`Invalid expense category: ${String(val).trim()}.`);
    return cat;
}

function parsePaymentMethod(val: unknown): PaymentMethod | undefined {
    if (val === undefined || val === null || String(val).trim() === '') return undefined;
    const m = matchEnum(val, PAYMENT_METHODS);
    if (!m) throw new Error(`Invalid payment method: ${String(val).trim()}.`);
    return m;
}

function parseVoucherMethod(val: unknown): PaymentVoucherMethod | undefined {
    if (val === undefined || val === null || String(val).trim() === '') return undefined;
    const m = matchEnum(val, VOUCHER_METHODS);
    if (!m) throw new Error(`Invalid voucher method: ${String(val).trim()}.`);
    return m;
}

type PaymentVoucherMethod = 'Cash' | 'Card' | 'UPI' | 'Bank Transfer' | 'Cheque';

function parsePage(val: unknown, actionContext?: AiActionContext): Page {
    const page = matchEnum(val, VALID_PAGES);
    if (!page) throw new Error(`Invalid page: ${String(val ?? '').trim() || 'empty'}.`);
    if (actionContext?.allowedPages && !actionContext.allowedPages.includes(page)) {
        throw new Error(`Page "${page}" is not allowed for your role.`);
    }
    return page;
}

function parseReportPeriod(val: unknown): ReportPeriodPreference | undefined {
    if (val === undefined || val === null || String(val).trim() === '') return undefined;
    const p = matchEnum(val, REPORT_PERIODS);
    if (!p) throw new Error(`Invalid report period: ${String(val).trim()}.`);
    return p;
}

function parsePartyType(val: unknown): 'Customer' | 'Supplier' {
    const t = matchEnum(val, ['Customer', 'Supplier'] as const);
    if (!t) throw new Error(`Invalid party type: ${String(val ?? '').trim() || 'empty'}.`);
    return t;
}

function parseVoucherType(val: unknown): 'Receipt' | 'Payment' {
    const t = matchEnum(val, ['Receipt', 'Payment'] as const);
    if (!t) throw new Error(`Invalid voucher type: ${String(val ?? '').trim() || 'empty'}.`);
    return t;
}

function namesAgree(contextName: string, claimedName: string | undefined): boolean {
    const claimed = claimedName?.trim().toLowerCase();
    if (!claimed) return true;
    const known = contextName.trim().toLowerCase();
    return known.includes(claimed) || claimed.includes(known);
}

function bindPartyFromContext(
    partyType: 'Customer' | 'Supplier' | undefined,
    partyName: string | undefined,
    partyId: string | undefined,
    actionContext?: AiActionContext,
): { partyId?: string; partyName?: string } {
    const parties = actionContext?.parties;
    if (!parties || parties.length === 0) {
        return { partyId, partyName };
    }

    const pool = partyType ? parties.filter(p => p.type === partyType) : parties;

    // 1. Exact local ID match (e.g. supplier id or full "Name|Phone" customer id)
    if (partyId) {
        const exactById = pool.find(p => p.id === partyId);
        // A model that pairs one party's id with another's name is guessing: trust neither, let the name resolve.
        if (exactById && namesAgree(exactById.name, partyName)) {
            return { partyId: exactById.id, partyName: exactById.name };
        }

        // 2. Scrubbed cloud ID fallback (e.g. "Rajesh|" after scrubContactPii stripped the phone).
        // Only bind when there is a single unambiguous exact match; otherwise leave partyId
        // undefined so the client inline disambiguation picker handles it safely.
        if (partyId.endsWith('|')) {
            const scrubbedName = partyId.slice(0, -1).trim().toLowerCase();
            if (scrubbedName) {
                const scrubbedMatches = pool.filter(
                    p => p.name.trim().toLowerCase() === scrubbedName || p.id.toLowerCase().startsWith(partyId.toLowerCase()),
                );
                if (scrubbedMatches.length === 1) {
                    return { partyId: scrubbedMatches[0].id, partyName: scrubbedMatches[0].name };
                }
                return { partyId: undefined, partyName: partyName ?? partyId.slice(0, -1).trim() };
            }
        }
    }

    // 3. Name-only exact match fallback (only bind when unambiguous).
    // If 0 matches exist, leave partyId undefined and preserve partyName so customers
    // outside the 50-party context cap still resolve through the local client picker.
    if (partyName) {
        const normalized = partyName.trim().toLowerCase();
        const exactByName = pool.filter(p => p.name.trim().toLowerCase() === normalized);
        if (exactByName.length === 1) {
            return { partyId: exactByName[0].id, partyName: exactByName[0].name };
        }
    }

    return { partyId: undefined, partyName };
}

function validateAction(raw: unknown, actionContext?: AiActionContext): AiChatAction {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid action.');
    const obj = raw as Record<string, unknown>;
    const type = String(obj.type ?? '').trim().toLowerCase();

    switch (type) {
        case 'navigate':
            return { type: 'navigate', page: parsePage(obj.page, actionContext) };
        case 'add_expense':
            return {
                type: 'add_expense',
                date: optionalString(obj.date),
                category: parseExpenseCategory(obj.category)!,
                description: requireString(obj, 'description'),
                amount: requirePositiveAmount(obj.amount, 'amount'),
                method: parsePaymentMethod(obj.method),
            };
        case 'add_payment_voucher': {
            const partyType = parsePartyType(obj.partyType);
            const rawPartyName = requireString(obj, 'partyName');
            const rawPartyId = optionalString(obj.partyId);
            const bound = bindPartyFromContext(partyType, rawPartyName, rawPartyId, actionContext);
            return {
                type: 'add_payment_voucher',
                voucherType: parseVoucherType(obj.voucherType),
                partyType,
                partyName: bound.partyName ?? rawPartyName,
                ...(bound.partyId ? { partyId: bound.partyId } : {}),
                amount: requirePositiveAmount(obj.amount, 'amount'),
                method: parseVoucherMethod(obj.method),
                date: optionalString(obj.date),
                referenceNumber: optionalString(obj.referenceNumber),
                notes: optionalString(obj.notes),
            };
        }
        case 'open_expense_form':
            return {
                type: 'open_expense_form',
                date: optionalString(obj.date),
                category: parseExpenseCategory(obj.category, false),
                description: optionalString(obj.description),
                amount: optionalNumber(obj.amount),
                method: parsePaymentMethod(obj.method),
            };
        case 'open_voucher_form': {
            const partyType = obj.partyType ? parsePartyType(obj.partyType) : undefined;
            const rawPartyName = optionalString(obj.partyName);
            const rawPartyId = optionalString(obj.partyId);
            const bound = bindPartyFromContext(partyType, rawPartyName, rawPartyId, actionContext);
            return {
                type: 'open_voucher_form',
                voucherType: parseVoucherType(obj.voucherType),
                partyType,
                partyName: bound.partyName,
                ...(bound.partyId ? { partyId: bound.partyId } : {}),
                amount: optionalNumber(obj.amount),
                method: parseVoucherMethod(obj.method),
                date: optionalString(obj.date),
                referenceNumber: optionalString(obj.referenceNumber),
                notes: optionalString(obj.notes),
            };
        }
        case 'open_sale':
            return {
                type: 'open_sale',
                customerName: optionalString(obj.customerName),
                customerPhone: optionalString(obj.customerPhone),
                vehicleNumber: optionalString(obj.vehicleNumber),
                vehicleModel: optionalString(obj.vehicleModel),
                saleCategory: optionalString(obj.saleCategory),
            };
        case 'open_service_job':
            return { type: 'open_service_job' };
        case 'inventory_search':
            return {
                type: 'inventory_search',
                query: optionalString(obj.query),
                lowStockOnly: obj.lowStockOnly === true || obj.lowStockOnly === 'true',
            };
        case 'warranty_search':
            return { type: 'warranty_search', query: requireString(obj, 'query') };
        case 'reports_filter':
            return {
                type: 'reports_filter',
                period: parseReportPeriod(obj.period),
                firmId: optionalString(obj.firmId),
            };
        case 'view_receipt':
            return { type: 'view_receipt', transactionId: requireString(obj, 'transactionId') };
        default:
            throw new Error(`Unknown action type: ${type || 'empty'}`);
    }
}

function extractRawActionType(raw: unknown): string {
    if (raw && typeof raw === 'object' && 'type' in raw) {
        const t = optionalString((raw as Record<string, unknown>).type);
        if (t) return t;
    }
    return 'unknown';
}

export function validateChatResponse(raw: unknown, actionContext?: AiActionContext): AiChatResult {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Invalid chat response.');
    }
    const obj = raw as Record<string, unknown>;
    const reply = optionalString(obj.reply);
    if (!reply) throw new Error('Chat response missing reply.');

    const existingRejected: RejectedAiAction[] = Array.isArray(obj.rejectedActions)
        ? obj.rejectedActions
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
            .map(r => ({
                type: optionalString(r.type) ?? 'unknown',
                reason: optionalString(r.reason) ?? 'Invalid action.',
            }))
        : [];

    const actionsRaw = obj.actions;
    if (actionsRaw === undefined || actionsRaw === null) {
        return existingRejected.length > 0 ? { reply, rejectedActions: existingRejected } : { reply };
    }
    if (!Array.isArray(actionsRaw)) {
        throw new Error('Chat actions must be an array.');
    }

    const actions: AiChatAction[] = [];
    const rejectedActions: RejectedAiAction[] = [...existingRejected];
    actionsRaw.forEach((a) => {
        try {
            actions.push(validateAction(a, actionContext));
        } catch (err) {
            rejectedActions.push({
                type: extractRawActionType(a),
                reason: err instanceof Error ? err.message : 'Invalid action.',
            });
        }
    });

    return {
        reply,
        ...(actions.length > 0 ? { actions } : {}),
        ...(rejectedActions.length > 0 ? { rejectedActions } : {}),
    };
}

function looksLikeJsonPayload(text: string): boolean {
    if (/^\s*(?:```|[\[{])/.test(text)) return true;
    if (text.includes('{') && (text.includes('}') || text.includes('"'))) return true;
    return false;
}

export function parseChatResponseText(text: string, actionContext?: AiActionContext): AiChatResult {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Empty response from AI.');
    try {
        return validateChatResponse(parseJsonFromText(trimmed), actionContext);
    } catch {
        if (looksLikeJsonPayload(trimmed)) {
            return { reply: SAFE_MALFORMED_REPLY };
        }
        return { reply: trimmed };
    }
}

export function parseJsonFromText(text: string): unknown {
    const trimmed = text.trim();

    // Closed fences; also tolerate a TRUNCATED response that opened but never
    // closed its fence.
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    let candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
    if (!fenceMatch && candidate.startsWith('```')) {
        candidate = candidate.replace(/^```(?:json)?\s*/i, '');
    }

    if (candidate.includes('{')) {
        try {
            const start = candidate.indexOf('{');
            const end = candidate.lastIndexOf('}');
            if (start !== -1 && end > start) {
                return JSON.parse(candidate.slice(start, end + 1));
            }
        } catch { /* fall through to balanced-brace repair */ }

        // Last resort: parse the largest balanced {...} span, ignoring
        // trailing prose after truncated JSON. Repair output can still be
        // unparseable — surface a CLEAN error, never a raw SyntaxError.
        const repaired = extractBalancedJson(candidate);
        if (repaired !== null) {
            try {
                return JSON.parse(repaired);
            } catch {
                throw new Error('AI response did not contain valid JSON.');
            }
        }
    }

    throw new Error('AI response did not contain valid JSON.');
}

function extractBalancedJson(text: string): string | null {
    const start = text.indexOf('{');
    if (start === -1) return null;
    const openStack: string[] = [];
    let inString = false;
    let escaped = false;
    let closedAtIndex: number | null = null;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') openStack.push('}');
        else if (ch === '[') openStack.push(']');
        else if (ch === '}' || ch === ']') {
            // Tolerate mismatched closers from sloppy model output.
            if (openStack[openStack.length - 1] === ch) openStack.pop();
            if (openStack.length === 0 && closedAtIndex === null) closedAtIndex = i;
        }
    }

    // A fully-closed object exists — return exactly it, ignoring trailing prose.
    if (closedAtIndex !== null) {
        return text.slice(start, closedAtIndex + 1);
    }

    // Unterminated structure (truncated generation): close every open
    // container in reverse order so the caller gets partial data instead of a
    // hard failure. Braces AND brackets are tracked — closing only braces
    // leaves `[{...` syntactically invalid.
    let repaired = text.slice(start);
    if (inString) repaired += '"';
    repaired = repaired.replace(/[:,\s]*$/, '');
    repaired += openStack.reverse().join('');
    return repaired;
}

// Bounds for LLM-supplied purchase figures: hallucinated or injected values
// must be rejected before they reach the books.
const MAX_QUANTITY = 10_000;
const MAX_PRICE = 10_000_000;
const MAX_TAX_RATE = 28.5; // highest Indian GST slab + margin
const MAX_ITEMS = 500;

const MONTH_NAMES: Record<string, number> = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
};

function formatIsoDate(year: number, month: number, day: number): string | undefined {
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
        return undefined;
    }
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
        d.getUTCFullYear() !== year ||
        d.getUTCMonth() !== month - 1 ||
        d.getUTCDate() !== day
    ) {
        return undefined;
    }
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function normalizeInvoiceDate(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const text = String(raw).trim();
    if (!text) return undefined;

    // ISO YYYY-MM-DD or YYYY/MM/DD (with optional time suffix)
    const isoMatch = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
    if (isoMatch) {
        return formatIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    }

    // Regional DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY (or 2-digit year).
    // If the second component exceeds 12, treat as MM/DD/YYYY.
    const dmyMatch = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
    if (dmyMatch) {
        const first = Number(dmyMatch[1]);
        const second = Number(dmyMatch[2]);
        const yearRaw = Number(dmyMatch[3]);
        const year = dmyMatch[3]!.length === 2 ? 2000 + yearRaw : yearRaw;
        if (second > 12 && first <= 12) {
            return formatIsoDate(year, first, second);
        }
        return formatIsoDate(year, second, first);
    }

    // Named month: "15 Aug 2026", "05-Aug-2026", "15 August 26"
    const dMonY = text.match(/^(\d{1,2})[\s,-]+([A-Za-z]+)[\s,-]+(\d{2}|\d{4})$/);
    if (dMonY) {
        const month = MONTH_NAMES[dMonY[2]!.toLowerCase()];
        if (month) {
            const yearRaw = Number(dMonY[3]);
            const year = dMonY[3]!.length === 2 ? 2000 + yearRaw : yearRaw;
            return formatIsoDate(year, month, Number(dMonY[1]));
        }
    }

    // Named month first: "Aug 15, 2026"
    const monDY = text.match(/^([A-Za-z]+)[\s.-]+(\d{1,2}),?[\s-]+(\d{2}|\d{4})$/);
    if (monDY) {
        const month = MONTH_NAMES[monDY[1]!.toLowerCase()];
        if (month) {
            const yearRaw = Number(monDY[3]);
            const year = monDY[3]!.length === 2 ? 2000 + yearRaw : yearRaw;
            return formatIsoDate(year, month, Number(monDY[2]));
        }
    }

    return undefined;
}

export function validatePurchaseExtraction(raw: unknown): PurchaseExtractionResult {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Invalid extraction response.');
    }
    const obj = raw as Record<string, unknown>;
    // Normalize LLM-reported confidence case-insensitively with 'low' fallback.
    const rawConfidence = typeof obj.confidence === 'string' ? obj.confidence.trim().toLowerCase() : '';
    let confidence: 'high' | 'medium' | 'low' =
        rawConfidence === 'high' || rawConfidence === 'medium' || rawConfidence === 'low'
            ? rawConfidence
            : 'low';

    const warnings = Array.isArray(obj.warnings) ? obj.warnings.map(w => String(w)).slice(0, 20) : [];
    const pushWarning = (msg: string) => {
        if (warnings.length < 30) warnings.push(msg);
    };

    const itemsRaw = Array.isArray(obj.items) ? obj.items.slice(0, MAX_ITEMS) : [];
    const items = itemsRaw.map((item, idx) => {
        if (!item || typeof item !== 'object') {
            throw new Error(`Invalid item at index ${idx}.`);
        }
        const row = item as Record<string, unknown>;
        const description = String(row.description ?? '').trim();
        const quantity = finiteOrUndefined(row.quantity);
        const unitPriceRaw = finiteOrUndefined(row.unitPrice);

        if (!description) throw new Error(`Item ${idx + 1}: missing description.`);
        if (quantity === undefined || quantity < 1 || quantity > MAX_QUANTITY) {
            throw new Error(`Item ${idx + 1}: invalid quantity.`);
        }
        if (unitPriceRaw !== undefined && (unitPriceRaw < 0 || unitPriceRaw > MAX_PRICE)) {
            throw new Error(`Item ${idx + 1}: invalid unit price.`);
        }

        let unitPrice: number;
        if (unitPriceRaw === undefined || unitPriceRaw === 0) {
            unitPrice = 0;
            pushWarning(`Item ${idx + 1} ("${description}"): missing or zero unit price — enter rate before committing.`);
        } else {
            unitPrice = unitPriceRaw;
        }

        const mrp = finiteOrUndefined(row.mrp);
        const cgstRaw = finiteOrUndefined(row.cgstRate);
        const sgstRaw = finiteOrUndefined(row.sgstRate);
        const igstRaw = finiteOrUndefined(row.igstRate);
        const cgstRate = cgstRaw !== undefined ? Math.min(Math.max(0, cgstRaw), MAX_TAX_RATE) : undefined;
        const sgstRate = sgstRaw !== undefined ? Math.min(Math.max(0, sgstRaw), MAX_TAX_RATE) : undefined;
        const igstRate = igstRaw !== undefined ? Math.min(Math.max(0, igstRaw), MAX_TAX_RATE) : undefined;

        let taxRateRaw = finiteOrUndefined(row.taxRate);
        // Sum split CGST + SGST when taxRate is missing or only reflects one half.
        if (cgstRate !== undefined && sgstRate !== undefined && cgstRate > 0 && sgstRate > 0) {
            const combined = cgstRate + sgstRate;
            if (taxRateRaw === undefined || Math.abs(taxRateRaw - cgstRate) < 0.01) {
                taxRateRaw = combined;
            }
        } else if (taxRateRaw === undefined && igstRate !== undefined) {
            taxRateRaw = igstRate;
        }

        return {
            description,
            quantity,
            unitPrice,
            mrp: mrp !== undefined ? Math.min(Math.max(0, mrp), MAX_PRICE) : undefined,
            taxRate: taxRateRaw !== undefined ? Math.min(Math.max(0, taxRateRaw), MAX_TAX_RATE) : undefined,
            ...(cgstRate !== undefined ? { cgstRate } : {}),
            ...(sgstRate !== undefined ? { sgstRate } : {}),
            ...(igstRate !== undefined ? { igstRate } : {}),
            hsnCode: row.hsnCode ? String(row.hsnCode).trim() : undefined,
            batchNumber: row.batchNumber ? String(row.batchNumber).trim() : undefined,
        };
    });

    const rawDateStr = obj.date !== undefined && obj.date !== null ? String(obj.date).trim() : '';
    const normalizedDate = rawDateStr ? normalizeInvoiceDate(rawDateStr) : undefined;
    if (rawDateStr && !normalizedDate) {
        pushWarning(`Unrecognized invoice date "${rawDateStr}" — enter date manually.`);
    }

    // Derive confidence from completeness rather than trusting the model:
    // missing supplier/date/lines downgrade whatever the LLM claimed.
    const hasIdentity = !!(obj.supplierInvoiceNumber && normalizedDate);
    const hasSupplier = !!(obj.supplierName || obj.supplierGstin);
    if (items.length === 0 || !hasSupplier) confidence = 'low';
    else if (!hasIdentity && confidence === 'high') confidence = 'medium';

    return {
        supplierName: obj.supplierName ? String(obj.supplierName).trim() : undefined,
        supplierGstin: obj.supplierGstin ? String(obj.supplierGstin).trim().toUpperCase() : undefined,
        supplierInvoiceNumber: obj.supplierInvoiceNumber ? String(obj.supplierInvoiceNumber).trim() : undefined,
        date: normalizedDate,
        ...(typeof obj.priceIncludesTax === 'boolean' ? { priceIncludesTax: obj.priceIncludesTax } : {}),
        items,
        subtotal: finiteOrUndefined(obj.subtotal),
        totalTax: finiteOrUndefined(obj.totalTax),
        totalAmount: finiteOrUndefined(obj.totalAmount),
        confidence,
        warnings,
    };
}

function finiteOrUndefined(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

export function validateInsights(raw: unknown): AiInsightsResult {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Invalid insights response.');
    }
    const obj = raw as Record<string, unknown>;
    const toStrings = (key: string) => {
        const val = obj[key];
        if (!Array.isArray(val)) return [];
        return val.map(v => String(v).trim()).filter(Boolean);
    };
    return {
        highlights: toStrings('highlights'),
        risks: toStrings('risks'),
        suggestedActions: toStrings('suggestedActions'),
    };
}

export function detectMimeType(imageBase64: string): string {
    if (imageBase64.startsWith('/9j/')) return 'image/jpeg';
    if (imageBase64.startsWith('iVBOR')) return 'image/png';
    if (imageBase64.startsWith('R0lGOD')) return 'image/gif';
    if (imageBase64.startsWith('UklGR')) return 'image/webp';
    return 'image/jpeg';
}
