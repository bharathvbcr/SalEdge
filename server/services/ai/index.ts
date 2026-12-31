import type { AiSettings } from '../../../types.js';
import { createAiRouter } from './router.js';
import { getActiveSemanticLayerUrl } from './semanticLayerProcess.js';
import type { AiProvider, ResolvedAiSettings } from './types.js';

export { parseJsonFromText, validatePurchaseExtraction, validateInsights, detectMimeType } from './jsonUtils.js';
export {
    inferReportPeriodFromMessage,
    isValidReportPeriod,
    parseReferenceDateKey,
} from './periodParser.js';
export { buildServerAiBusinessSnapshot } from './serverSnapshot.js';
export {
    clearOllamaModelCache,
    fetchOllamaModelNames,
    resolveOllamaModels,
    resolveModelsFromList,
    type ResolvedOllamaModels,
} from './ollamaModels.js';
export {
    CircuitBreaker,
    CircuitBreakerRegistry,
    RequestBudget,
    defaultCircuitBreakers,
} from './circuitBreaker.js';
export { createAiRouter, type AiRouterDependencies } from './router.js';

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
    if (value === undefined || value === '') return defaultValue;
    return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes';
}

export function resolveAiSettings(settings: AiSettings): ResolvedAiSettings {
    // Always bind to the server-managed semantic layer instance — never accept
    // client-supplied semanticLayerUrl overrides.
    const semanticLayerUrl = getActiveSemanticLayerUrl();

    const semanticLayerEnabled =
        settings.provider === 'ollama'
        && settings.semanticLayerEnabled !== false
        && parseBoolEnv(process.env.SEMANTIC_LAYER_ENABLED, true);

    // Cloud failover from local Ollama to Gemini requires explicit opt-in.
    const allowCloudFallback = settings.allowCloudFallback === true;

    return {
        enabled: settings.enabled,
        provider: settings.provider,
        geminiApiKey: settings.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || undefined,
        geminiModel: settings.geminiModel?.trim() || 'gemini-2.0-flash',
        ollamaBaseUrl: settings.ollamaBaseUrl?.trim() || process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434',
        ollamaVisionModel: settings.ollamaVisionModel?.trim() || 'auto',
        ollamaTextModel: settings.ollamaTextModel?.trim() || 'auto',
        semanticLayerEnabled,
        semanticLayerUrl,
        allowCloudFallback,
    };
}

export function createAiProvider(settings: ResolvedAiSettings): AiProvider {
    return createAiRouter(settings);
}
