import { Request, Response } from 'express';
import type { AiBusinessSnapshot, AiActionContext, AiChatMessage, AiSettings, ProductType, PurchaseExtractionResult, Supplier } from '../../types.js';
import { getDefaultDb, type DbStore } from '../db.js';
import type { ReportPeriod } from '../../utils/reportPeriods.js';
import {
    buildServerAiBusinessSnapshot,
    clearOllamaModelCache as defaultClearOllamaModelCache,
    createAiProvider as defaultCreateAiProvider,
    detectMimeType,
    fetchOllamaModelNames as defaultFetchOllamaModelNames,
    inferReportPeriodFromMessage,
    isValidReportPeriod,
    resolveAiSettings,
    resolveOllamaModels as defaultResolveOllamaModels,
} from '../services/ai/index.js';
import { INVOICE_EXTRACTION_PROMPT_VERSION } from '../services/ai/prompts.js';
import {
    computeCatalogFingerprint,
    computeExtractionCacheKey,
    runTwoPassPurchaseExtraction,
    type PurchaseOcrServerCatalog,
} from '../services/ai/purchaseOcrPipeline.js';
import { validateChatResponse } from '../services/ai/jsonUtils.js';
import { checkSemanticLayerHealth as defaultCheckSemanticLayerHealth } from '../services/ai/semanticLayerClient.js';
import { getActiveSemanticLayerUrl as defaultGetActiveSemanticLayerUrl } from '../services/ai/semanticLayerProcess.js';
import { UrlValidationError, validateOllamaBaseUrl } from '../security/urlValidation.js';

// Vision extraction is expensive; identical re-scans ("Re-extract", repeat
// uploads) replay the cached result instead of repaying full token cost.
// Keys incorporate prompt version + grounded catalog fingerprint so catalog
// edits or prompt updates automatically invalidate stale matches.
const EXTRACTION_CACHE_MAX = 20;

type ExtractionCatalogHint = { suppliers?: Partial<Supplier>[]; productTypes?: Partial<ProductType>[] };

export function buildCatalogFingerprint(catalog?: ExtractionCatalogHint): string {
    return catalog ? computeCatalogFingerprint(catalog) : 'none';
}

export function buildExtractionCacheKey(params: {
    imageBase64: string;
    provider: string;
    model: string;
    catalog?: ExtractionCatalogHint;
}): string {
    return computeExtractionCacheKey(
        params.imageBase64,
        `${INVOICE_EXTRACTION_PROMPT_VERSION}:${params.provider}:${params.model}`,
        buildCatalogFingerprint(params.catalog),
    );
}

export function classifyExtractionError(err: unknown): { status: number; error: string } {
    const name = err instanceof Error ? err.name : '';
    const message = err instanceof Error ? err.message : String(err ?? '');
    const lower = message.toLowerCase();

    // 504: Upstream model or network timeout
    if (
        name === 'TimeoutError' ||
        name === 'AbortError' ||
        lower.includes('timed out') ||
        lower.includes('timeout') ||
        lower.includes('aborted')
    ) {
        return {
            status: 504,
            error: 'Invoice extraction timed out while waiting for the AI model. Try again or use a faster vision model.',
        };
    }

    // 400: Invalid request / AI configuration / missing vision model
    if (
        lower.includes('ai settings are required') ||
        lower.includes('disabled in settings') ||
        lower.includes('api key is not configured') ||
        lower.includes('no vision-capable ollama model') ||
        lower.includes('no ollama models found') ||
        lower.includes('no ollama models installed')
    ) {
        return {
            status: 400,
            error: message || 'Invalid AI configuration for invoice extraction.',
        };
    }

    // 422: Model returned unparseable or invalid extraction payload
    if (
        lower.includes('did not contain valid json') ||
        lower.includes('invalid extraction response') ||
        lower.includes('empty response from ollama') ||
        lower.includes('empty response from gemini') ||
        /\bitem \d+:/i.test(message) ||
        lower.includes('invalid item at index')
    ) {
        return {
            status: 422,
            error: message || 'AI returned an unreadable invoice extraction. Try re-extracting or enter items manually.',
        };
    }

    // 502: Upstream AI provider HTTP or connectivity failure
    if (
        lower.includes('ollama error') ||
        lower.includes('ollama tags error') ||
        lower.includes('fetch failed') ||
        lower.includes('econnrefused') ||
        lower.includes('enotfound') ||
        lower.includes('econnreset') ||
        lower.includes('googlegenerativeai') ||
        lower.includes('gemini')
    ) {
        return {
            status: 502,
            error: message || 'Upstream AI provider failed to process the invoice.',
        };
    }

    return {
        status: 500,
        error: 'Invoice extraction failed. Check AI settings and connectivity.',
    };
}

export interface AiRouteDeps {
    db?: DbStore;
    getSecret?: (name: string) => Promise<string | undefined>;
    createAiProvider?: typeof defaultCreateAiProvider;
    checkSemanticLayerHealth?: typeof defaultCheckSemanticLayerHealth;
    fetchOllamaModelNames?: typeof defaultFetchOllamaModelNames;
    resolveOllamaModels?: typeof defaultResolveOllamaModels;
    clearOllamaModelCache?: typeof defaultClearOllamaModelCache;
    getActiveSemanticLayerUrl?: typeof defaultGetActiveSemanticLayerUrl;
    /** Override GEMINI_API_KEY env fallback (useful for deterministic tests). */
    geminiEnvKey?: string | null;
}

const extractionCache = new Map<string, { result: PurchaseExtractionResult; at: number }>();

export function clearExtractionCache(): void {
    extractionCache.clear();
}

function getCachedExtraction(key: string): PurchaseExtractionResult | undefined {
    const hit = extractionCache.get(key);
    if (!hit) return undefined;
    // Refresh recency for LRU ordering.
    extractionCache.delete(key);
    extractionCache.set(key, hit);
    return hit.result;
}

function storeCachedExtraction(key: string, result: PurchaseExtractionResult): void {
    if (extractionCache.size >= EXTRACTION_CACHE_MAX) {
        const oldest = extractionCache.keys().next().value;
        if (oldest !== undefined) extractionCache.delete(oldest);
    }
    extractionCache.set(key, { result, at: Date.now() });
}

export function createAiRoutes(deps: AiRouteDeps = {}) {
    const db = deps.db ?? getDefaultDb();
    const getSecret = deps.getSecret ?? (async () => undefined);
    const createAiProvider = deps.createAiProvider ?? defaultCreateAiProvider;
    const checkSemanticLayerHealth = deps.checkSemanticLayerHealth ?? defaultCheckSemanticLayerHealth;
    const fetchOllamaModelNames = deps.fetchOllamaModelNames ?? defaultFetchOllamaModelNames;
    const resolveOllamaModels = deps.resolveOllamaModels ?? defaultResolveOllamaModels;
    const clearOllamaModelCache = deps.clearOllamaModelCache ?? defaultClearOllamaModelCache;
    const getActiveSemanticLayerUrl = deps.getActiveSemanticLayerUrl ?? defaultGetActiveSemanticLayerUrl;

    function loadAuthoritativeCatalog(
        fallback?: ExtractionCatalogHint,
    ): PurchaseOcrServerCatalog {
        let suppliers: Supplier[] = [];
        let productTypes: ProductType[] = [];
        try {
            const dbSuppliers = db.getData<Supplier[]>('suppliers')?.value;
            const dbProducts = db.getData<ProductType[]>('productTypes')?.value;
            if (Array.isArray(dbSuppliers)) suppliers = dbSuppliers;
            if (Array.isArray(dbProducts)) productTypes = dbProducts;
        } catch {
            // DB may not be initialized in isolated unit tests; fall back safely.
        }

        if (suppliers.length === 0 && Array.isArray(fallback?.suppliers)) {
            suppliers = fallback.suppliers
                .filter(s => s && typeof s.name === 'string')
                .map((s, idx) => ({
                    id: s.id ?? `fallback-supplier-${idx}`,
                    name: s.name!,
                    contactPerson: '',
                    phone: '',
                    gstin: s.gstin,
                }));
        }
        if (productTypes.length === 0 && Array.isArray(fallback?.productTypes)) {
            productTypes = fallback.productTypes
                .filter(p => p && typeof p.name === 'string')
                .map((p, idx) => ({
                    id: p.id ?? `fallback-product-${idx}`,
                    brandName: p.brandName ?? '',
                    name: p.name!,
                    category: p.category ?? '',
                    hsnCode: p.hsnCode,
                    specifications: p.specifications ?? { capacity: '', voltage: '' },
                }));
        }

        return { suppliers, productTypes };
    }

    function getAiSettings(body: { aiSettings?: AiSettings }): AiSettings {
        const settings = body.aiSettings;
        if (!settings) {
            throw new Error('AI settings are required.');
        }
        // Client-supplied credentials and semanticLayerUrl overrides are never trusted.
        return { ...settings, geminiApiKey: undefined, semanticLayerUrl: undefined };
    }

    async function resolveSettingsSecure(body: { aiSettings?: AiSettings }) {
        const resolved = resolveAiSettings(getAiSettings(body));
        const stored = await getSecret('geminiApiKey');
        const ollamaBaseUrl = resolved.provider === 'ollama'
            ? await validateOllamaBaseUrl(resolved.ollamaBaseUrl)
            : resolved.ollamaBaseUrl;
        const envFallback = deps.geminiEnvKey === null
            ? undefined
            : (deps.geminiEnvKey !== undefined ? (deps.geminiEnvKey.trim() || undefined) : (process.env.GEMINI_API_KEY?.trim() || undefined));
        return {
            ...resolved,
            ollamaBaseUrl,
            geminiApiKey: stored ?? envFallback,
        };
    }

    function assertAiEnabled(resolved: ReturnType<typeof resolveAiSettings>, res: Response): boolean {
        if (!resolved.enabled) {
            res.status(400).json({ error: 'AI assistant is disabled in settings.' });
            return false;
        }
        if (resolved.provider === 'gemini' && !resolved.geminiApiKey) {
            res.status(400).json({ error: 'Gemini API key is not configured.' });
            return false;
        }
        return true;
    }

    async function extractPurchaseInvoiceHandler(req: Request, res: Response): Promise<void> {
        try {
            const { image, catalog, bypassCache } = req.body as {
                image?: string;
                aiSettings?: AiSettings;
                catalog?: ExtractionCatalogHint;
                bypassCache?: boolean;
            };

            if (!image || typeof image !== 'string') {
                res.status(400).json({ error: 'Image is required (base64, without data-URL prefix).' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const authoritativeCatalog = loadAuthoritativeCatalog(catalog);
            let resolvedModel = resolved.geminiModel;
            if (resolved.provider === 'ollama') {
                if (bypassCache) {
                    clearOllamaModelCache(resolved.ollamaBaseUrl);
                }
                try {
                    const ollamaModels = await resolveOllamaModels({
                        baseUrl: resolved.ollamaBaseUrl,
                        visionModel: resolved.ollamaVisionModel,
                        textModel: resolved.ollamaTextModel,
                    });
                    resolvedModel = ollamaModels.visionModel;
                } catch {
                    // Defer discovery failures to the AI router so circuit breakers
                    // and optional Gemini cloud failover can handle Ollama outages.
                    resolvedModel = resolved.ollamaVisionModel;
                }
            }

            const key = buildExtractionCacheKey({
                imageBase64: image,
                provider: resolved.provider,
                model: resolvedModel,
                catalog: authoritativeCatalog,
            });
            if (!bypassCache) {
                const cached = getCachedExtraction(key);
                if (cached) {
                    res.json({
                        ...cached,
                        warnings: [...cached.warnings, 'Served from extraction cache (identical image).'],
                        meta: {
                            ...(cached.meta ?? { provider: resolved.provider, fallback: false }),
                            cacheHit: true,
                        },
                    });
                    return;
                }
            }

            const provider = createAiProvider(resolved);
            const mimeType = detectMimeType(image);
            const result = await runTwoPassPurchaseExtraction(provider, image, mimeType, authoritativeCatalog);
            storeCachedExtraction(key, result);
            res.json(result);
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            console.error('AI extract-purchase-invoice error:', err);
            const { status, error } = classifyExtractionError(err);
            res.status(status).json({ error });
        }
    }

    /** Cache sessions are always owned by the signed-in user; the client may only subdivide its own. */
    function resolveAiSessionId(req: Request, clientSessionId: unknown): string | undefined {
        const parts = [
            req.user?.userId ? `user-${req.user.userId}` : '',
            typeof clientSessionId === 'string' ? clientSessionId.trim().slice(0, 100) : '',
        ].filter(Boolean);
        return parts.length ? parts.join(':') : undefined;
    }

    async function insightsHandler(req: Request, res: Response): Promise<void> {
        try {
            const { period, referenceDate, businessSnapshot, sessionId } = req.body as {
                aiSettings?: AiSettings;
                period?: string;
                referenceDate?: string;
                businessSnapshot?: AiBusinessSnapshot;
                sessionId?: string;
            };

            const resolvedPeriodKey = isValidReportPeriod(period) ? period : undefined;
            let snapshot: AiBusinessSnapshot | undefined;
            if (resolvedPeriodKey) {
                snapshot = buildServerAiBusinessSnapshot(resolvedPeriodKey, referenceDate, db);
            } else if (businessSnapshot) {
                snapshot = businessSnapshot;
            }

            if (!snapshot) {
                res.status(400).json({ error: 'Either a valid period or businessSnapshot is required.' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const provider = createAiProvider(resolved);
            const periodLabel = resolvedPeriodKey ? snapshot.period : (period || snapshot.period || 'current period');
            const result = await provider.generateInsights(snapshot, periodLabel, {
                sessionId: resolveAiSessionId(req, sessionId),
            });
            res.json({
                ...result,
                generatedAt: new Date().toISOString(),
                period: snapshot.period,
                ...(resolvedPeriodKey ? { periodKey: resolvedPeriodKey } : {}),
                periodStartDate: snapshot.periodStartDate,
                periodEndDate: snapshot.periodEndDate,
            });
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            console.error('AI insights error:', err);
            res.status(500).json({ error: 'Insights generation failed. Check AI settings and connectivity.' });
        }
    }

    async function testConnectionHandler(req: Request, res: Response): Promise<void> {
        try {
            const resolved = await resolveSettingsSecure(req.body);
            if (!resolved.enabled) {
                res.json({ ok: false, message: 'AI assistant is disabled. Enable it in Settings first.' });
                return;
            }
            if (resolved.provider === 'gemini' && !resolved.geminiApiKey) {
                res.json({ ok: false, message: 'Gemini API key is not configured.' });
                return;
            }

            const provider = createAiProvider(resolved);
            const result = await provider.testConnection();
            res.json(result);
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message, ok: false, message: err.message });
                return;
            }
            console.error('AI test-connection error:', err);
            res.json({ ok: false, message: err instanceof Error ? err.message : 'Connection test failed.' });
        }
    }

    async function semanticStatusHandler(req: Request, res: Response): Promise<void> {
        try {
            const settings = (req.body as { aiSettings?: AiSettings }).aiSettings;
            const activeUrl = getActiveSemanticLayerUrl();
            const semanticLayerEnabled = settings ? resolveAiSettings(settings).semanticLayerEnabled : false;

            if (!semanticLayerEnabled) {
                res.json({
                    enabled: false,
                    available: false,
                    url: activeUrl,
                    message: 'Smart caching applies only when Ollama is the AI provider.',
                });
                return;
            }

            const health = await checkSemanticLayerHealth(activeUrl);
            res.json({
                enabled: true,
                available: health.available,
                url: health.url,
                message: health.message,
                latencyMs: health.latencyMs,
            });
        } catch (err) {
            console.error('AI semantic-status error:', err);
            res.status(500).json({ error: 'Semantic status check failed.' });
        }
    }

    async function ollamaModelsHandler(req: Request, res: Response): Promise<void> {
        try {
            const { aiSettings } = req.body as { aiSettings?: AiSettings };
            const resolved = aiSettings ? resolveAiSettings(aiSettings) : resolveAiSettings({
                enabled: true,
                provider: 'ollama',
            });

            const baseUrl = await validateOllamaBaseUrl(resolved.ollamaBaseUrl);

            // Settings refresh should see newly pulled models, not a stale 30s cache.
            clearOllamaModelCache(baseUrl);
            const available = await fetchOllamaModelNames(baseUrl);
            const models = await resolveOllamaModels({
                baseUrl,
                visionModel: resolved.ollamaVisionModel,
                textModel: resolved.ollamaTextModel,
            });

            res.json({
                available,
                selected: {
                    visionModel: models.visionModel,
                    textModel: models.textModel,
                    tierSmall: models.tierSmall,
                    tierMedium: models.tierMedium,
                    tierLarge: models.tierLarge,
                },
            });
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message, available: [] });
                return;
            }
            console.error('AI ollama-models error:', err);
            res.status(502).json({
                error: 'Could not reach Ollama. Verify it is running at the configured URL.',
                available: [],
            });
        }
    }

    async function chatHandler(req: Request, res: Response): Promise<void> {
        try {
            const { messages, period, referenceDate, businessSnapshot, actionContext, sessionId } = req.body as {
                aiSettings?: AiSettings;
                messages?: AiChatMessage[];
                period?: string;
                referenceDate?: string;
                businessSnapshot?: AiBusinessSnapshot;
                actionContext?: AiActionContext;
                sessionId?: string;
            };

            if (!actionContext) {
                res.status(400).json({ error: 'actionContext is required.' });
                return;
            }
            if (!messages?.length) {
                res.status(400).json({ error: 'At least one message is required.' });
                return;
            }
            const latestMessage = messages[messages.length - 1];
            if (latestMessage?.role !== 'user') {
                res.status(400).json({ error: 'Last message must be from the user.' });
                return;
            }

            const requestedDefaultPeriod = isValidReportPeriod(period) ? period : undefined;
            let resolvedPeriodKey: ReportPeriod | undefined;
            let snapshot: AiBusinessSnapshot | undefined;

            if (requestedDefaultPeriod) {
                resolvedPeriodKey = inferReportPeriodFromMessage(latestMessage.content, requestedDefaultPeriod);
                snapshot = buildServerAiBusinessSnapshot(resolvedPeriodKey, referenceDate, db);
            } else if (businessSnapshot) {
                snapshot = businessSnapshot;
            }

            if (!snapshot) {
                res.status(400).json({ error: 'Either a valid period or businessSnapshot is required.' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const provider = createAiProvider(resolved);
            const rawResult = await provider.chat(messages, snapshot, actionContext, {
                sessionId: resolveAiSessionId(req, sessionId),
            });
            res.json({
                ...validateChatResponse(rawResult, actionContext),
                ...(rawResult.meta ? { meta: rawResult.meta } : {}),
                period: snapshot.period,
                ...(resolvedPeriodKey ? { periodKey: resolvedPeriodKey } : {}),
                periodStartDate: snapshot.periodStartDate,
                periodEndDate: snapshot.periodEndDate,
            });
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            console.error('AI chat error:', err);
            res.status(500).json({ error: 'Chat request failed. Check AI settings and connectivity.' });
        }
    }

    return {
        extractPurchaseInvoiceHandler,
        insightsHandler,
        testConnectionHandler,
        semanticStatusHandler,
        ollamaModelsHandler,
        chatHandler,
    };
}
