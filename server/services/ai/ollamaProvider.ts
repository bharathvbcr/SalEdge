import type { AiBusinessSnapshot, AiActionContext, AiChatMessage, AiChatResult, AiInsightsResult, PurchaseExtractionResult } from '../../../types.js';
import { buildChatPrompt, buildInsightsPrompt, buildInvoiceExtractionPrompt, buildInvoiceVerificationPrompt, TEST_CONNECTION_PROMPT } from './prompts.js';
import { parseJsonFromText, parseChatResponseText, validateInsights, validatePurchaseExtraction } from './jsonUtils.js';
import { clearOllamaModelCache, isVisionCapableModel, resolveOllamaModels, type ResolvedOllamaModels } from './ollamaModels.js';
import { validateOllamaBaseUrl } from '../../security/urlValidation.js';
import type { AiProvider, AiRequestOptions, ResolvedAiSettings } from './types.js';

interface OllamaChatResponse {
    message?: { content?: string };
    error?: string;
}

export const OLLAMA_CHAT_TIMEOUT_MS = 120_000;
export const OLLAMA_VISION_TIMEOUT_MS = 180_000;
export const OLLAMA_DEFAULT_TEMPERATURE = 0.1;
export const OLLAMA_DEFAULT_NUM_PREDICT = 2048;
export const OLLAMA_VISION_NUM_PREDICT = 4096;

/**
 * Thrown when Ollama is reachable but no vision-capable model is installed.
 * Distinguishes capability mismatch from backend outage so circuit breakers
 * do not open for text traffic while still allowing cloud failover.
 */
export class OllamaNoVisionModelError extends Error {
    constructor(selectedModel: string) {
        super(
            `No vision-capable Ollama model found (selected "${selectedModel}" cannot read images). ` +
            'Install one, e.g.: ollama pull llama3.2-vision',
        );
        this.name = 'OllamaNoVisionModelError';
    }
}

export interface OllamaChatOptions {
    jsonFormat?: boolean;
    temperature?: number;
    numPredict?: number;
    timeoutMs?: number;
}

export async function ollamaChat(
    baseUrl: string,
    model: string,
    messages: { role: string; content: string; images?: string[] }[],
    options?: OllamaChatOptions,
): Promise<string> {
    const validatedBaseUrl = await validateOllamaBaseUrl(baseUrl);
    const hasImages = messages.some(m => m.images && m.images.length > 0);
    const defaultTimeout = hasImages ? OLLAMA_VISION_TIMEOUT_MS : OLLAMA_CHAT_TIMEOUT_MS;
    const timeoutMs = Math.max(1, options?.timeoutMs ?? defaultTimeout);
    const temperature = options?.temperature ?? OLLAMA_DEFAULT_TEMPERATURE;
    const numPredict = options?.numPredict ?? (hasImages ? OLLAMA_VISION_NUM_PREDICT : OLLAMA_DEFAULT_NUM_PREDICT);

    const res = await fetch(`${validatedBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        // Bound generation so a wedged model load can't hang API requests.
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
            model,
            messages,
            stream: false,
            options: {
                temperature,
                num_predict: numPredict,
            },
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

async function resolveModels(settings: ResolvedAiSettings, timeoutMs?: number): Promise<ResolvedOllamaModels> {
    return resolveOllamaModels({
        baseUrl: settings.ollamaBaseUrl,
        visionModel: settings.ollamaVisionModel,
        textModel: settings.ollamaTextModel,
        timeoutMs,
    });
}

/**
 * Direct Ollama provider (no semantic sidecar or cloud failover).
 * Model discovery is deferred to execution time and bounded by the caller's timeout budget.
 */
export function createOllamaProvider(settings: ResolvedAiSettings): AiProvider {
    const baseUrl = settings.ollamaBaseUrl;

    return {
        async testConnection() {
            try {
                clearOllamaModelCache(baseUrl);
                const models = await resolveModels(settings);
                const text = await ollamaChat(baseUrl, models.textModel, [
                    { role: 'user', content: TEST_CONNECTION_PROMPT },
                ], { jsonFormat: true, numPredict: 64 });
                parseJsonFromText(text);

                const modelSummary = `Text: ${models.textModel}, Vision: ${models.visionModel} (${models.available.length} model${models.available.length === 1 ? '' : 's'} available).`;
                return {
                    ok: true,
                    message: `Connected to Ollama. Using ${modelSummary}`,
                };
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : 'Ollama connection failed.';
                return { ok: false, message: errMsg };
            }
        },

        async extractPurchaseInvoice(
            imageBase64,
            mimeType,
            verification,
            options?: AiRequestOptions,
        ): Promise<PurchaseExtractionResult> {
            void mimeType;
            const startedAt = Date.now();
            const totalBudget = options?.timeoutMs ?? OLLAMA_VISION_TIMEOUT_MS;
            const models = await resolveModels(settings, totalBudget);

            // Sending an invoice to a TEXT-only model yields hallucinated
            // bills that look legitimate — hard-fail instead.
            if (!isVisionCapableModel(models.visionModel, models.visionModelCapabilities)) {
                throw new OllamaNoVisionModelError(models.visionModel);
            }

            const remainingMs = Math.max(1, totalBudget - (Date.now() - startedAt));
            const prompt = verification
                ? buildInvoiceVerificationPrompt(verification)
                : buildInvoiceExtractionPrompt();
            const text = await ollamaChat(baseUrl, models.visionModel, [
                { role: 'user', content: prompt, images: [imageBase64] },
            ], {
                jsonFormat: true,
                temperature: OLLAMA_DEFAULT_TEMPERATURE,
                numPredict: OLLAMA_VISION_NUM_PREDICT,
                timeoutMs: remainingMs,
            });
            const validated = validatePurchaseExtraction(parseJsonFromText(text));
            return {
                ...validated,
                meta: {
                    provider: 'ollama',
                    model: models.visionModel,
                    fallback: false,
                    cacheHit: false,
                    attemptedProviders: ['ollama'],
                },
            };
        },

        async generateInsights(
            snapshot: AiBusinessSnapshot,
            periodLabel: string,
            options?: AiRequestOptions,
        ): Promise<AiInsightsResult> {
            const startedAt = Date.now();
            const totalBudget = options?.timeoutMs ?? OLLAMA_CHAT_TIMEOUT_MS;
            const models = await resolveModels(settings, totalBudget);
            const remainingMs = Math.max(1, totalBudget - (Date.now() - startedAt));

            const prompt = buildInsightsPrompt(snapshot, periodLabel);
            const text = await ollamaChat(baseUrl, models.textModel, [
                { role: 'user', content: prompt },
            ], {
                jsonFormat: true,
                temperature: OLLAMA_DEFAULT_TEMPERATURE,
                numPredict: OLLAMA_DEFAULT_NUM_PREDICT,
                timeoutMs: remainingMs,
            });
            const validated = validateInsights(parseJsonFromText(text));
            return {
                ...validated,
                meta: {
                    provider: 'ollama',
                    model: models.textModel,
                    fallback: false,
                    cacheHit: false,
                    attemptedProviders: ['ollama'],
                },
            };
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

            const startedAt = Date.now();
            const totalBudget = options?.timeoutMs ?? OLLAMA_CHAT_TIMEOUT_MS;
            const models = await resolveModels(settings, totalBudget);
            const remainingMs = Math.max(1, totalBudget - (Date.now() - startedAt));

            const prompt = buildChatPrompt(snapshot, actionContext, messages);
            const text = await ollamaChat(baseUrl, models.textModel, [
                { role: 'user', content: prompt },
            ], {
                jsonFormat: true,
                temperature: OLLAMA_DEFAULT_TEMPERATURE,
                numPredict: OLLAMA_DEFAULT_NUM_PREDICT,
                timeoutMs: remainingMs,
            });
            const parsed = parseChatResponseText(text, actionContext);
            return {
                ...parsed,
                meta: {
                    provider: 'ollama',
                    model: models.textModel,
                    fallback: false,
                    cacheHit: false,
                    attemptedProviders: ['ollama'],
                },
            };
        },
    };
}
