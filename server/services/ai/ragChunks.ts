import type { AiActionContext, AiBusinessSnapshot, AiChatMessage } from '../../../types.ts';
import type { SemanticRagChunk } from './semanticLayerClient.js';

export type SemanticCacheDomain = 'sales' | 'inventory' | 'receivables' | 'payables' | 'actions';

const SNAPSHOT_CHUNK_TO_CACHE_DOMAIN: Record<string, SemanticCacheDomain> = {
    'sales-profitability': 'sales',
    'sales-trend': 'sales',
    'top-products': 'sales',
    'inventory': 'inventory',
    'receivables': 'receivables',
    'payables': 'payables',
};

const DATA_KEY_TO_CACHE_DOMAINS: Record<string, SemanticCacheDomain[]> = {
    transactions: ['sales', 'receivables', 'actions'],
    inventory: ['inventory'],
    scrapInventory: ['inventory'],
    inventoryLogs: ['inventory'],
    warrantyLogs: ['inventory'],
    productTypes: ['inventory', 'sales'],
    purchases: ['payables', 'inventory', 'actions'],
    purchaseInvoiceQueue: ['payables'],
    expenses: ['sales', 'actions'],
    serviceJobs: ['sales', 'actions'],
    paymentVouchers: ['receivables', 'payables', 'actions'],
    customerProfiles: ['receivables', 'actions'],
    suppliers: ['payables', 'actions'],
    config: ['sales', 'inventory', 'receivables', 'payables', 'actions'],
    appNotifications: [],
    notificationSyncKey: [],
};

export function mapDataKeysToCacheDomains(keys: string[]): SemanticCacheDomain[] {
    const domains = new Set<SemanticCacheDomain>();
    for (const key of keys) {
        const mapped = DATA_KEY_TO_CACHE_DOMAINS[key];
        if (mapped) {
            for (const domain of mapped) {
                domains.add(domain);
            }
        }
    }
    return [...domains].sort();
}

/**
 * The business snapshot is split into one chunk per domain (rather than a single
 * opaque JSON blob) so the semantic layer's relevance compressor can keep only
 * the domains a query actually needs. Each chunk carries a natural-language
 * headline (for the bi-encoder), the period/as-of context, and its canonical
 * cache_domain tag for write-triggered invalidation.
 */
function domainChunk(
    domain: string,
    headline: string,
    period: string,
    data: unknown,
): SemanticRagChunk {
    const cacheDomain = SNAPSHOT_CHUNK_TO_CACHE_DOMAIN[domain] ?? domain;
    return {
        id: `snapshot-${domain}`,
        text: `${headline} (period ${period}):\n${JSON.stringify(data, null, 2)}`,
        metadata: { type: 'business_snapshot', domain, cache_domain: cacheDomain, period },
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

export function buildActionContextRagChunk(actionContext: AiActionContext): SemanticRagChunk {
    return {
        id: 'action-context',
        text: `Action context (allowed pages, parties, categories, balances):\n${JSON.stringify(actionContext, null, 2)}`,
        metadata: { type: 'action_context', cache_domain: 'actions' },
    };
}

export function buildChatHistoryRagChunks(messages: AiChatMessage[]): SemanticRagChunk[] {
    return messages.slice(0, -1).map((message, index) => ({
        id: `chat-history-${index}`,
        text: `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`,
        metadata: { type: 'chat_history', role: message.role },
    }));
}

export function buildInsightsRagChunks(snapshot: AiBusinessSnapshot): SemanticRagChunk[] {
    return buildSnapshotRagChunks(snapshot);
}

export function buildChatRagChunks(
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
    messages: AiChatMessage[],
): SemanticRagChunk[] {
    return [
        ...buildSnapshotRagChunks(snapshot),
        buildActionContextRagChunk(actionContext),
        ...buildChatHistoryRagChunks(messages),
    ];
}
