import type {
    AiSettings,
    AiActionContext,
    AiBusinessSnapshot,
    AiChatMessage,
    AiChatResult,
    AiEffectiveProvider,
    AiInsightsResult,
    AiResponseMeta,
    PurchaseExtractionResult,
} from '../../../types.js';
import type { InvoiceVerificationContext } from './prompts.js';

export interface ResolvedAiSettings {
    enabled: boolean;
    provider: 'gemini' | 'ollama';
    geminiApiKey?: string;
    geminiModel: string;
    ollamaBaseUrl: string;
    ollamaVisionModel: string;
    ollamaTextModel: string;
    semanticLayerEnabled: boolean;
    semanticLayerUrl: string;
    allowCloudFallback: boolean;
}

export interface AiRequestOptions {
    timeoutMs?: number;
    sessionId?: string;
}

export type AiProviderCallOptions = AiRequestOptions;

export interface AiProvider {
    testConnection(): Promise<{ ok: boolean; message: string }>;
    extractPurchaseInvoice(
        imageBase64: string,
        mimeType: string,
        verification?: InvoiceVerificationContext,
        options?: AiRequestOptions,
    ): Promise<PurchaseExtractionResult>;
    generateInsights(
        snapshot: AiBusinessSnapshot,
        periodLabel: string,
        options?: AiRequestOptions,
    ): Promise<AiInsightsResult>;
    chat(
        messages: AiChatMessage[],
        snapshot: AiBusinessSnapshot,
        actionContext: AiActionContext,
        options?: AiRequestOptions,
    ): Promise<AiChatResult>;
}

export type {
    AiSettings,
    AiBusinessSnapshot,
    AiEffectiveProvider,
    AiInsightsResult,
    AiResponseMeta,
    PurchaseExtractionResult,
};
