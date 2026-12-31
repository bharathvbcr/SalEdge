import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { validateGspUrl, UrlValidationError, type DnsLookupFn } from '../../security/urlValidation.js';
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
    resolveDns?: DnsLookupFn;
}

/**
 * DNS override that always answers with the already-validated address. Node asks
 * for every address (happy eyeballs) by default and then expects an array, so the
 * answer must have the shape that was requested.
 */
export function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
    return (_host, opts, cb) => {
        if (opts.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
    };
}

function sendPinnedHttpsRequest(
    targetUrl: URL,
    pinnedAddress: string,
    family: 4 | 6,
    hostname: string,
    options: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }
): Promise<GspTransportResponse> {
    return new Promise((resolve, reject) => {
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
                lookup: pinnedLookup(pinnedAddress, family),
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
        const validated = await validateGspUrl(currentUrl, { resolveDns: options.resolveDns });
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
            throw new UrlValidationError('GSP returned a redirect without a Location header.');
        }

        let nextUrl: URL;
        try {
            nextUrl = new URL(location, validated.url);
        } catch {
            throw new UrlValidationError('GSP returned a malformed redirect Location.');
        }

        // Validate redirect target immediately so non-HTTPS or private targets are blocked.
        await validateGspUrl(nextUrl.toString(), { resolveDns: options.resolveDns });

        if (hop === MAX_REDIRECTS) {
            throw new UrlValidationError('GSP exceeded maximum allowed redirects.');
        }

        currentUrl = nextUrl.toString();
        if (response.status === 303) {
            method = 'GET';
            body = undefined;
        }
    }

    throw new UrlValidationError('GSP redirect handling terminated unexpectedly.');
}
