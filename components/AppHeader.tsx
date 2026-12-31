import React from 'react';
import { Page } from '../types.ts';
import { useTheme } from '../context/ThemeContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { NotificationCenter } from './NotificationCenter.tsx';
import { AiChatPanel } from './AiChatPanel.tsx';
import { IconMenu, IconSun, IconMoon } from './icons.tsx';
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
    const { mode, setMode } = useTerminology();
    const pageTitle = PAGE_TITLES[activePage] ?? activePage;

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
