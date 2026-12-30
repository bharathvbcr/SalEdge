import crypto from 'node:crypto';
import type { AiBusinessSnapshot, AiActionContext, AiChatMessage, AiChatResult, AiInsightsResult, PurchaseExtractionResult } from '../../../types.js';
import { CHAT_SYSTEM, INSIGHTS_SYSTEM, buildChatPrompt, buildInsightsPrompt, buildInvoiceExtractionPrompt, TEST_CONNECTION_PROMPT } from './prompts.js';
import { parseJsonFromText, parseChatResponseText, validateChatResponse, validateInsights, validatePurchaseExtraction } from './jsonUtils.js';
import { buildChatRagChunks, buildInsightsRagChunks } from './ragChunks.js';
import {
    checkSemanticLayerHealth,
    semanticLayerFeedback,
    semanticLayerQuery,
    semanticLayerStoreTemplate,
    type SemanticQueryResponse,
} from './semanticLayerClient.js';
import { extractIntentTemplate, hydrateTemplate } from './templateCache.js';
import { clearOllamaModelCache, isVisionCapableModel, resolveOllamaModels, type ResolvedOllamaModels } from './ollamaModels.js';
import type { AiProvider, AiProviderCallOptions, ResolvedAiSettings } from './types.js';

interface OllamaChatResponse {
    message?: { content?: string };
    error?: string;
}

const CHAT_TIMEOUT_MS = 120_000;
const VISION_TIMEOUT_MS = 180_000;

async function ollamaChat(
    baseUrl: string,
    model: string,
    messages: { role: string; content: string; images?: string[] }[],
    options?: { jsonFormat?: boolean },
): Promise<string> {
    const hasImages = messages.some(m => m.images && m.images.length > 0);
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Bound generation so a wedged model load can't hang API requests.
        signal: AbortSignal.timeout(hasImages ? VISION_TIMEOUT_MS : CHAT_TIMEOUT_MS),
        body: JSON.stringify({
            model,
            messages,
            stream: false,
            ...(options?.jsonFormat ? { format: 'json' } : {}),
        }),
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Ollama error (${res.status}): ${body || res.statusText}`);
    }

    const data = await res.json() as OllamaChatResponse;
    if (data.error) throw new Error(data.error);
    const content = data.message?.content;
    if (!content) throw new Error('Empty response from Ollama.');
    return content;
}

async function resolveModels(settings: ResolvedAiSettings): Promise<ResolvedOllamaModels> {
    return resolveOllamaModels({
        baseUrl: settings.ollamaBaseUrl,
        visionModel: settings.ollamaVisionModel,
        textModel: settings.ollamaTextModel,
    });
}

function readSimilarity(result: SemanticQueryResponse): number {
    const raw = result.diagnostics?.cache_similarity;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function submitCacheFeedback(baseUrl: string, result: SemanticQueryResponse, wasValid: boolean): void {
    const entryId = result.entry_id;
    if (!entryId) return;
    void semanticLayerFeedback(baseUrl, {
        entry_id: entryId,
        was_valid: wasValid,
        similarity: readSimilarity(result),
    });
}

function deriveMultiTurnSessionId(messages: AiChatMessage[], explicitSessionId?: string): string {
    if (explicitSessionId?.trim()) return explicitSessionId.trim();
    const historySignature = messages
        .slice(0, -1)
        .map(m => `${m.role}:${m.content}`)
        .join('\x01');
    return `session-${crypto.createHash('sha256').update(historySignature).digest('hex').slice(0, 16)}`;
}

async function withSemanticFallback<T>(
    settings: ResolvedAiSettings,
    models: ResolvedOllamaModels,
    semanticFn: () => Promise<T>,
    directFn: () => Promise<T>,
    op: string,
): Promise<T> {
    if (!settings.semanticLayerEnabled) {
        return directFn();
    }
    try {
        const result = await semanticFn();
        return result;
    } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn('Semantic layer unavailable, falling back to direct Ollama:', err);
        return directFn();
    }
}

export function createOllamaProvider(settings: ResolvedAiSettings): AiProvider {
    const baseUrl = settings.ollamaBaseUrl;

    return {
        async testConnection() {
            const checks: string[] = [];

            if (settings.semanticLayerEnabled) {
                const semanticHealth = await checkSemanticLayerHealth(settings.semanticLayerUrl);
                checks.push(
                    semanticHealth.available
                        ? 'Smart caching is active.'
                        : 'Smart caching is starting — responses work via Ollama until ready.',
                );
            }

            try {
                clearOllamaModelCache(baseUrl);
                const models = await resolveModels(settings);
                const text = await ollamaChat(baseUrl, models.textModel, [
                    { role: 'user', content: TEST_CONNECTION_PROMPT },
                ], { jsonFormat: true });
                parseJsonFromText(text);

                const modelSummary = `Text: ${models.textModel}, Vision: ${models.visionModel} (${models.available.length} model${models.available.length === 1 ? '' : 's'} available).`;
                const ollamaMsg = `Connected to Ollama. Using ${modelSummary}`;
                return {
                    ok: true,
                    message: checks.length ? `${checks.join(' ')} ${ollamaMsg}` : ollamaMsg,
                };
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : 'Ollama connection failed.';
                return { ok: false, message: errMsg };
            }
        },

        async extractPurchaseInvoice(imageBase64, mimeType, catalog): Promise<PurchaseExtractionResult> {
            void mimeType;
            const models = await resolveModels(settings);

            // Sending an invoice to a TEXT-only model yields hallucinated
            // bills that look legitimate — hard-fail instead.
            if (!isVisionCapableModel(models.visionModel)) {
                throw new Error(
                    `No vision-capable Ollama model found (selected "${models.visionModel}" cannot read images). ` +
                    'Install one, e.g.: ollama pull llama3.2-vision'
                );
            }

            const prompt = buildInvoiceExtractionPrompt(catalog);
            const text = await ollamaChat(baseUrl, models.visionModel, [
                { role: 'user', content: prompt, images: [imageBase64] },
            ], { jsonFormat: true });
            return validatePurchaseExtraction(parseJsonFromText(text));
        },

        async generateInsights(
            snapshot: AiBusinessSnapshot,
            periodLabel: string,
            options?: AiProviderCallOptions,
        ): Promise<AiInsightsResult> {
            const models = await resolveModels(settings);
            const sessionId = options?.sessionId?.trim() || 'insights';
            const cleanQuery = `Period: ${periodLabel} — actionable battery-shop business insights`;
            const chunks = buildInsightsRagChunks(snapshot);
            return withSemanticFallback(
                settings,
                models,
                async () => {
                    const result = await semanticLayerQuery(settings.semanticLayerUrl, {
                        query: cleanQuery,
                        rag_chunks: chunks,
                        system_prompt: INSIGHTS_SYSTEM,
                        session_id: sessionId,
                        cache_scope: periodLabel,
                        allow_template_cache: false,
                    });
                    if (result.cache_hit) {
                        try {
                            const parsed = validateInsights(parseJsonFromText(result.response));
                            submitCacheFeedback(settings.semanticLayerUrl, result, true);
                            return parsed;
                        } catch {
                            submitCacheFeedback(settings.semanticLayerUrl, result, false);
                            const fresh = await semanticLayerQuery(settings.semanticLayerUrl, {
                                query: cleanQuery,
                                rag_chunks: chunks,
                                system_prompt: INSIGHTS_SYSTEM,
                                session_id: sessionId,
                                cache_scope: periodLabel,
                                allow_template_cache: false,
                                skip_cache: true,
                            });
                            return validateInsights(parseJsonFromText(fresh.response));
                        }
                    }
                    return validateInsights(parseJsonFromText(result.response));
                },
                async () => {
                    const prompt = buildInsightsPrompt(snapshot, periodLabel);
                    const text = await ollamaChat(baseUrl, models.textModel, [
                        { role: 'user', content: prompt },
                    ], { jsonFormat: true });
                    return validateInsights(parseJsonFromText(text));
                },
                'generateInsights',
            );
        },

        async chat(
            messages: AiChatMessage[],
            snapshot: AiBusinessSnapshot,
            actionContext: AiActionContext,
            options?: AiProviderCallOptions,
        ): Promise<AiChatResult> {
            if (messages.length === 0) {
                throw new Error('At least one message is required.');
            }

            const models = await resolveModels(settings);
            const latest = (messages[messages.length - 1]?.content ?? '').trim();
            const isSingleTurn = messages.length === 1;
            const sessionId = isSingleTurn
                ? (options?.sessionId?.trim() || 'single-turn')
                : deriveMultiTurnSessionId(messages, options?.sessionId);
            const chunks = buildChatRagChunks(snapshot, actionContext, messages);

            return withSemanticFallback(
                settings,
                models,
                async () => {
                    const result = await semanticLayerQuery(settings.semanticLayerUrl, {
                        query: latest,
                        rag_chunks: chunks,
                        system_prompt: CHAT_SYSTEM,
                        session_id: sessionId,
                        cache_scope: snapshot.period,
                        allow_template_cache: isSingleTurn,
                    });

                    // Tier 2 template cache hit: hydrate live snapshot slots & verify guards.
                    if (result.cache_hit && result.cache_tier === 'template') {
                        const hydrated = hydrateTemplate(result.template, snapshot, actionContext);
                        if (hydrated.ok === true) {
                            submitCacheFeedback(settings.semanticLayerUrl, result, true);
                            return hydrated.result;
                        }
                        // Only penalize corrupted/invalid templates; polarity shifts just bypass template.
                        const failReason = 'reason' in hydrated ? hydrated.reason : 'invalid_template';
                        if (failReason === 'invalid_template' || failReason === 'unsafe_action' || failReason === 'validation_failed') {
                            submitCacheFeedback(settings.semanticLayerUrl, result, false);
                        }
                        const fresh = await semanticLayerQuery(settings.semanticLayerUrl, {
                            query: latest,
                            rag_chunks: chunks,
                            system_prompt: CHAT_SYSTEM,
                            session_id: sessionId,
                            cache_scope: snapshot.period,
                            allow_template_cache: false,
                            skip_cache: true,
                        });
                        const freshParsed = parseChatResponseText(fresh.response);
                        if (isSingleTurn) {
                            const tpl = extractIntentTemplate(latest, freshParsed, snapshot, actionContext);
                            if (tpl) {
                                void semanticLayerStoreTemplate(settings.semanticLayerUrl, {
                                    query: latest,
                                    system_prompt: CHAT_SYSTEM,
                                    template: tpl as unknown as Record<string, unknown>,
                                    domains: tpl.domains,
                                });
                            }
                        }
                        return freshParsed;
                    }

                    // Tier 1 exact cache hit: validate JSON strictly and report feedback.
                    if (result.cache_hit) {
                        try {
                            const parsed = validateChatResponse(parseJsonFromText(result.response));
                            submitCacheFeedback(settings.semanticLayerUrl, result, true);
                            return parsed;
                        } catch {
                            submitCacheFeedback(settings.semanticLayerUrl, result, false);
                            const fresh = await semanticLayerQuery(settings.semanticLayerUrl, {
                                query: latest,
                                rag_chunks: chunks,
                                system_prompt: CHAT_SYSTEM,
                                session_id: sessionId,
                                cache_scope: snapshot.period,
                                allow_template_cache: false,
                                skip_cache: true,
                            });
                            return parseChatResponseText(fresh.response);
                        }
                    }

                    // Cache miss: parse inference response and extract a Tier 2 template if single-turn.
                    const parsed = parseChatResponseText(result.response);
                    if (isSingleTurn) {
                        const tpl = extractIntentTemplate(latest, parsed, snapshot, actionContext);
                        if (tpl) {
                            void semanticLayerStoreTemplate(settings.semanticLayerUrl, {
                                query: latest,
                                system_prompt: CHAT_SYSTEM,
                                template: tpl as unknown as Record<string, unknown>,
                                domains: tpl.domains,
                            });
                        }
                    }
                    return parsed;
                },
                async () => {
                    const prompt = buildChatPrompt(snapshot, actionContext, messages);
                    const text = await ollamaChat(baseUrl, models.textModel, [
                        { role: 'user', content: prompt },
                    ], { jsonFormat: true });
                    return parseChatResponseText(text);
                },
                'chat',
            );
        },
    };
}
