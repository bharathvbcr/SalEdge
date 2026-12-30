import type { AiActionContext, AiBusinessSnapshot, AiChatMessage } from '../../../types.js';
import type { SemanticChatMessage, SemanticIntent, SemanticRagChunk } from './semanticLayerClient.js';

/**
 * The business snapshot is split into one chunk per domain (rather than a single
 * opaque JSON blob) so the semantic layer's context selector can keep all
 * domains for insights or rank domains for chat. Each chunk carries a
 * natural-language headline (for the bi-encoder) and period/as-of context (so
 * it is self-contained and the cache fingerprint changes when the data changes).
 */
function domainChunk(
    domain: string,
    headline: string,
    period: string,
    data: unknown,
): SemanticRagChunk {
    return {
        id: `snapshot-${domain}`,
        text: `${headline} (period ${period}):\n${JSON.stringify(data, null, 2)}`,
        metadata: { type: 'business_snapshot', domain, period },
    };
}

export function buildSnapshotRagChunks(snapshot: AiBusinessSnapshot): SemanticRagChunk[] {
    const period = snapshot.period;
    const scope = {
        period: snapshot.period,
        periodStartDate: snapshot.periodStartDate,
        periodEndDate: snapshot.periodEndDate,
        currency: snapshot.currency,
    };
    return [
        domainChunk('sales-profitability', 'Sales revenue, returns, COGS, margins and profit', period, {
            scope,
            sales: snapshot.sales,
        }),
        domainChunk('sales-trend', 'Sales momentum and month-over-month trend', period, {
            momGrowth: snapshot.momGrowth,
            salesTrend: snapshot.salesTrend,
        }),
        domainChunk('top-products', 'Best-selling products by revenue (ranking only)', period, {
            topProducts: snapshot.topProducts,
        }),
        domainChunk('inventory', 'Inventory health: low stock and slow-moving products', period, {
            inventory: snapshot.inventory,
        }),
        domainChunk('receivables', 'Receivables: money customers owe, aging and overdue counts', period, {
            asOfDate: snapshot.asOfDate,
            receivables: snapshot.receivables,
        }),
        domainChunk('payables', 'Payables: money owed to suppliers, aging and overdue counts', period, {
            asOfDate: snapshot.asOfDate,
            payables: snapshot.payables,
        }),
    ];
}

/**
 * Compact action metadata for action-capable chat intents. Omits UI-only
 * example utterances and verbose party IDs while preserving every field
 * needed to validate and emit structured ERP actions. Marked always_include
 * so the semantic layer never drops it during similarity ranking.
 */
export function buildActionContextRagChunk(actionContext: AiActionContext): SemanticRagChunk {
    const compactContext = {
        allowedPages: actionContext.allowedPages,
        expenseCategories: actionContext.expenseCategories,
        paymentMethods: actionContext.paymentMethods,
        voucherMethods: actionContext.voucherMethods,
        parties: actionContext.parties.map(p => ({ type: p.type, name: p.name })),
        cashBalance: actionContext.cashBalance,
        bankBalance: actionContext.bankBalance,
        defaultFirmId: actionContext.defaultFirmId,
    };
    return {
        id: 'action-context',
        text: `Action context (allowed pages, parties, categories, balances):\n${JSON.stringify(compactContext)}`,
        metadata: { type: 'action_context', always_include: true },
    };
}

/**
 * Return prior conversation turns as ordered structured role messages instead
 * of droppable RAG chunks.
 */
export function buildChatHistoryMessages(messages: AiChatMessage[]): SemanticChatMessage[] {
    return messages.slice(0, -1).map(message => ({
        role: message.role,
        content: message.content,
    }));
}

export function buildInsightsRagChunks(snapshot: AiBusinessSnapshot): SemanticRagChunk[] {
    return buildSnapshotRagChunks(snapshot);
}

/**
 * Emit structured business snapshot domain chunks and compact action metadata
 * for chat requests. Conversation history is passed separately via `messages`.
 */
export function buildChatRagChunks(
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): SemanticRagChunk[] {
    return [
        ...buildSnapshotRagChunks(snapshot),
        buildActionContextRagChunk(actionContext),
    ];
}

const ACTION_INTENT_RE =
    /\b(open|navigate|go to|take me|show page|log|record|add|create|pay|paid|receive|received|voucher|expense|receipt|warranty search|service job|new sale|filter reports?)\b/i;
const ANALYTICS_INTENT_RE =
    /\b(analy[sz]e|compare|comparison|trend|growth|margin|profit|cogs|aging|overdue|forecast|breakdown|prioriti[sz]e|why|explain|summari[sz]e|insights?|cash\s*flow|top\s+products?|slow[- ]moving|receivables|payables)\b/i;
const LOOKUP_INTENT_RE =
    /\b(how many|how much|what is|what's|list|count|balance|low stock|stock|total)\b/i;

/**
 * Deterministic chat intent classifier so the semantic layer can apply
 * predictable tier, token floor, and context policies.
 */
export function classifyChatIntent(
    query: string,
): Extract<SemanticIntent, 'chat_action' | 'chat_analytics' | 'chat_lookup'> {
    const trimmed = query.trim();
    if (ACTION_INTENT_RE.test(trimmed)) {
        return 'chat_action';
    }
    if (ANALYTICS_INTENT_RE.test(trimmed)) {
        return 'chat_analytics';
    }
    if (LOOKUP_INTENT_RE.test(trimmed) && trimmed.length <= 120) {
        return 'chat_lookup';
    }
    return 'chat_analytics';
}
