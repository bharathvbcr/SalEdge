import React, { Component, ErrorInfo, ReactNode } from 'react';
import { downloadDiagnosticsBundle, sanitizeString } from '../utils/diagnostics.ts';
import { getOutboxActiveUser, getOutboxMetadata } from '../utils/offlineOutbox.ts';

export const RECOVER_DASHBOARD_EVENT = 'bsms:navigate-dashboard';
export const RECOVER_DASHBOARD_FLAG = 'bsms_recover_dashboard';

interface ErrorBoundaryProps {
    children: ReactNode;
    fallback?: ReactNode;
}

interface ErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
    componentStack: string | null;
    pendingOutboxCount: number;
    downloadingDiagnostics: boolean;
    diagnosticsDownloaded: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
    public state: ErrorBoundaryState = {
        hasError: false,
        error: null,
        componentStack: null,
        pendingOutboxCount: 0,
        downloadingDiagnostics: false,
        diagnosticsDownloaded: false,
    };

    public static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
        return { hasError: true, error };
    }

    public componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
        console.error('ErrorBoundary caught an error:', error, errorInfo);
        this.setState({ componentStack: errorInfo.componentStack ?? null });
        void getOutboxMetadata(getOutboxActiveUser())
            .then(meta => this.setState({ pendingOutboxCount: meta.count }))
            .catch(() => { /* ignore */ });
    }

    private handleReset = (): void => {
        this.setState({
            hasError: false,
            error: null,
            componentStack: null,
            diagnosticsDownloaded: false,
        });
    };

    private handleReturnToDashboard = (): void => {
        try {
            sessionStorage.setItem(RECOVER_DASHBOARD_FLAG, '1');
        } catch {
            // Ignore storage errors
        }
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(RECOVER_DASHBOARD_EVENT));
        }
        this.handleReset();
    };

    private handleDownloadDiagnostics = async (): Promise<void> => {
        this.setState({ downloadingDiagnostics: true });
        try {
            await downloadDiagnosticsBundle({
                error: this.state.error,
                componentStack: this.state.componentStack,
            });
            this.setState({ diagnosticsDownloaded: true });
        } catch {
            // Best-effort export
        } finally {
            this.setState({ downloadingDiagnostics: false });
        }
    };

    public render(): ReactNode {
        if (this.state.hasError) {
            if (this.props.fallback) {
                return this.props.fallback;
            }

            const safeErrorMessage = this.state.error
                ? sanitizeString(this.state.error.message || 'Unexpected application error')
                : null;

            return (
                <div className="flex flex-col items-center justify-center min-h-screen bg-bg-primary p-6">
                    <div className="bg-bg-secondary rounded-xl p-6 sm:p-8 max-w-lg w-full text-center shadow-xl border border-border-color animate-slide-up space-y-4">
                        <div className="mx-auto w-14 h-14 rounded-full bg-status-red-bg flex items-center justify-center text-2xl">
                            ⚠️
                        </div>
                        <div>
                            <h1 className="text-xl font-bold text-text-primary mb-1">
                                Something went wrong
                            </h1>
                            <p className="text-text-secondary text-sm">
                                The application encountered an unexpected error. You can safely return to the dashboard or export a sanitized diagnostics report.
                            </p>
                        </div>

                        <div className="rounded-lg border border-status-yellow-text/30 bg-status-yellow-bg p-3 text-left text-xs text-status-yellow-text">
                            <p className="font-semibold">Offline Outbox Protection</p>
                            <p className="mt-0.5">
                                {this.state.pendingOutboxCount > 0
                                    ? `${this.state.pendingOutboxCount} unsaved edit(s) are safely preserved in your local browser outbox and can be synced once you return.`
                                    : 'Any unsaved edits queued in your local offline outbox remain safely preserved in this browser until you reconnect and sync.'}
                            </p>
                        </div>

                        {safeErrorMessage && (
                            <details className="text-left p-3 bg-bg-tertiary rounded-lg border border-border-color">
                                <summary className="text-sm text-text-muted cursor-pointer font-medium">
                                    Error Details
                                </summary>
                                <pre className="text-xs text-status-red-text mt-2 overflow-auto whitespace-pre-wrap">
                                    {safeErrorMessage}
                                </pre>
                            </details>
                        )}

                        <div className="flex flex-wrap gap-2.5 justify-center pt-1">
                            <button
                                type="button"
                                onClick={this.handleReturnToDashboard}
                                className="btn-primary text-sm"
                            >
                                Return to Dashboard
                            </button>
                            <button
                                type="button"
                                onClick={() => void this.handleDownloadDiagnostics()}
                                disabled={this.state.downloadingDiagnostics}
                                className="btn-secondary text-sm"
                            >
                                {this.state.downloadingDiagnostics
                                    ? 'Preparing Diagnostics…'
                                    : this.state.diagnosticsDownloaded
                                        ? 'Diagnostics Downloaded'
                                        : 'Download Diagnostics JSON'}
                            </button>
                            <button
                                type="button"
                                onClick={this.handleReset}
                                className="btn-secondary text-sm"
                            >
                                Try Again
                            </button>
                            <button
                                type="button"
                                onClick={() => window.location.reload()}
                                className="btn-secondary text-sm"
                            >
                                Reload Page
                            </button>
                        </div>

                        <p className="text-[11px] text-text-muted">
                            Diagnostics exports automatically exclude tokens, passwords, secrets, and raw business records.
                        </p>
                    </div>
                </div>
            );
        }

        return this.props.children;
    }
}
