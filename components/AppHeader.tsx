import React from 'react';
import { Page } from '../types.ts';
import { useTheme } from '../context/ThemeContext.tsx';
import { useOfflineOutbox } from '../context/OfflineOutboxContext.tsx';
import { useWorkspace } from '../context/WorkspaceContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { NotificationCenter } from './NotificationCenter.tsx';
import { AiChatPanel } from './AiChatPanel.tsx';
import { IconMenu, IconSun, IconMoon, IconSparkles, IconHelpCircle, IconRefresh, IconCloudOff, IconAlertTriangle } from './icons.tsx';
import { BrandMark } from './BrandMark.tsx';

const PAGE_TITLES: Record<Page, string> = {
    'Dashboard': 'Dashboard',
    'Sales': 'Sales & Billing',
    'Purchases': 'Purchases',
    'Banking': 'Banking',
    'Customers': 'Customers',
    'Products': 'Products',
    'Expenses': 'Expenses',
    'Charging Services': 'Services',
    'Warranty': 'Warranty',
    'Reports': 'Reports',
    'Settings': 'Settings',
    'Mobile': 'Mobile Scanner',
    'Support': 'Support & Diagnostics',
};

interface AppHeaderProps {
    activePage: Page;
    onMenuClick: () => void;
    onNavigate: (page: Page) => void;
}

export const AppHeader: React.FC<AppHeaderProps> = ({ activePage, onMenuClick, onNavigate }) => {
    const { theme, setTheme } = useTheme();
    const { isOnline, pendingCount, conflicts, isSyncing, syncAll, openConflictModal } = useOfflineOutbox();
    const { isDemoMode, isProvisioned, isSwitching, switchMode } = useWorkspace();
    const { userRole } = useAuth();
    const { addToast } = useToast();
    const { mode, setMode } = useTerminology();
    const pageTitle = PAGE_TITLES[activePage] ?? activePage;
    const hasConflicts = conflicts.length > 0;

    const handleToggleWorkspace = async () => {
        try {
            if (isDemoMode) {
                await switchMode('live');
                addToast(
                    isProvisioned ? 'Switched back to Live Books.' : 'Exited Demo Sandbox.',
                    'info'
                );
            } else {
                await switchMode('demo');
                addToast('Switched to isolated Demo Sandbox.', 'info');
            }
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to switch workspace mode.', 'error');
        }
    };

    return (
        <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border-color bg-bg-secondary/90 backdrop-blur-md print-hidden sticky top-0 z-20">
            <div className="flex items-center gap-3 min-w-0">
                <button
                    onClick={onMenuClick}
                    className="btn-icon md:hidden flex-shrink-0 -ml-1"
                    aria-label="Open menu"
                >
                    <IconMenu className="h-5 w-5" />
                </button>
                <div className="flex items-center gap-2 min-w-0 md:hidden">
                    <BrandMark className="h-8 w-8" />
                    <div className="min-w-0">
                        <h1 className="text-base font-bold text-text-primary truncate leading-tight">
                            {pageTitle}
                        </h1>
                        <p className="text-[10px] text-text-muted truncate font-medium">SalEdge</p>
                    </div>
                </div>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
                {/* Live connection & offline outbox status badge */}
                <div className="flex items-center gap-1" data-testid="header-sync-badge">
                    {hasConflicts ? (
                        <button
                            type="button"
                            onClick={openConflictModal}
                            className="inline-flex items-center gap-1.5 rounded-full border border-status-red-text/30 bg-status-red-bg px-2.5 py-1 text-xs font-semibold text-status-red-text hover:opacity-90 transition-opacity"
                            title="Review offline sync conflicts"
                        >
                            <IconAlertTriangle className="h-3.5 w-3.5" />
                            <span>{conflicts.length} Conflict{conflicts.length === 1 ? '' : 's'}</span>
                        </button>
                    ) : pendingCount > 0 ? (
                        <div className="inline-flex items-center rounded-full border border-status-yellow-text/30 bg-status-yellow-bg overflow-hidden">
                            <button
                                type="button"
                                onClick={() => onNavigate('Support')}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-status-yellow-text hover:bg-black/5 transition-colors"
                                title="View queued offline writes in Support & Diagnostics"
                            >
                                <IconCloudOff className="h-3.5 w-3.5" />
                                <span>{pendingCount} Pending</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => void syncAll()}
                                disabled={isSyncing}
                                className="inline-flex items-center gap-1 border-l border-status-yellow-text/25 px-2 py-1 text-xs font-semibold text-status-yellow-text hover:bg-black/10 disabled:opacity-60 transition-colors"
                                title="Sync pending offline changes now"
                                aria-label="Sync pending offline changes"
                            >
                                <IconRefresh className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                                <span className="hidden sm:inline">{isSyncing ? 'Syncing' : 'Sync'}</span>
                            </button>
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => onNavigate('Support')}
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                isOnline
                                    ? 'border-border-color bg-bg-tertiary/60 text-text-secondary hover:text-text-primary'
                                    : 'border-status-red-text/30 bg-status-red-bg text-status-red-text'
                            }`}
                            title={isOnline ? 'Connected — click to open Support & Diagnostics' : 'Offline — click to open Support & Diagnostics'}
                        >
                            <span
                                className={`h-2 w-2 rounded-full ${isOnline ? 'bg-green-500' : 'bg-red-500'}`}
                                aria-hidden="true"
                            />
                            <span className="hidden sm:inline">{isOnline ? 'Online' : 'Offline'}</span>
                        </button>
                    )}
                </div>

                {(userRole === 'admin' || isDemoMode || !isProvisioned) && (
                    <button
                        type="button"
                        onClick={handleToggleWorkspace}
                        disabled={isSwitching}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
                            isDemoMode
                                ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25'
                                : 'bg-bg-tertiary/70 border-border-color text-text-secondary hover:text-text-primary hover:bg-bg-tertiary'
                        }`}
                        title={isDemoMode ? 'Return to Live Books' : 'Explore SalEdge in an isolated Demo Sandbox'}
                    >
                        <IconSparkles className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">
                            {isSwitching ? 'Switching…' : isDemoMode ? 'Exit Demo' : 'Demo Sandbox'}
                        </span>
                    </button>
                )}
                <div
                    role="group"
                    aria-label="Terminology mode"
                    className="inline-flex items-center p-0.5 rounded-lg bg-bg-primary border border-border-color text-xs"
                    title="Switch between everyday shop labels (Simple) and standard GST/Tally labels (Accounting)"
                >
                    <button
                        type="button"
                        onClick={() => setMode('simple')}
                        aria-pressed={mode === 'simple'}
                        className={`px-2 py-1 rounded-md font-medium transition-colors ${
                            mode === 'simple'
                                ? 'bg-bg-secondary text-text-primary shadow-sm'
                                : 'text-text-muted hover:text-text-primary'
                        }`}
                    >
                        Simple
                    </button>
                    <button
                        type="button"
                        onClick={() => setMode('accounting')}
                        aria-pressed={mode === 'accounting'}
                        className={`px-2 py-1 rounded-md font-medium transition-colors ${
                            mode === 'accounting'
                                ? 'bg-bg-secondary text-text-primary shadow-sm'
                                : 'text-text-muted hover:text-text-primary'
                        }`}
                    >
                        Accounting
                    </button>
                </div>
                <AiChatPanel onNavigate={onNavigate} />
                <button
                    type="button"
                    onClick={() => onNavigate('Support')}
                    className={`btn-icon ${activePage === 'Support' ? 'text-brand-red bg-brand-red/10' : ''}`}
                    aria-label="Support & Diagnostics"
                    title="Support & Diagnostics (?)"
                >
                    <IconHelpCircle className="h-5 w-5" />
                </button>
                <button
                    onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
                    className="btn-icon"
                    aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
                    title={theme === 'light' ? 'Dark mode' : 'Light mode'}
                >
                    {theme === 'light'
                        ? <IconMoon className="h-5 w-5" />
                        : <IconSun className="h-5 w-5" />
                    }
                </button>
                {activePage !== 'Mobile' && (
                    <NotificationCenter onNavigate={onNavigate} />
                )}
            </div>
        </header>
    );
};
