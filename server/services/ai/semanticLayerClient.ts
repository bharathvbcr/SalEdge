export type SemanticIntent =
    | 'insights'
    | 'chat_action'
    | 'chat_analytics'
    | 'chat_lookup'
    | 'general';

export interface SemanticChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface SemanticRagChunk {
    id: string;
    text: string;
    metadata?: Record<string, unknown>;
}

export interface SemanticQueryRequest {
    query: string;
    rag_chunks?: SemanticRagChunk[];
    system_prompt?: string;
    session_id?: string;
    intent?: SemanticIntent;
    messages?: SemanticChatMessage[];
    response_format?: 'json' | 'text';
}

export interface SemanticQueryResponse {
    response: string;
    cache_hit: boolean;
    model_id: string;
    complexity_score: number;
    semantic_latency_ms: number;
    total_latency_ms: number;
    diagnostics: Record<string, unknown>;
}

export interface SemanticHealthStatus {
    available: boolean;
    url: string;
    message: string;
    latencyMs?: number;
}

function normalizeBaseUrl(url: string): string {
    return url.replace(/\/$/, '');
}

export async function checkSemanticLayerHealth(
    baseUrl: string,
    timeoutMs = 3000,
    options?: { expectInstance?: string },
): Promise<SemanticHealthStatus> {
    const url = normalizeBaseUrl(baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();

    try {
        const res = await fetch(`${url}/health`, { signal: controller.signal });
        const latencyMs = Date.now() - started;
        if (!res.ok) {
            return {
                available: false,
                url,
                message: `Semantic layer health check failed (${res.status}).`,
                latencyMs,
            };
        }
        const bodyText = await res.text().catch(() => '');
        let bodyJson: Record<string, unknown> = {};
        try { bodyJson = JSON.parse(bodyText) as Record<string, unknown>; } catch { /* ignore */ }
        const isBsmsSemantic = bodyJson.status === 'ok' && !('service' in bodyJson);
        if (!isBsmsSemantic) {
            return {
                available: false,
                url,
                message: `Port ${url} is occupied by another service (${String(bodyJson.service ?? 'unknown')}), not the BSMS semantic layer.`,
                latencyMs,
            };
        }
        // A stale orphan of a PREVIOUS app build can occupy the port and pass
        // the generic fingerprint — reject version mismatches outright.
        if (
            options?.expectInstance !== undefined &&
            typeof bodyJson.instance === 'string' &&
            bodyJson.instance.length > 0 &&
            bodyJson.instance !== options.expectInstance
        ) {
            return {
                available: false,
                url,
                message: 'Stale semantic layer instance detected (previous build). Restarting…',
                latencyMs,
            };
        }
        return {
            available: true,
            url,
            message: `Semantic layer is healthy (${url}).`,
            latencyMs,
        };
    } catch (err) {
        const message =
            err instanceof Error && err.name === 'AbortError'
                ? `Semantic layer timed out after ${timeoutMs}ms (${url}).`
                : `Semantic layer unreachable at ${url}: ${err instanceof Error ? err.message : 'connection failed'}`;
        return { available: false, url, message };
    } finally {
        clearTimeout(timer);
    }
}

export async function semanticLayerQuery(
    baseUrl: string,
    body: SemanticQueryRequest,
    timeoutMs = 120_000,
): Promise<SemanticQueryResponse> {
    const url = normalizeBaseUrl(baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(`${url}/v1/query`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: body.query,
                rag_chunks: body.rag_chunks ?? [],
                system_prompt: body.system_prompt ?? 'You are a helpful assistant.',
                session_id: body.session_id,
                ...(body.intent !== undefined ? { intent: body.intent } : {}),
                ...(body.messages !== undefined ? { messages: body.messages } : {}),
                ...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
            }),
            signal: controller.signal,
        });

        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Semantic layer error (${res.status}): ${detail || res.statusText}`);
        }

        return (await res.json()) as SemanticQueryResponse;
    } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
            throw new Error(`Semantic layer query timed out after ${timeoutMs}ms.`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}
