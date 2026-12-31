import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchLanMobileUrls } from '../utils/mobileConnect.ts';

async function makeQrDataUrl(text: string): Promise<string> {
    const QRCode = await import('qrcode');
    return QRCode.toDataURL(text, {
        width: 220,
        margin: 2,
        color: { dark: '#1e293b', light: '#ffffff' },
    });
}

function describeDiscoveryFailure(reason: 'no_network' | 'loopback_only' | 'api_unreachable' | 'unauthorized'): string {
    switch (reason) {
        case 'unauthorized':
            return 'Session expired — sign in again, then refresh.';
        case 'api_unreachable':
            return 'Could not reach the app server. Ensure it is running, then refresh.';
        case 'loopback_only':
            return 'This installation only accepts connections from this computer. To pair phones, run the SalEdge server with HTTPS on your network.';
        case 'no_network':
            return 'No Wi‑Fi address found on this computer. Connect to Wi‑Fi and refresh.';
    }
}

function fallbackCopyText(text: string): boolean {
    if (typeof document === 'undefined') return false;
    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(textarea);
        return ok;
    } catch {
        return false;
    }
}

export const MobileConnectPanel: React.FC = () => {
    const [urls, setUrls] = useState<string[]>([]);
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const [copyError, setCopyError] = useState<string | null>(null);
    const [certTab, setCertTab] = useState<'ios' | 'android'>('ios');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);
    const urlInputRef = useRef<HTMLInputElement>(null);

    const activeUrl = urls[selectedIndex] ?? null;
    const isHttps = activeUrl?.startsWith('https://') ?? false;

    const loadUrls = useCallback(async (cancelled: () => boolean) => {
        setLoading(true);
        setError(null);
        const discovered = await fetchLanMobileUrls();
        if (cancelled()) return;
        if (discovered.urls.length > 0) {
            setUrls(discovered.urls);
            setSelectedIndex(0);
            try {
                const dataUrl = await makeQrDataUrl(discovered.urls[0]);
                if (!cancelled()) setQrDataUrl(dataUrl);
            } catch {
                if (!cancelled()) setError('QR code unavailable — use the link below.');
            }
            if (!cancelled()) setLoading(false);
        } else {
            setUrls([]);
            setQrDataUrl(null);
            setError(describeDiscoveryFailure(discovered.error ?? 'api_unreachable'));
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        void loadUrls(() => cancelled);
        return () => { cancelled = true; };
    }, [loadUrls, refreshKey]);

    useEffect(() => {
        if (!activeUrl) return;
        let cancelled = false;
        setCopyError(null);
        makeQrDataUrl(activeUrl).then(dataUrl => {
            if (!cancelled) setQrDataUrl(dataUrl);
        }).catch(() => {
            if (!cancelled) setQrDataUrl(null);
        });
        return () => { cancelled = true; };
    }, [activeUrl]);

    const markCopied = () => {
        setCopyError(null);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const handleCopyFailure = () => {
        if (activeUrl && fallbackCopyText(activeUrl)) {
            markCopied();
            return;
        }
        setCopied(false);
        setCopyError('Clipboard access was blocked — select and copy the link above manually.');
        urlInputRef.current?.focus();
        urlInputRef.current?.select();
    };

    const copyUrl = () => {
        if (!activeUrl) return;
        setCopyError(null);
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(activeUrl).then(() => {
                markCopied();
            }).catch(() => {
                handleCopyFailure();
            });
        } else {
            handleCopyFailure();
        }
    };

    return (
        <div className="bg-bg-secondary border border-border-color rounded-xl p-5 space-y-4 text-left">
            <div className="flex flex-col sm:flex-row gap-5 items-center">
                <div className="flex-shrink-0 relative">
                    {loading ? (
                        <div className="w-[220px] h-[220px] rounded-xl bg-bg-tertiary animate-pulse" />
                    ) : qrDataUrl ? (
                        <img
                            src={qrDataUrl}
                            alt="QR code to open mobile companion on your phone"
                            className="w-[220px] h-[220px] rounded-xl border border-border-color bg-white p-2"
                        />
                    ) : (
                        <div className="w-[220px] h-[220px] rounded-xl bg-bg-tertiary flex items-center justify-center text-4xl">
                            📱
                        </div>
                    )}
                    {isHttps && !loading && (
                        <span className="absolute -top-2 -right-2 text-[10px] font-bold uppercase tracking-wide bg-green-600 text-white px-2 py-0.5 rounded-full">
                            HTTPS
                        </span>
                    )}
                </div>
                <div className="flex-1 space-y-3 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-text-primary">Connect your phone</p>
                        <button
                            type="button"
                            onClick={() => setRefreshKey(k => k + 1)}
                            className="text-xs text-brand-red font-semibold hover:underline"
                        >
                            Refresh
                        </button>
                    </div>
                    <ol className="text-sm text-text-muted space-y-1.5 list-decimal list-inside">
                        <li>Connect phone to the <strong className="text-text-secondary">same Wi‑Fi</strong></li>
                        <li>Scan the QR code with your camera</li>
                        <li>Sign in with your shop account</li>
                        <li>Tap <strong className="text-text-secondary">Add to Home Screen</strong> for quick access</li>
                    </ol>
                </div>
            </div>

            {isHttps && (
                <div className="bg-bg-tertiary rounded-lg p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                        <p className="text-xs font-semibold text-text-secondary">
                            First-visit HTTPS certificate steps
                        </p>
                        <div role="tablist" aria-label="Browser certificate instructions" className="inline-flex rounded-lg bg-bg-secondary p-0.5 border border-border-color">
                            <button
                                id="cert-tab-ios"
                                type="button"
                                role="tab"
                                aria-selected={certTab === 'ios'}
                                aria-controls="cert-panel-ios"
                                onClick={() => setCertTab('ios')}
                                className={`text-xs font-semibold px-2.5 py-1 rounded-md transition-colors ${
                                    certTab === 'ios'
                                        ? 'bg-brand-red text-white'
                                        : 'text-text-muted hover:text-text-primary'
                                }`}
                            >
                                iPhone (Safari)
                            </button>
                            <button
                                id="cert-tab-android"
                                type="button"
                                role="tab"
                                aria-selected={certTab === 'android'}
                                aria-controls="cert-panel-android"
                                onClick={() => setCertTab('android')}
                                className={`text-xs font-semibold px-2.5 py-1 rounded-md transition-colors ${
                                    certTab === 'android'
                                        ? 'bg-brand-red text-white'
                                        : 'text-text-muted hover:text-text-primary'
                                }`}
                            >
                                Android (Chrome)
                            </button>
                        </div>
                    </div>

                    {certTab === 'ios' ? (
                        <p id="cert-panel-ios" role="tabpanel" aria-labelledby="cert-tab-ios" className="text-xs text-text-muted">
                            <strong className="text-text-secondary">iPhone Safari:</strong> When Safari warns about the local certificate, tap <em>Show Details</em> → <em>visit this website</em> → <em>Visit Website</em>. This is required for camera scanning.
                        </p>
                    ) : (
                        <p id="cert-panel-android" role="tabpanel" aria-labelledby="cert-tab-android" className="text-xs text-text-muted">
                            <strong className="text-text-secondary">Android Chrome:</strong> When Chrome shows <em>Your connection is not private</em>, tap <em>Advanced</em> → <em>Proceed to address (unsafe)</em>. Traffic stays on your local shop Wi‑Fi and enables camera scanning.
                        </p>
                    )}
                </div>
            )}

            {error && !activeUrl && (
                <p className="text-sm text-amber-600 dark:text-amber-400" role="alert">{error}</p>
            )}
            {error && activeUrl && (
                <p className="text-xs text-text-muted">{error}</p>
            )}

            {urls.length > 1 && (
                <div className="flex flex-wrap gap-2">
                    {urls.map((url, i) => {
                        const host = new URL(url).hostname;
                        return (
                            <button
                                key={url}
                                type="button"
                                onClick={() => setSelectedIndex(i)}
                                className={`text-xs font-mono px-2.5 py-1 rounded-lg border transition-colors ${
                                    i === selectedIndex
                                        ? 'border-brand-red bg-brand-red/10 text-brand-red'
                                        : 'border-border-color text-text-muted hover:border-text-muted'
                                }`}
                            >
                                {host}
                            </button>
                        );
                    })}
                </div>
            )}

            {activeUrl && (
                <div className="space-y-1.5">
                    <div className="flex gap-2">
                        <input
                            ref={urlInputRef}
                            type="text"
                            readOnly
                            value={activeUrl}
                            aria-label="Mobile companion URL"
                            onFocus={e => e.currentTarget.select()}
                            className="flex-1 text-left text-sm bg-bg-tertiary rounded-lg px-3 py-2 font-mono text-text-primary border border-transparent focus:border-brand-red focus:outline-none min-w-0"
                        />
                        <button type="button" onClick={copyUrl} className="btn-primary btn-sm flex-shrink-0">
                            {copied ? 'Copied!' : 'Copy link'}
                        </button>
                    </div>
                    {copyError && (
                        <p role="alert" className="text-xs text-red-700 dark:text-red-300">
                            {copyError}
                        </p>
                    )}
                </div>
            )}
        </div>
    );
};
