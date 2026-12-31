/**
 * Unified resilient AI router.
 *
 * Orchestrates an ordered execution chain:
 *   - provider === 'gemini': Gemini directly within a single request budget.
 *   - provider === 'ollama':
 *       1. Semantic sidecar (text ops when enabled, guarded by semantic circuit breaker)
 *       2. Direct Ollama (guarded by ollama circuit breaker; model discovery deferred)
 *       3. Gemini cloud failover (ONLY when explicitly opted in via allowCloudFallback
 *          AND a server-side geminiApiKey is present)
 *
 * All hops share one request deadline so failures cannot chain multi-minute timeouts,
 * and every response surfaces optional non-breaking `meta` describing the serving
 * provider, cache status, and any fallback reason.
 */

import type {
    AiActionContext,
    AiBusinessSnapshot,
    AiChatMessage,
    AiChatResult,
    AiInsightsResult,
    AiResponseMeta,
    PurchaseExtractionResult,
} from '../../../types.js';
import {
    CircuitBreakerRegistry,
    RequestBudget,
    defaultCircuitBreakers,
} from './circuitBreaker.js';
import { createGeminiProvider } from './geminiProvider.js';
import { parseChatResponseText, parseJsonFromText, validateInsights } from './jsonUtils.js';
import {
    OLLAMA_CHAT_TIMEOUT_MS,
    OLLAMA_VISION_TIMEOUT_MS,
    OllamaNoVisionModelError,
    createOllamaProvider,
} from './ollamaProvider.js';
import { CHAT_SYSTEM, INSIGHTS_SYSTEM } from './prompts.js';
import {
    buildChatHistoryMessages,
    buildChatRagChunks,
    buildInsightsRagChunks,
    classifyChatIntent,
} from './ragChunks.js';
import {
    checkSemanticLayerHealth,
    semanticLayerQuery,
    type SemanticHealthStatus,
    type SemanticQueryRequest,
    type SemanticQueryResponse,
} from './semanticLayerClient.js';
import type { AiProvider, AiRequestOptions, ResolvedAiSettings } from './types.js';

export interface AiRouterDependencies {
    breakers?: CircuitBreakerRegistry;
    now?: () => number;
    textBudgetMs?: number;
    visionBudgetMs?: number;
    createOllama?: (settings: ResolvedAiSettings) => AiProvider;
    createGemini?: (settings: ResolvedAiSettings) => AiProvider;
    semanticQuery?: (baseUrl: string, body: SemanticQueryRequest, timeoutMs?: number) => Promise<SemanticQueryResponse>;
    semanticHealth?: (baseUrl: string) => Promise<SemanticHealthStatus>;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function canFailoverToGemini(settings: ResolvedAiSettings): boolean {
    return settings.provider === 'ollama'
        && settings.allowCloudFallback === true
        && Boolean(settings.geminiApiKey);
}

export function createAiRouter(
    settings: ResolvedAiSettings,
    deps: AiRouterDependencies = {},
): AiProvider {
    const breakers = deps.breakers ?? defaultCircuitBreakers;
    const now = deps.now ?? Date.now;
    const textBudgetMs = deps.textBudgetMs ?? OLLAMA_CHAT_TIMEOUT_MS;
    const visionBudgetMs = deps.visionBudgetMs ?? OLLAMA_VISION_TIMEOUT_MS;
    const makeOllama = deps.createOllama ?? createOllamaProvider;
    const makeGemini = deps.createGemini ?? createGeminiProvider;
    const runSemanticQuery = deps.semanticQuery ?? semanticLayerQuery;
    const runSemanticHealth = deps.semanticHealth ?? checkSemanticLayerHealth;

    const cloudFailoverEligible = canFailoverToGemini(settings);

    async function executeTextChain<T extends { meta?: AiResponseMeta }>(
        opName: string,
        requestTimeoutMs: number | undefined,
        semanticStep: (hopTimeoutMs: number) => Promise<{ value: T; cacheHit: boolean; modelId: string }>,
        ollamaStep: (hopTimeoutMs: number) => Promise<T>,
        geminiStep: (hopTimeoutMs: number) => Promise<T>,
    ): Promise<T> {
        const budget = new RequestBudget(requestTimeoutMs ?? textBudgetMs, now);
        const attempted: string[] = [];
        const failureReasons: string[] = [];

        // Hop 1: Semantic sidecar (only when enabled)
        if (settings.semanticLayerEnabled) {
            const semanticBreaker = breakers.get('semantic');
            if (!semanticBreaker.canRequest()) {
                const snap = semanticBreaker.getSnapshot();
                failureReasons.push(
                    `semantic circuit open (${snap.lastFailureReason ?? 'recent failures'})`,
                );
            } else {
                const hopMs = budget.allocateHopMs({
                    hasFallback: true,
                    share: 0.4,
                    maxMs: 45_000,
                });
                if (hopMs > 0) {
                    attempted.push('semantic');
                    try {
                        const res = await semanticStep(hopMs);
                        semanticBreaker.recordSuccess();
                        return {
                            ...res.value,
                            meta: {
                                provider: 'semantic',
                                model: res.modelId,
                                fallback: false,
                                cacheHit: res.cacheHit,
                                attemptedProviders: [...attempted],
                            },
                        };
                    } catch (err) {
                        const msg = errorMessage(err);
                        semanticBreaker.recordFailure(msg);
                        failureReasons.push(`semantic failed: ${msg}`);
                        console.warn(`[ai-router] ${opName} semantic hop failed, falling back:`, msg);
                    }
                } else {
                    failureReasons.push('semantic skipped: request budget exhausted');
                }
            }
        }

        // Hop 2: Direct Ollama (lazy model discovery inside ollamaStep)
        const ollamaBreaker = breakers.get('ollama');
        if (!ollamaBreaker.canRequest()) {
            const snap = ollamaBreaker.getSnapshot();
            failureReasons.push(
                `ollama circuit open (${snap.lastFailureReason ?? 'recent failures'})`,
            );
        } else {
            const hopMs = budget.allocateHopMs({
                hasFallback: cloudFailoverEligible,
                share: cloudFailoverEligible ? 0.55 : 1.0,
            });
            if (hopMs > 0) {
                attempted.push('ollama');
                try {
                    const res = await ollamaStep(hopMs);
                    ollamaBreaker.recordSuccess();
                    const fellBack = failureReasons.length > 0;
                    return {
                        ...res,
                        meta: {
                            provider: 'ollama',
                            model: res.meta?.model,
                            fallback: fellBack,
                            ...(fellBack ? { fallbackReason: failureReasons.join('; ') } : {}),
                            cacheHit: false,
                            attemptedProviders: [...attempted],
                        },
                    };
                } catch (err) {
                    const msg = errorMessage(err);
                    ollamaBreaker.recordFailure(msg);
                    failureReasons.push(`ollama failed: ${msg}`);
                    console.warn(`[ai-router] ${opName} direct Ollama hop failed:`, msg);
                }
            } else {
                failureReasons.push('ollama skipped: request budget exhausted');
            }
        }

        // Hop 3: Optional Gemini cloud failover (explicit opt-in + server-side key only)
        if (cloudFailoverEligible) {
            const hopMs = budget.allocateHopMs({ hasFallback: false });
            if (hopMs > 0) {
                attempted.push('gemini');
                try {
                    const res = await geminiStep(hopMs);
                    return {
                        ...res,
                        meta: {
                            provider: 'gemini',
                            model: res.meta?.model ?? settings.geminiModel,
                            fallback: true,
                            fallbackReason: failureReasons.join('; '),
                            cacheHit: false,
                            attemptedProviders: [...attempted],
                        },
                    };
                } catch (err) {
                    const msg = errorMessage(err);
                    failureReasons.push(`gemini failover failed: ${msg}`);
                    console.warn(`[ai-router] ${opName} Gemini failover failed:`, msg);
                }
            } else {
                failureReasons.push('gemini failover skipped: request budget exhausted');
            }
        }

        throw new Error(
            `AI ${opName} failed (${failureReasons.join('; ') || 'no available provider'}).`,
        );
    }

    if (settings.provider === 'gemini') {
        const gemini = makeGemini(settings);
        return {
            testConnection: () => gemini.testConnection(),
            extractPurchaseInvoice: (imageBase64, mimeType, catalog, options) =>
                gemini.extractPurchaseInvoice(imageBase64, mimeType, catalog, {
                    timeoutMs: options?.timeoutMs ?? visionBudgetMs,
                }),
            generateInsights: (snapshot, periodLabel, options) =>
                gemini.generateInsights(snapshot, periodLabel, {
                    timeoutMs: options?.timeoutMs ?? textBudgetMs,
                }),
            chat: (messages, snapshot, actionContext, options) =>
                gemini.chat(messages, snapshot, actionContext, {
                    timeoutMs: options?.timeoutMs ?? textBudgetMs,
                }),
        };
    }

    const ollama = makeOllama(settings);
    let geminiInstance: AiProvider | null = null;
    function getGemini(): AiProvider {
        if (!geminiInstance) {
            geminiInstance = makeGemini(settings);
        }
        return geminiInstance;
    }

    return {
        async testConnection() {
            const checks: string[] = [];

            if (settings.semanticLayerEnabled) {
                const semanticHealth = await runSemanticHealth(settings.semanticLayerUrl);
                checks.push(
                    semanticHealth.available
                        ? 'Smart caching is active.'
                        : 'Smart caching is starting — responses work via Ollama until ready.',
                );
            }

            const ollamaResult = await ollama.testConnection();
            if (ollamaResult.ok) {
                breakers.get('ollama').recordSuccess();
                if (cloudFailoverEligible) {
                    checks.push(`Gemini cloud failover (${settings.geminiModel}) is enabled.`);
                }
                return {
                    ok: true,
                    message: checks.length ? `${checks.join(' ')} ${ollamaResult.message}` : ollamaResult.message,
                };
            }

            if (cloudFailoverEligible) {
                const geminiResult = await getGemini().testConnection();
                if (geminiResult.ok) {
                    return {
                        ok: true,
                        message: `Ollama unavailable (${ollamaResult.message}); Gemini cloud failover is active (${geminiResult.message}).`,
                    };
                }
                return {
                    ok: false,
                    message: `Ollama failed (${ollamaResult.message}); Gemini failover also failed (${geminiResult.message}).`,
                };
            }

            return ollamaResult;
        },

        async extractPurchaseInvoice(
            imageBase64: string,
            mimeType: string,
            catalog?: { suppliers: { name: string }[]; productTypes: { brandName: string; name: string }[] },
            options?: AiRequestOptions,
        ): Promise<PurchaseExtractionResult> {
            const budget = new RequestBudget(options?.timeoutMs ?? visionBudgetMs, now);
            const attempted: string[] = [];
            const failureReasons: string[] = [];

            const ollamaBreaker = breakers.get('ollama');
            if (!ollamaBreaker.canRequest()) {
                const snap = ollamaBreaker.getSnapshot();
                failureReasons.push(
                    `ollama circuit open (${snap.lastFailureReason ?? 'recent failures'})`,
                );
            } else {
                const hopMs = budget.allocateHopMs({
                    hasFallback: cloudFailoverEligible,
                    share: cloudFailoverEligible ? 0.55 : 1.0,
                });
                if (hopMs > 0) {
                    attempted.push('ollama');
                    try {
                        const res = await ollama.extractPurchaseInvoice(imageBase64, mimeType, catalog, {
                            timeoutMs: hopMs,
                        });
                        ollamaBreaker.recordSuccess();
                        return {
                            ...res,
                            meta: {
                                provider: 'ollama',
                                model: res.meta?.model,
                                fallback: false,
                                cacheHit: false,
                                attemptedProviders: [...attempted],
                            },
                        };
                    } catch (err) {
                        const msg = errorMessage(err);
                        // Missing vision model is a capability mismatch, not an Ollama outage.
                        if (!(err instanceof OllamaNoVisionModelError)) {
                            ollamaBreaker.recordFailure(msg);
                        }
                        failureReasons.push(`ollama vision failed: ${msg}`);
                        console.warn('[ai-router] extractPurchaseInvoice Ollama hop failed:', msg);
                    }
                } else {
                    failureReasons.push('ollama skipped: request budget exhausted');
                }
            }

            if (cloudFailoverEligible) {
                const hopMs = budget.allocateHopMs({ hasFallback: false });
                if (hopMs > 0) {
                    attempted.push('gemini');
                    try {
                        const res = await getGemini().extractPurchaseInvoice(imageBase64, mimeType, catalog, {
                            timeoutMs: hopMs,
                        });
                        return {
                            ...res,
                            meta: {
                                provider: 'gemini',
                                model: res.meta?.model ?? settings.geminiModel,
                                fallback: true,
                                fallbackReason: failureReasons.join('; '),
                                cacheHit: false,
                                attemptedProviders: [...attempted],
                            },
                        };
                    } catch (err) {
                        const msg = errorMessage(err);
                        failureReasons.push(`gemini failover failed: ${msg}`);
                        console.warn('[ai-router] extractPurchaseInvoice Gemini failover failed:', msg);
                    }
                } else {
                    failureReasons.push('gemini failover skipped: request budget exhausted');
                }
            }

            throw new Error(
                `AI extractPurchaseInvoice failed (${failureReasons.join('; ') || 'no available provider'}).`,
            );
        },

        async generateInsights(
            snapshot: AiBusinessSnapshot,
            periodLabel: string,
            options?: AiRequestOptions,
        ): Promise<AiInsightsResult> {
            return executeTextChain<AiInsightsResult>(
                'generateInsights',
                options?.timeoutMs,
                async (hopMs) => {
                    const insightsQuery = `Period: ${periodLabel}\n\nProduce actionable battery-shop business insights as JSON per the system instructions.`;
                    const result = await runSemanticQuery(
                        settings.semanticLayerUrl,
                        {
                            query: insightsQuery,
                            intent: 'insights',
                            messages: [{ role: 'user', content: insightsQuery }],
                            response_format: 'json',
                            rag_chunks: buildInsightsRagChunks(snapshot),
                            system_prompt: INSIGHTS_SYSTEM,
                        },
                        hopMs,
                    );
                    const validated = validateInsights(parseJsonFromText(result.response));
                    return {
                        value: validated,
                        cacheHit: Boolean(result.cache_hit),
                        modelId: result.model_id,
                    };
                },
                (hopMs) => ollama.generateInsights(snapshot, periodLabel, { timeoutMs: hopMs }),
                (hopMs) => getGemini().generateInsights(snapshot, periodLabel, { timeoutMs: hopMs }),
            );
        },

        async chat(
            messages: AiChatMessage[],
            snapshot: AiBusinessSnapshot,
            actionContext: AiActionContext,
            options?: AiRequestOptions,
        ): Promise<AiChatResult> {
            if (messages.length === 0) {
                throw new Error('At least one message is required.');
            }

            return executeTextChain<AiChatResult>(
                'chat',
                options?.timeoutMs,
                async (hopMs) => {
                    const latest = messages[messages.length - 1]?.content ?? '';
                    const result = await runSemanticQuery(
                        settings.semanticLayerUrl,
                        {
                            query: latest,
                            intent: classifyChatIntent(latest),
                            messages: buildChatHistoryMessages(messages),
                            response_format: 'json',
                            rag_chunks: buildChatRagChunks(snapshot, actionContext),
                            system_prompt: CHAT_SYSTEM,
                        },
                        hopMs,
                    );
                    const parsed = parseChatResponseText(result.response);
                    return {
                        value: parsed,
                        cacheHit: Boolean(result.cache_hit),
                        modelId: result.model_id,
                    };
                },
                (hopMs) => ollama.chat(messages, snapshot, actionContext, { timeoutMs: hopMs }),
                (hopMs) => getGemini().chat(messages, snapshot, actionContext, { timeoutMs: hopMs }),
            );
        },
    };
}
