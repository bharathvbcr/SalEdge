import React from 'react';
import { Page } from '../types.ts';
import { useTheme } from '../context/ThemeContext.tsx';
import { useWorkspace } from '../context/WorkspaceContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { NotificationCenter } from './NotificationCenter.tsx';
import { AiChatPanel } from './AiChatPanel.tsx';
import { IconMenu, IconSun, IconMoon, IconSparkles } from './icons.tsx';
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
};

interface AppHeaderProps {
    activePage: Page;
    onMenuClick: () => void;
    onNavigate: (page: Page) => void;
}

export const AppHeader: React.FC<AppHeaderProps> = ({ activePage, onMenuClick, onNavigate }) => {
    const { theme, setTheme } = useTheme();
    const { isDemoMode, isProvisioned, isSwitching, switchMode } = useWorkspace();
    const { userRole } = useAuth();
    const { addToast } = useToast();
    const { mode, setMode } = useTerminology();
    const pageTitle = PAGE_TITLES[activePage] ?? activePage;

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
                    onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                    className="btn-icon"
                    aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                    title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
                >
                    {theme === 'dark'
                        ? <IconSun className="h-5 w-5" />
                        : <IconMoon className="h-5 w-5" />
                    }
                </button>
                {activePage !== 'Mobile' && (
                    <NotificationCenter onNavigate={onNavigate} />
                )}
            </div>
        </header>
    );
};
