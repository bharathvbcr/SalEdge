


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
import { ModalManagerProvider } from './context/ModalManagerContext.tsx';
import { ScanDispatcherProvider } from './context/ScanDispatcherContext.tsx';
import { LockScreen } from './components/LockScreen.tsx';
import { ForcePasswordChange } from './components/ForcePasswordChange.tsx';
import { ErrorBoundary, RECOVER_DASHBOARD_EVENT, RECOVER_DASHBOARD_FLAG } from './components/ErrorBoundary.tsx';
import { CreateCompanyWizard } from './components/CreateCompanyWizard.tsx';
import {
    setStorageConflictHandler,
    setStorageConflictDialogHandler,
    setStorageSaveHandlers,
    setStorageHydrationHandler,
    type StorageConflictDialogPayload,
} from './hooks/useApiStorage.tsx';
import { Modal, ModalHeader, ModalFooter } from './components/Modal.tsx';
import { HydrationWarningBanner } from './components/HydrationWarningBanner.tsx';
import { OfflineOutboxProvider } from './context/OfflineOutboxContext.tsx';
import { OfflineOutboxBanner } from './components/OfflineOutboxBanner.tsx';
import { OutboxConflictModal } from './components/OutboxConflictModal.tsx';
import { AppHeader } from './components/AppHeader.tsx';
import { LoadingScreen, PageLoadingFallback } from './components/LoadingSpinner.tsx';
import { IconAlertTriangle } from './components/icons.tsx';
import { getDefaultPage, isPageAllowed } from './utils/roleAccess.ts';
import { isTypingTarget } from './utils/shortcuts.ts';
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
const SupportDiagnosticsPage = React.lazy(() => import('./components/SupportDiagnosticsPage.tsx').then(module => ({ default: module.SupportDiagnosticsPage })));
const MobileCompanionPage = React.lazy(() => import('./components/MobileCompanionPage.tsx').then(module => ({ default: module.MobileCompanionPage })));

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
                // Leaving the page would unmount an open form without its unsaved-changes prompt.
                if (!isTypingTarget(e.target) && !document.querySelector('[aria-modal="true"]')) {
                    e.preventDefault();
                    setQuickNavOpen(false);
                    setActivePageState('Support');
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, []);

    useEffect(() => {
        const onRecoverDashboard = () => {
            setActivePageState(isPageAllowed(userRole, 'Dashboard') ? 'Dashboard' : getDefaultPage(userRole));
        };
        window.addEventListener(RECOVER_DASHBOARD_EVENT, onRecoverDashboard);
        return () => window.removeEventListener(RECOVER_DASHBOARD_EVENT, onRecoverDashboard);
    }, [userRole]);

    const closeQuickNav = useCallback(() => setQuickNavOpen(false), []);

    useEffect(() => {
        if (userRole && !pageInitialized) {
            let recoverDashboard = false;
            try {
                if (sessionStorage.getItem(RECOVER_DASHBOARD_FLAG) === '1') {
                    sessionStorage.removeItem(RECOVER_DASHBOARD_FLAG);
                    recoverDashboard = true;
                }
            } catch {
                // Ignore storage errors
            }
            if (recoverDashboard) {
                setActivePageState(isPageAllowed(userRole, 'Dashboard') ? 'Dashboard' : getDefaultPage(userRole));
                setPageInitialized(true);
                return;
            }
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
        if (!isPageAllowed(userRole, page)) return;
        setActivePageState(page);
    };

    const renderPage = () => {
        switch (activePage) {
            case 'Dashboard': return <DashboardPage onNavigate={setActivePage} />;
            case 'Sales': return <SalesPage />;
            case 'Purchases': return <PurchasePage />;
            case 'Banking': return <BankingPage />;
            case 'Customers': return <CustomersPage onNavigate={setActivePage} />;
            case 'Products': return <InventoryPage onNavigate={setActivePage} />;
            case 'Expenses': return <ExpensesPage />;
            case 'Charging Services': return <ChargingServicePage />;
            case 'Warranty': return <WarrantyPage onNavigate={setActivePage} />;
            case 'Reports': return <ReportsPage />;
            case 'Settings': return <SettingsPage />;
            case 'Support': return <SupportDiagnosticsPage onNavigate={setActivePage} />;
            case 'Mobile': return <MobileCompanionPage onNavigate={setActivePage} />;
            default: return <DashboardPage onNavigate={setActivePage} />;
        }
    };

    const LoadingFallback = () => <PageLoadingFallback />;

    return (
        <div className="flex h-screen bg-bg-primary text-text-primary font-sans">
            <a href="#main-content" className="skip-link">
                Skip to main content
            </a>
            <Sidebar
                isSidebarOpen={isSidebarOpen}
                setSidebarOpen={setSidebarOpen}
                activePage={activePage}
                setActivePage={setActivePage}
            />
            <div className="flex-1 flex flex-col overflow-hidden min-w-0">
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
                <OfflineOutboxBanner onNavigate={setActivePage} />
                <main
                    id="main-content"
                    tabIndex={-1}
                    className="flex-1 overflow-y-auto pb-[calc(4rem+env(safe-area-inset-bottom))] md:pb-0 focus:outline-none"
                >
                    <Suspense fallback={<LoadingFallback />}>
                        {renderPage()}
                    </Suspense>
                </main>
                <BottomNav activePage={activePage} setActivePage={setActivePage} />
            </div>
            <OutboxConflictModal />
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
                            <OfflineOutboxProvider>
                                <NotificationProvider>
                                    <SessionTimeoutWarning />
                                    <MainLayout />
                                </NotificationProvider>
                            </OfflineOutboxProvider>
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
    const [conflictDialog, setConflictDialog] = useState<StorageConflictDialogPayload | null>(null);
    const [isRetrying, setIsRetrying] = useState(false);

    useEffect(() => {
        setStorageConflictHandler(msg => addToast(msg, 'warning'));
        setStorageConflictDialogHandler(payload => setConflictDialog(payload));
        setStorageSaveHandlers({
            onError: msg => addToast(msg, 'error'),
            onRecovered: () => addToast('Connection restored — all changes saved.', 'success'),
        });
        return () => {
            setStorageConflictHandler(null);
            setStorageConflictDialogHandler(null);
            setStorageSaveHandlers({ onError: null, onRecovered: null });
        };
    }, [addToast]);

    const handleRetry = async () => {
        if (!conflictDialog?.onRetry || isRetrying) return;
        const retryFn = conflictDialog.onRetry;
        setIsRetrying(true);
        setConflictDialog(null);
        try {
            await retryFn();
        } finally {
            setIsRetrying(false);
        }
    };

    return (
        <>
            {children}
            {conflictDialog && (
                <Modal
                    onClose={() => setConflictDialog(null)}
                    size="md"
                    ariaLabel={conflictDialog.title}
                >
                    <ModalHeader
                        title={conflictDialog.title}
                        subtitle={
                            conflictDialog.isConflict
                                ? 'Latest server state has been loaded to prevent overwriting another device.'
                                : 'Your changes were not saved to the server.'
                        }
                        onClose={() => setConflictDialog(null)}
                    />
                    <div className="p-6 space-y-4">
                        <p className="text-sm text-text-primary">{conflictDialog.message}</p>
                        {conflictDialog.conflicts && conflictDialog.conflicts.length > 0 && (
                            <ul className="space-y-2 rounded-lg bg-bg-secondary p-3 border border-border-color">
                                {conflictDialog.conflicts.map((c, idx) => (
                                    <li key={`${c.entityId}-${idx}`} className="text-xs text-text-secondary">
                                        <span className="font-mono font-semibold text-text-primary">{c.entityId}</span>
                                        {': '}
                                        {c.reason}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                    <ModalFooter>
                        {conflictDialog.onRetry && (
                            <button
                                type="button"
                                onClick={() => void handleRetry()}
                                disabled={isRetrying}
                                className="btn-primary"
                            >
                                {isRetrying ? 'Retrying…' : 'Retry'}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => setConflictDialog(null)}
                            className="btn-secondary"
                        >
                            Dismiss
                        </button>
                    </ModalFooter>
                </Modal>
            )}
        </>
    );
};

const App: React.FC = () => {
    return (
        <ErrorBoundary>
            <ThemeProvider>
                <ModalManagerProvider>
                    <ScanDispatcherProvider>
                        <AuthProvider>
                            <TerminologyProvider>
                                <AuthenticatedApp />
                            </TerminologyProvider>
                        </AuthProvider>
                    </ScanDispatcherProvider>
                </ModalManagerProvider>
            </ThemeProvider>
        </ErrorBoundary>
    );
};

export default App;
