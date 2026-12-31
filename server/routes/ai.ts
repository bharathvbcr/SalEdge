import { Request, Response } from 'express';
import type { AiBusinessSnapshot, AiActionContext, AiChatMessage, AiSettings, PurchaseExtractionResult } from '../../types.js';
import {
    clearOllamaModelCache as defaultClearOllamaModelCache,
    createAiProvider as defaultCreateAiProvider,
    detectMimeType,
    fetchOllamaModelNames as defaultFetchOllamaModelNames,
    resolveAiSettings,
    resolveOllamaModels as defaultResolveOllamaModels,
} from '../services/ai/index.js';
import { checkSemanticLayerHealth as defaultCheckSemanticLayerHealth } from '../services/ai/semanticLayerClient.js';
import { getActiveSemanticLayerUrl as defaultGetActiveSemanticLayerUrl } from '../services/ai/semanticLayerProcess.js';
import { UrlValidationError, validateOllamaBaseUrl } from '../security/urlValidation.js';
import crypto from 'crypto';

// Vision extraction is expensive; identical re-scans ("Re-extract", repeat
// uploads) replay the cached result instead of repaying full token cost.
const EXTRACTION_CACHE_MAX = 20;

export interface AiRouteDeps {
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

export function createAiRoutes(deps: AiRouteDeps = {}) {
    const getSecret = deps.getSecret ?? (async () => undefined);
    const createAiProvider = deps.createAiProvider ?? defaultCreateAiProvider;
    const checkSemanticLayerHealth = deps.checkSemanticLayerHealth ?? defaultCheckSemanticLayerHealth;
    const fetchOllamaModelNames = deps.fetchOllamaModelNames ?? defaultFetchOllamaModelNames;
    const resolveOllamaModels = deps.resolveOllamaModels ?? defaultResolveOllamaModels;
    const clearOllamaModelCache = deps.clearOllamaModelCache ?? defaultClearOllamaModelCache;
    const getActiveSemanticLayerUrl = deps.getActiveSemanticLayerUrl ?? defaultGetActiveSemanticLayerUrl;

    const extractionCache = new Map<string, { result: PurchaseExtractionResult; at: number }>();

    function cacheKey(imageBase64: string): string {
        return crypto.createHash('sha256').update(imageBase64).digest('hex');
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
            const { image, catalog } = req.body as {
                image?: string;
                aiSettings?: AiSettings;
                catalog?: { suppliers: { name: string }[]; productTypes: { brandName: string; name: string }[] };
            };

            if (!image || typeof image !== 'string') {
                res.status(400).json({ error: 'Image is required (base64, without data-URL prefix).' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const key = cacheKey(image);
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

            const provider = createAiProvider(resolved);
            const mimeType = detectMimeType(image);
            const result = await provider.extractPurchaseInvoice(image, mimeType, catalog);
            storeCachedExtraction(key, result);
            res.json(result);
        } catch (err) {
            if (err instanceof UrlValidationError) {
                res.status(400).json({ error: err.message });
                return;
            }
            console.error('AI extract-purchase-invoice error:', err);
            res.status(500).json({ error: 'Invoice extraction failed. Check AI settings and connectivity.' });
        }
    }

    async function insightsHandler(req: Request, res: Response): Promise<void> {
        try {
            const { period, businessSnapshot } = req.body as {
                aiSettings?: AiSettings;
                period?: string;
                businessSnapshot?: AiBusinessSnapshot;
            };

            if (!businessSnapshot) {
                res.status(400).json({ error: 'businessSnapshot is required.' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const provider = createAiProvider(resolved);
            const periodLabel = period || businessSnapshot.period || 'current period';
            const result = await provider.generateInsights(businessSnapshot, periodLabel);
            res.json({ ...result, generatedAt: new Date().toISOString() });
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
            const { messages, businessSnapshot, actionContext } = req.body as {
                aiSettings?: AiSettings;
                messages?: AiChatMessage[];
                businessSnapshot?: AiBusinessSnapshot;
                actionContext?: AiActionContext;
            };

            if (!businessSnapshot) {
                res.status(400).json({ error: 'businessSnapshot is required.' });
                return;
            }
            if (!actionContext) {
                res.status(400).json({ error: 'actionContext is required.' });
                return;
            }
            if (!messages?.length) {
                res.status(400).json({ error: 'At least one message is required.' });
                return;
            }
            if (messages[messages.length - 1]?.role !== 'user') {
                res.status(400).json({ error: 'Last message must be from the user.' });
                return;
            }

            const resolved = await resolveSettingsSecure(req.body);
            if (!assertAiEnabled(resolved, res)) return;

            const provider = createAiProvider(resolved);
            const result = await provider.chat(messages, businessSnapshot, actionContext);
            res.json(result);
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
