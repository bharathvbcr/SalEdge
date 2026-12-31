import { GoogleGenerativeAI } from '@google/generative-ai';
import type { AiBusinessSnapshot, AiActionContext, AiChatMessage, AiChatResult, AiInsightsResult, PurchaseExtractionResult } from '../../../types.js';
import { buildChatPrompt, buildInsightsPrompt, buildInvoiceExtractionPrompt, buildInvoiceVerificationPrompt, TEST_CONNECTION_PROMPT } from './prompts.js';
import { parseJsonFromText, parseChatResponseText, validateInsights, validatePurchaseExtraction } from './jsonUtils.js';
import type { AiProvider, AiRequestOptions, ResolvedAiSettings } from './types.js';

const DEFAULT_GEMINI_TIMEOUT_MS = 120_000;

export function createGeminiProvider(settings: ResolvedAiSettings): AiProvider {
    const apiKey = settings.geminiApiKey;
    if (!apiKey) {
        throw new Error('Gemini API key is not configured.');
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const modelName = settings.geminiModel;

    async function generateText(
        prompt: string,
        image?: { data: string; mimeType: string },
        timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS,
    ): Promise<string> {
        const effectiveTimeout = Math.max(1, timeoutMs);
        // Deterministic, bounded, JSON-typed output for what is a structured
        // extraction task (defaults are temperature 1 + prose-friendly).
        const model = genAI.getGenerativeModel(
            {
                model: modelName,
                generationConfig: {
                    temperature: 0.1,
                    maxOutputTokens: 4096,
                    responseMimeType: 'application/json',
                },
            },
            { timeout: effectiveTimeout }
        );
        const parts: Array<string | { inlineData: { data: string; mimeType: string } }> = [prompt];
        if (image) {
            parts.push({ inlineData: { data: image.data, mimeType: image.mimeType } });
        }
        const result = await model.generateContent(parts);
        const text = result.response.text();
        if (!text) throw new Error('Empty response from Gemini.');
        return text;
    }

    return {
        async testConnection() {
            try {
                const text = await generateText(TEST_CONNECTION_PROMPT);
                parseJsonFromText(text);
                return { ok: true, message: `Connected to Gemini (${modelName}).` };
            } catch (err) {
                return { ok: false, message: err instanceof Error ? err.message : 'Gemini connection failed.' };
            }
        },

        async extractPurchaseInvoice(
            imageBase64,
            mimeType,
            verification,
            options?: AiRequestOptions,
        ): Promise<PurchaseExtractionResult> {
            const prompt = verification
                ? buildInvoiceVerificationPrompt(verification)
                : buildInvoiceExtractionPrompt();
            const text = await generateText(prompt, { data: imageBase64, mimeType }, options?.timeoutMs);
            const validated = validatePurchaseExtraction(parseJsonFromText(text));
            return {
                ...validated,
                meta: {
                    provider: 'gemini',
                    model: modelName,
                    fallback: false,
                    attemptedProviders: ['gemini'],
                },
            };
        },

        async generateInsights(
            snapshot: AiBusinessSnapshot,
            periodLabel: string,
            options?: AiRequestOptions,
        ): Promise<AiInsightsResult> {
            const prompt = buildInsightsPrompt(snapshot, periodLabel);
            const text = await generateText(prompt, undefined, options?.timeoutMs);
            const validated = validateInsights(parseJsonFromText(text));
            return {
                ...validated,
                meta: {
                    provider: 'gemini',
                    model: modelName,
                    fallback: false,
                    attemptedProviders: ['gemini'],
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
            const prompt = buildChatPrompt(snapshot, actionContext, messages, { redactPii: true });
            const text = await generateText(prompt, undefined, options?.timeoutMs);
            const parsed = parseChatResponseText(text, actionContext);
            return {
                ...parsed,
                meta: {
                    provider: 'gemini',
                    model: modelName,
                    fallback: false,
                    attemptedProviders: ['gemini'],
                },
            };
        },
    };
}
