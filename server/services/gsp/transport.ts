import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { validateGspUrl, SsrfValidationError, type DnsLookupFn } from './ssrf.js';
import type { GspTransportResponse } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SecureRequestOptions {
    url: string;
    method: 'POST' | 'PUT' | 'GET';
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    lookup?: DnsLookupFn;
}

function sendPinnedHttpsRequest(
    targetUrl: URL,
    pinnedAddress: string,
    family: 4 | 6,
    hostname: string,
    options: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }
): Promise<GspTransportResponse> {
    return new Promise((resolve, reject) => {
        const pinnedLookup: LookupFunction = (_host, _opts, cb) => {
            cb(null, pinnedAddress, family);
        };

        const req = https.request(
            {
                protocol: 'https:',
                hostname: targetUrl.hostname,
                port: targetUrl.port ? Number(targetUrl.port) : 443,
                path: `${targetUrl.pathname}${targetUrl.search}`,
                method: options.method,
                headers: {
                    ...options.headers,
                    Host: targetUrl.host,
                },
                servername: hostname,
                lookup: pinnedLookup,
                timeout: options.timeoutMs,
            },
            res => {
                const chunks: Buffer[] = [];
                let totalBytes = 0;
                const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap

                res.on('data', (chunk: Buffer) => {
                    totalBytes += chunk.length;
                    if (totalBytes > MAX_RESPONSE_BYTES) {
                        req.destroy(new Error('GSP response exceeded maximum allowed size.'));
                        return;
                    }
                    chunks.push(chunk);
                });

                res.on('end', () => {
                    const bodyText = Buffer.concat(chunks).toString('utf8');
                    let bodyJson: unknown = null;
                    if (bodyText.trim()) {
                        try {
                            bodyJson = JSON.parse(bodyText);
                        } catch {
                            bodyJson = null;
                        }
                    }
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        bodyText,
                        bodyJson,
                    });
                });

                res.on('error', reject);
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error(`GSP request timed out after ${options.timeoutMs}ms.`));
        });

        req.on('error', reject);

        if (options.body !== undefined) {
            req.write(options.body);
        }
        req.end();
    });
}

/**
 * Outbound HTTPS transport with DNS-pinned SSRF protection, strict redirect
 * validation (blocking any redirect to non-HTTPS or private/loopback targets),
 * and bounded timeouts.
 */
export async function secureGspRequest(options: SecureRequestOptions): Promise<GspTransportResponse> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let currentUrl = options.url;
    let method = options.method;
    let body = options.body;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const validated = await validateGspUrl(currentUrl, { lookup: options.lookup });
        const response = await sendPinnedHttpsRequest(
            validated.url,
            validated.pinnedAddress,
            validated.family,
            validated.hostname,
            { method, headers: options.headers, body, timeoutMs }
        );

        if (!REDIRECT_STATUSES.has(response.status)) {
            return response;
        }

        const locationHeader = response.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
        if (!location) {
            throw new SsrfValidationError('GSP returned a redirect without a Location header.');
        }

        let nextUrl: URL;
        try {
            nextUrl = new URL(location, validated.url);
        } catch {
            throw new SsrfValidationError('GSP returned a malformed redirect Location.');
        }

        // Validate redirect target immediately so non-HTTPS or private targets are blocked.
        await validateGspUrl(nextUrl.toString(), { lookup: options.lookup });

        if (hop === MAX_REDIRECTS) {
            throw new SsrfValidationError('GSP exceeded maximum allowed redirects.');
        }

        currentUrl = nextUrl.toString();
        if (response.status === 303) {
            method = 'GET';
            body = undefined;
        }
    }

    throw new SsrfValidationError('GSP redirect handling terminated unexpectedly.');
}
