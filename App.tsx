


import React, { useState, Suspense, ReactNode, useEffect, useCallback } from 'react';
import { Page } from './types.ts';
import { Sidebar } from './components/Sidebar.tsx';
import { BottomNav } from './components/BottomNav.tsx';
import { AppDataProvider, useAppData } from './context/AppDataContext.tsx';
import { MasterDataProvider, useMasterData } from './context/MasterDataContext.tsx';
import { ThemeProvider } from './context/ThemeContext.tsx';
import { ConfigProvider, useConfig } from './context/ConfigContext.tsx';
import { ToastProvider, useToast } from './context/ToastContext.tsx';
import { ToastContainer } from './components/Toast.tsx';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { WorkspaceProvider, useWorkspace } from './context/WorkspaceContext.tsx';
import { TerminologyProvider } from './context/TerminologyContext.tsx';
import { NotificationProvider } from './context/NotificationContext.tsx';
import { LockScreen } from './components/LockScreen.tsx';
import { ForcePasswordChange } from './components/ForcePasswordChange.tsx';
import { CreateCompanyWizard } from './components/CreateCompanyWizard.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { setStorageConflictHandler, setStorageSaveHandlers, setStorageHydrationHandler } from './hooks/useApiStorage.tsx';
import { HydrationWarningBanner } from './components/HydrationWarningBanner.tsx';
import { AppHeader } from './components/AppHeader.tsx';
import { LoadingScreen, PageLoadingFallback } from './components/LoadingSpinner.tsx';
import { IconAlertTriangle } from './components/icons.tsx';
import { getDefaultPage, isPageAllowed } from './utils/roleAccess.ts';
import { clearMobilePageQuery, isMobileViewport, resolveInitialMobilePage, stashMobileRedirect, getRequestedPage } from './utils/mobileConnect.ts';
import { SessionTimeoutWarning } from './components/SessionTimeoutWarning.tsx';
import { QuickNavPalette } from './components/QuickNavPalette.tsx';

const DashboardPage = React.lazy(() => import('./components/DashboardPage.tsx').then(module => ({ default: module.DashboardPage })));
const SalesPage = React.lazy(() => import('./components/SalesPage.tsx').then(module => ({ default: module.SalesPage })));
const CustomersPage = React.lazy(() => import('./components/CustomersPage.tsx').then(module => ({ default: module.CustomersPage })));
const InventoryPage = React.lazy(() => import('./components/InventoryPage.tsx').then(module => ({ default: module.InventoryPage })));
const PurchasePage = React.lazy(() => import('./components/PurchasePage.tsx').then(module => ({ default: module.PurchasePage })));
const BankingPage = React.lazy(() => import('./components/BankingPage.tsx').then(module => ({ default: module.BankingPage })));
const ExpensesPage = React.lazy(() => import('./components/ExpensesPage.tsx').then(module => ({ default: module.ExpensesPage })));
const ChargingServicePage = React.lazy(() => import('./components/ChargingServicePage.tsx').then(module => ({ default: module.ChargingServicePage })));
const WarrantyPage = React.lazy(() => import('./components/WarrantyPage.tsx').then(module => ({ default: module.WarrantyPage })));
const ReportsPage = React.lazy(() => import('./components/ReportsPage.tsx').then(module => ({ default: module.ReportsPage })));
const SettingsPage = React.lazy(() => import('./components/SettingsPage.tsx').then(module => ({ default: module.SettingsPage })));
const MobileCompanionPage = React.lazy(() => import('./components/MobileCompanionPage.tsx').then(module => ({ default: module.MobileCompanionPage })));
const MobileCompanionDesktopHint = React.lazy(() => import('./components/MobileCompanionPage.tsx').then(module => ({ default: module.MobileCompanionDesktopHint })));

const DataLoadingGate: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { isLoading: configLoading } = useConfig();
    const { isLoading: masterLoading } = useMasterData();
    const { isLoading: appLoading } = useAppData();

    if (configLoading || masterLoading || appLoading) {
        return <LoadingScreen message="Loading shop data..." />;
    }

    return <>{children}</>;
};

const MainLayout: React.FC = () => {
    const { userRole } = useAuth();
    const { isDemoMode, isProvisioned, isSwitching, switchMode } = useWorkspace();
    const { addToast } = useToast();
    const [isSidebarOpen, setSidebarOpen] = useState(false);
    const [activePage, setActivePageState] = useState<Page>('Dashboard');
    const [pageInitialized, setPageInitialized] = useState(false);
    const [quickNavOpen, setQuickNavOpen] = useState(false);

    const handleReturnToLive = async () => {
        try {
            await switchMode('live');
            addToast(
                isProvisioned ? 'Returned to Live Books.' : 'Exited Demo Sandbox. Complete company setup to start Live Books.',
                'info'
            );
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to switch back to Live Books.', 'error');
        }
    };

    const handleResetDemo = async () => {
        try {
            await switchMode('demo', { resetDemo: true });
            addToast('Demo Sandbox data reset to fresh sample records.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to reset Demo Sandbox.', 'error');
        }
    };

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
                e.preventDefault();
                setQuickNavOpen(true);
            } else if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const target = e.target as HTMLElement | null;
                const isTyping = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
                if (!isTyping) {
                    e.preventDefault();
                    setQuickNavOpen(prev => !prev);
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, []);

    const closeQuickNav = useCallback(() => setQuickNavOpen(false), []);

    useEffect(() => {
        if (userRole && !pageInitialized) {
            const requestedPage = resolveInitialMobilePage();
            const defaultPage = getDefaultPage(userRole, {
                requestedPage,
                mobile: isMobileViewport(),
            });
            setActivePageState(defaultPage);
            setPageInitialized(true);
            if (requestedPage) clearMobilePageQuery();
        }
    }, [userRole, pageInitialized]);

    useEffect(() => {
        if (userRole && !isPageAllowed(userRole, activePage)) {
            setActivePageState(getDefaultPage(userRole));
        }
    }, [userRole, activePage]);

    const setActivePage = (page: Page) => {
        if (userRole && !isPageAllowed(userRole, page)) return;
        setActivePageState(page);
    };

    const renderPage = () => {
        switch (activePage) {
            case 'Dashboard': return <DashboardPage onNavigate={setActivePage} />;
            case 'Sales': return <SalesPage />;
            case 'Purchases': return <PurchasePage />;
            case 'Banking': return <BankingPage />;
            case 'Customers': return <CustomersPage onNavigate={setActivePage} />;
            case 'Products': return <InventoryPage />;
            case 'Expenses': return <ExpensesPage />;
            case 'Charging Services': return <ChargingServicePage />;
            case 'Warranty': return <WarrantyPage />;
            case 'Reports': return <ReportsPage />;
            case 'Settings': return <SettingsPage />;
            case 'Mobile': return (
                <>
                    <MobileCompanionPage onNavigate={setActivePage} />
                    <MobileCompanionDesktopHint />
                </>
            );
            default: return <DashboardPage onNavigate={setActivePage} />;
        }
    };

    const LoadingFallback = () => <PageLoadingFallback />;

    return (
        <div className="flex h-screen bg-bg-primary text-text-primary font-sans">
            <Sidebar
                isSidebarOpen={isSidebarOpen}
                setSidebarOpen={setSidebarOpen}
                activePage={activePage}
                setActivePage={setActivePage}
            />
            <main className="flex-1 flex flex-col overflow-hidden min-w-0">
                {isDemoMode && (
                    <div
                        role="status"
                        className="bg-amber-500 text-slate-950 px-4 py-2 text-xs sm:text-sm font-semibold flex flex-wrap items-center justify-between gap-2 print-hidden z-30 shadow-sm"
                    >
                        <div className="flex items-center gap-2 min-w-0">
                            <IconAlertTriangle className="h-4 w-4 flex-shrink-0" />
                            <span className="truncate">
                                Demo Sandbox Mode — Sample data is isolated and never affects Live Books.
                            </span>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                            <button
                                type="button"
                                onClick={handleResetDemo}
                                disabled={isSwitching}
                                className="px-2.5 py-1 rounded-md bg-slate-950/15 hover:bg-slate-950/25 text-slate-950 text-xs font-bold transition"
                            >
                                Reset Demo
                            </button>
                            <button
                                type="button"
                                onClick={handleReturnToLive}
                                disabled={isSwitching}
                                className="px-3 py-1 rounded-md bg-slate-950 hover:bg-slate-800 text-white text-xs font-bold transition"
                            >
                                {isProvisioned ? 'Return to Live Books' : 'Exit Demo & Setup Company'}
                            </button>
                        </div>
                    </div>
                )}
                <AppHeader
                    activePage={activePage}
                    onMenuClick={() => setSidebarOpen(true)}
                    onNavigate={setActivePage}
                />
                <div className="flex-1 overflow-y-auto pb-[calc(4rem+env(safe-area-inset-bottom))] md:pb-0">
                    <Suspense fallback={<LoadingFallback />}>
                        {renderPage()}
                    </Suspense>
                </div>
                <BottomNav activePage={activePage} setActivePage={setActivePage} />
            </main>
            {quickNavOpen && userRole && (
                <QuickNavPalette
                    userRole={userRole}
                    onNavigate={setActivePage}
                    onClose={closeQuickNav}
                />
            )}
        </div>
    );
};

const WorkspaceGate: React.FC<{ hydrationFailed: boolean }> = ({ hydrationFailed }) => {
    const { status, isLoading, isProvisioned, isDemoMode, activeMode, workspaceRevision, refreshStatus } = useWorkspace();

    if (isLoading) {
        return <LoadingScreen message="Checking workspace status..." />;
    }

    // An unreachable server must not look like a shop that was never set up.
    if (!status) {
        return (
            <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-bg-primary text-text-primary p-6 text-center">
                <p>Could not reach the SalEdge server. Check your connection and try again.</p>
                <button type="button" className="btn-primary" onClick={() => void refreshStatus()}>Retry</button>
            </div>
        );
    }

    if (!isProvisioned && !isDemoMode) {
        return <CreateCompanyWizard />;
    }

    const providerKey = `${activeMode}-${workspaceRevision}`;

    return (
        <StorageConflictBridge key={providerKey}>
            <ConfigProvider>
                <MasterDataProvider>
                    <AppDataProvider>
                        <DataLoadingGate>
                            {hydrationFailed && <HydrationWarningBanner />}
                            <NotificationProvider>
                                <SessionTimeoutWarning />
                                <MainLayout />
                            </NotificationProvider>
                        </DataLoadingGate>
                    </AppDataProvider>
                </MasterDataProvider>
            </ConfigProvider>
        </StorageConflictBridge>
    );
};

const AuthenticatedApp: React.FC = () => {
    const { user, isAuthenticated, isLoading } = useAuth();
    const [hydrationFailed, setHydrationFailed] = useState(false);

    useEffect(() => {
        const page = getRequestedPage();
        if (page) stashMobileRedirect(page);
    }, []);

    useEffect(() => {
        setStorageHydrationHandler(setHydrationFailed);
        return () => setStorageHydrationHandler(null);
    }, []);

    if (isLoading) {
        return <LoadingScreen message="Checking session..." />;
    }

    if (!isAuthenticated) {
        return <LockScreen />;
    }

    // ToastProvider must wrap EVERY authenticated branch, not just the main
    // layout — the forced-password gate and Create Company wizard consume useToast.
    return (
        <ToastProvider>
            {user?.mustChangePassword ? (
                <ForcePasswordChange />
            ) : (
                <WorkspaceProvider>
                    <WorkspaceGate hydrationFailed={hydrationFailed} />
                </WorkspaceProvider>
            )}
            <ToastContainer />
        </ToastProvider>
    );
};

const StorageConflictBridge: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    useEffect(() => {
        setStorageConflictHandler(msg => addToast(msg, 'warning'));
        setStorageSaveHandlers({
            onError: msg => addToast(msg, 'error'),
            onRecovered: () => addToast('Connection restored — all changes saved.', 'success'),
        });
        return () => {
            setStorageConflictHandler(null);
            setStorageSaveHandlers({ onError: null, onRecovered: null });
        };
    }, [addToast]);
    return <>{children}</>;
};

const App: React.FC = () => {
    return (
        <ErrorBoundary>
            <ThemeProvider>
                <AuthProvider>
                    <TerminologyProvider>
                        <AuthenticatedApp />
                    </TerminologyProvider>
                </AuthProvider>
            </ThemeProvider>
        </ErrorBoundary>
    );
};

export default App;
