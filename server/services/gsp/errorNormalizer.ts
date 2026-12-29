import type { GspNormalizedError, GspProviderId } from './types.js';

type DetailItem = { code: string; message: string };

function asRecord(val: unknown): Record<string, unknown> | null {
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function extractErrorDetailsList(raw: unknown): DetailItem[] {
    if (!Array.isArray(raw)) return [];
    const out: DetailItem[] = [];
    for (const item of raw) {
        const rec = asRecord(item);
        if (!rec) continue;
        const code = String(
            rec.ErrorCode ?? rec.error_code ?? rec.errorCode ?? rec.code ?? ''
        ).trim();
        const message = String(
            rec.ErrorMessage ?? rec.error_message ?? rec.errorMessage ?? rec.message ?? rec.error ?? ''
        ).trim();
        if (code || message) {
            out.push({
                code: code || 'GSP_ERROR',
                message: message || `Error ${code}`,
            });
        }
    }
    return out;
}

/**
 * Normalizes upstream error payloads across NIC Direct, ClearTax, and Generic
 * REST GSP formats into a single structured error object.
 */
export function normalizeGspError(
    provider: GspProviderId,
    httpStatus: number,
    body: unknown,
    operation?: string
): GspNormalizedError {
    const timestamp = new Date().toISOString();

    let parsed: unknown = body;
    if (typeof body === 'string') {
        const trimmed = body.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                parsed = trimmed;
            }
        }
    }

    // ClearTax sometimes returns a 1-element array of document responses
    if (Array.isArray(parsed) && parsed.length > 0) {
        parsed = parsed[0];
    }

    const rec = asRecord(parsed);
    if (rec) {
        // 1. ClearTax govt_response wrapper
        const govt = asRecord(rec.govt_response);
        if (govt) {
            const details = extractErrorDetailsList(govt.ErrorDetails ?? govt.error_details ?? govt.errors);
            if (details.length > 0) {
                return {
                    code: details[0]!.code,
                    message: details[0]!.message,
                    httpStatus,
                    provider,
                    operation,
                    details,
                    timestamp,
                };
            }
        }

        // 2. NIC Direct IRP ErrorDetails array (PascalCase or camelCase)
        const nicDetails = extractErrorDetailsList(
            rec.ErrorDetails ?? rec.errorDetails ?? rec.error_details ?? rec.errors
        );
        if (nicDetails.length > 0) {
            return {
                code: nicDetails[0]!.code,
                message: nicDetails[0]!.message,
                httpStatus,
                provider,
                operation,
                details: nicDetails,
                timestamp,
            };
        }

        // 3. Flat structured error object ({ ErrorCode, ErrorMessage } / { errorCode, error } / { code, message })
        const flatCode = String(
            rec.ErrorCode ?? rec.error_code ?? rec.errorCode ?? rec.code ?? ''
        ).trim();
        const flatMessage = String(
            rec.ErrorMessage ?? rec.error_message ?? rec.errorMessage ?? rec.message ?? rec.error ?? ''
        ).trim();

        if (flatCode || flatMessage) {
            const code = flatCode || `HTTP_${httpStatus}`;
            const message = flatMessage || `GSP rejected the request (${httpStatus}).`;
            return {
                code,
                message,
                httpStatus,
                provider,
                operation,
                details: [{ code, message }],
                timestamp,
            };
        }
    }

    if (typeof parsed === 'string' && parsed.trim()) {
        const snippet = parsed.trim().slice(0, 300);
        return {
            code: `HTTP_${httpStatus}`,
            message: snippet,
            httpStatus,
            provider,
            operation,
            timestamp,
        };
    }

    return {
        code: `HTTP_${httpStatus}`,
        message: `GSP rejected the request (HTTP ${httpStatus}).`,
        httpStatus,
        provider,
        operation,
        timestamp,
    };
}
