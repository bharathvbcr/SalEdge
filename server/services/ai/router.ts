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

import crypto from 'node:crypto';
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
import { parseChatResponseText, parseJsonFromText, validateChatResponse, validateInsights } from './jsonUtils.js';
import {
    OLLAMA_CHAT_TIMEOUT_MS,
    OLLAMA_VISION_TIMEOUT_MS,
    OllamaNoVisionModelError,
    createOllamaProvider,
} from './ollamaProvider.js';
import { CHAT_SYSTEM, INSIGHTS_SYSTEM, type InvoiceVerificationContext } from './prompts.js';
import {
    buildChatHistoryMessages,
    buildChatRagChunks,
    buildInsightsRagChunks,
    classifyChatIntent,
} from './ragChunks.js';
import {
    checkSemanticLayerHealth,
    semanticLayerFeedback,
    semanticLayerQuery,
    semanticLayerStoreTemplate,
    type SemanticFeedbackRequest,
    type SemanticHealthStatus,
    type SemanticQueryRequest,
    type SemanticQueryResponse,
    type SemanticTemplateStoreRequest,
} from './semanticLayerClient.js';
import { extractIntentTemplate, hydrateTemplate, isReadOnlyAction } from './templateCache.js';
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
    semanticFeedback?: (baseUrl: string, body: SemanticFeedbackRequest, timeoutMs?: number) => Promise<boolean>;
    semanticStoreTemplate?: (baseUrl: string, body: SemanticTemplateStoreRequest, timeoutMs?: number) => Promise<string | null>;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function readSimilarity(result: SemanticQueryResponse): number {
    const raw = result.diagnostics?.cache_similarity;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/** Cached figures and period wording are only reusable inside the exact same date window. */
function buildCacheScope(snapshot: AiBusinessSnapshot, periodLabel: string): string {
    return [periodLabel, snapshot.periodStartDate, snapshot.periodEndDate, snapshot.asOfDate].join('|');
}

/** Turn a cache hit into a validated answer, or report why the entry cannot be served. */
function readCachedChat(
    result: SemanticQueryResponse,
    query: string,
    snapshot: AiBusinessSnapshot,
    actionContext: AiActionContext,
): { value?: AiChatResult; corrupt?: boolean } {
    if (result.cache_tier === 'template') {
        const hydrated = hydrateTemplate(result.template, snapshot, actionContext, query);
        if (hydrated.ok === true) return { value: hydrated.result };
        return {
            corrupt: ['invalid_template', 'unsafe_action', 'validation_failed'].includes(hydrated.reason),
        };
    }
    try {
        const value = validateChatResponse(parseJsonFromText(result.response), actionContext);
        // A similarity match is not proof the amounts and parties are the ones just asked for.
        if (value.actions?.some(action => !isReadOnlyAction(action))) return {};
        return { value };
    } catch {
        return { corrupt: true };
    }
}

function deriveMultiTurnSessionId(messages: AiChatMessage[], explicitSessionId?: string): string {
    if (explicitSessionId?.trim()) return explicitSessionId.trim();
    const historySignature = messages
        .slice(0, -1)
        .map(m => `${m.role}:${m.content}`)
        .join('\x01');
    return `session-${crypto.createHash('sha256').update(historySignature).digest('hex').slice(0, 16)}`;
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
    const runSemanticFeedback = deps.semanticFeedback ?? semanticLayerFeedback;
    const runSemanticStoreTemplate = deps.semanticStoreTemplate ?? semanticLayerStoreTemplate;

    function submitCacheFeedback(result: SemanticQueryResponse, wasValid: boolean): void {
        const entryId = result.entry_id;
        if (!entryId) return;
        void runSemanticFeedback(settings.semanticLayerUrl, {
            entry_id: entryId,
            was_valid: wasValid,
            similarity: readSimilarity(result),
        });
    }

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
            extractPurchaseInvoice: (imageBase64, mimeType, verification, options) =>
                gemini.extractPurchaseInvoice(imageBase64, mimeType, verification, {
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
            verification?: InvoiceVerificationContext,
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
                        const res = await ollama.extractPurchaseInvoice(imageBase64, mimeType, verification, {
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
                        const res = await getGemini().extractPurchaseInvoice(imageBase64, mimeType, verification, {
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
            const sessionId = options?.sessionId?.trim() || 'insights';
            const insightsQuery = `Period: ${periodLabel}\n\nProduce actionable battery-shop business insights as JSON per the system instructions.`;
            const request: SemanticQueryRequest = {
                query: insightsQuery,
                intent: 'insights',
                messages: [{ role: 'user', content: insightsQuery }],
                response_format: 'json',
                rag_chunks: buildInsightsRagChunks(snapshot),
                system_prompt: INSIGHTS_SYSTEM,
                session_id: sessionId,
                cache_scope: buildCacheScope(snapshot, periodLabel),
                allow_template_cache: false,
            };

            return executeTextChain<AiInsightsResult>(
                'generateInsights',
                options?.timeoutMs,
                async (hopMs) => {
                    const startedAt = now();
                    let result = await runSemanticQuery(settings.semanticLayerUrl, request, hopMs);
                    if (result.cache_hit) {
                        try {
                            const parsed = validateInsights(parseJsonFromText(result.response));
                            submitCacheFeedback(result, true);
                            return { value: parsed, cacheHit: true, modelId: result.model_id };
                        } catch {
                            submitCacheFeedback(result, false);
                            result = await runSemanticQuery(
                                settings.semanticLayerUrl,
                                { ...request, skip_cache: true },
                                Math.max(1, hopMs - (now() - startedAt)),
                            );
                        }
                    }
                    return {
                        value: validateInsights(parseJsonFromText(result.response)),
                        cacheHit: false,
                        modelId: result.model_id,
                    };
                },
                (hopMs) => ollama.generateInsights(snapshot, periodLabel, { timeoutMs: hopMs, sessionId }),
                (hopMs) => getGemini().generateInsights(snapshot, periodLabel, { timeoutMs: hopMs, sessionId }),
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

            const latest = (messages[messages.length - 1]?.content ?? '').trim();
            const isSingleTurn = messages.length === 1;
            const sessionId = isSingleTurn
                ? (options?.sessionId?.trim() || 'single-turn')
                : deriveMultiTurnSessionId(messages, options?.sessionId);
            const cacheScope = buildCacheScope(snapshot, snapshot.period);
            const request: SemanticQueryRequest = {
                query: latest,
                intent: classifyChatIntent(latest),
                messages: buildChatHistoryMessages(messages),
                response_format: 'json',
                rag_chunks: buildChatRagChunks(snapshot, actionContext),
                system_prompt: CHAT_SYSTEM,
                session_id: sessionId,
                cache_scope: cacheScope,
                allow_template_cache: isSingleTurn,
            };

            return executeTextChain<AiChatResult>(
                'chat',
                options?.timeoutMs,
                async (hopMs) => {
                    const startedAt = now();
                    let result = await runSemanticQuery(settings.semanticLayerUrl, request, hopMs);

                    if (result.cache_hit) {
                        const cached = readCachedChat(result, latest, snapshot, actionContext);
                        if (cached.value) {
                            submitCacheFeedback(result, true);
                            return { value: cached.value, cacheHit: true, modelId: result.model_id };
                        }
                        // Guard/slot/query mismatches just bypass the entry; only corrupt entries are penalized.
                        if (cached.corrupt) submitCacheFeedback(result, false);
                        result = await runSemanticQuery(
                            settings.semanticLayerUrl,
                            { ...request, allow_template_cache: false, skip_cache: true },
                            Math.max(1, hopMs - (now() - startedAt)),
                        );
                    }

                    const parsed = parseChatResponseText(result.response, actionContext);
                    const tpl = isSingleTurn
                        ? extractIntentTemplate(latest, parsed, snapshot, actionContext)
                        : null;
                    if (tpl) {
                        void runSemanticStoreTemplate(settings.semanticLayerUrl, {
                            query: latest,
                            system_prompt: CHAT_SYSTEM,
                            template: tpl as unknown as Record<string, unknown>,
                            domains: tpl.domains,
                            cache_scope: cacheScope,
                        });
                    }
                    return { value: parsed, cacheHit: false, modelId: result.model_id };
                },
                (hopMs) => ollama.chat(messages, snapshot, actionContext, { timeoutMs: hopMs, sessionId }),
                (hopMs) => getGemini().chat(messages, snapshot, actionContext, { timeoutMs: hopMs, sessionId }),
            );
        },
    };
}
