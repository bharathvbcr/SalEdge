


import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { Transaction, HeldBill } from '../types.ts';
import { TransactionsLog } from './TransactionsLog.tsx';
import { SalesForm } from './SalesForm.tsx';
import { TransactionDetailModal } from './TransactionDetailModal.tsx';
import { HeldBillsDrawer } from './sales/HeldBillsDrawer.tsx';
import { ReturnInvoicePickerModal } from './sales/ReturnInvoicePickerModal.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { IconPlus, IconScan, IconClock } from './icons.tsx';
import { consumeOpenSaleRequest } from '../utils/mobileSaleQueue.ts';
import { useSaleQueue } from '../hooks/useSaleQueue.ts';
import { consumeViewReceiptRequest, ProRataSalePrefill } from '../utils/pageActions.ts';
import { clearSaleDraft } from '../utils/saleDraft.ts';
import { getEffectiveQuotationStatus, isNonSaleTransaction, isQuotationTransaction, EffectiveQuotationStatus } from '../utils/transactionStatus.ts';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { TabBar } from './TabBar.tsx';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts.ts';
import { useToast } from '../context/ToastContext.tsx';

type ActiveTab = 'sales' | 'quotations' | 'returns';
type QuotationFilter = 'all' | EffectiveQuotationStatus;
const DEFAULT_ITEMS_PER_PAGE = 25;

export const SalesPage: React.FC = () => {
    const {
        inventory, transactions, addTransaction, convertQuotationToSale, updateTransaction,
        cancelTransaction, deleteTransaction, getTransactionDeleteWarnings, completeProRataClaimSale,
        heldBills, removeHeldBill, clearExpiredHeldBills, clearAllHeldBills,
    } = useAppData();
    const { productTypes } = useMasterData();
    const { user, userRole } = useAuth();
    const { config, defaultFirm } = useConfig();
    const { addToast } = useToast();
    const saleCategories = config.preferences.saleCategories ?? [];
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';
    const [isFormOpen, setFormOpen] = useState(false);
    const [selectedTransaction, setSelectedTransaction] = useState<Transaction | null>(null);
    const [transactionToEdit, setTransactionToEdit] = useState<Transaction | null>(null);
    const [transactionToReturn, setTransactionToReturn] = useState<Transaction | null>(null);
    const [quotationToConvert, setQuotationToConvert] = useState<Transaction | null>(null);
    const [quotationToRevise, setQuotationToRevise] = useState<Transaction | null>(null);
    const [heldBillToResume, setHeldBillToResume] = useState<HeldBill | null>(null);
    const [isHeldBillsOpen, setIsHeldBillsOpen] = useState(false);
    const [isReturnPickerOpen, setIsReturnPickerOpen] = useState(false);
    const [quotationStatusFilter, setQuotationStatusFilter] = useState<QuotationFilter>('all');
    const [isViewMode, setIsViewMode] = useState(false);
    const [activeTab, setActiveTab] = useState<ActiveTab>('sales');
    const [isQuickPrint, setIsQuickPrint] = useState(false);
    const [transactionToDelete, setTransactionToDelete] = useState<Transaction | null>(null);
    const [stockDeleteWarnings, setStockDeleteWarnings] = useState<string[] | null>(null);
    const [transactionToCancel, setTransactionToCancel] = useState<Transaction | null>(null);
    const [cancelReason, setCancelReason] = useState('');
    const [cancelStockWarnings, setCancelStockWarnings] = useState<string[] | null>(null);
    const { pendingCount: queueCount } = useSaleQueue();

    const [searchQuery, setSearchQuery] = useState('');
    const [categoryFilter, setCategoryFilter] = useState('');
    const [sortConfig, setSortConfig] = useState<{ key: keyof Transaction; direction: 'asc' | 'desc' }>({ key: 'date', direction: 'desc' });
    const [dateRange, setDateRange] = useState({ start: '', end: '' });
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(DEFAULT_ITEMS_PER_PAGE);
    const [newSaleKey, setNewSaleKey] = useState(0);

    const openNewSaleForm = useCallback(() => {
        setSelectedTransaction(null);
        setTransactionToEdit(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setIsViewMode(false);
        clearSaleDraft();
        setNewSaleKey(k => k + 1);
        setFormOpen(true);
    }, []);

    const tryOpenNewSale = useCallback(() => {
        openNewSaleForm();
    }, [openNewSaleForm]);

    useKeyboardShortcuts(useMemo(() => [
        { key: 'n', handler: tryOpenNewSale, enabled: activeTab === 'sales' && !isFormOpen },
    ], [activeTab, isFormOpen, tryOpenNewSale]));

    const salesFormKey = transactionToEdit
        ? `${isViewMode ? 'view' : 'edit'}-${transactionToEdit.id}`
        : quotationToConvert
            ? `convert-${quotationToConvert.id}`
            : quotationToRevise
                ? `revise-${quotationToRevise.id}`
                : transactionToReturn
                    ? `return-${transactionToReturn.id}`
                    : heldBillToResume
                        ? `hold-${heldBillToResume.id}-${heldBillToResume.savedAt}`
                        : `new-${newSaleKey}`;

    const quotationCounts = useMemo(() => {
        const counts = { all: 0, Open: 0, Converted: 0, Expired: 0 };
        transactions.forEach(t => {
            if (!isQuotationTransaction(t)) return;
            counts.all += 1;
            const status = getEffectiveQuotationStatus(t);
            if (status) counts[status] += 1;
        });
        return counts;
    }, [transactions]);

    const filteredAndSortedTransactions = useMemo(() => {
        const sourceTransactions = activeTab === 'sales'
            ? transactions.filter(t => !isQuotationTransaction(t) && t.type !== 'Return')
            : activeTab === 'returns'
                ? transactions.filter(t => t.type === 'Return')
                : transactions.filter(t => {
                    if (!isQuotationTransaction(t)) return false;
                    if (quotationStatusFilter === 'all') return true;
                    return getEffectiveQuotationStatus(t) === quotationStatusFilter;
                });

        let filtered = [...sourceTransactions].filter(t => {
            const transactionDate = new Date(t.date);
            if (dateRange.start && transactionDate < new Date(dateRange.start)) return false;
            if (dateRange.end) {
                const endDate = new Date(dateRange.end);
                endDate.setHours(23, 59, 59, 999);
                if (transactionDate > endDate) return false;
            }
            if (categoryFilter && t.saleCategory !== categoryFilter) return false;
            if (searchQuery) {
                const lowercasedQuery = searchQuery.toLowerCase();
                return t.customerName.toLowerCase().includes(lowercasedQuery) ||
                       t.id.toLowerCase().includes(lowercasedQuery) ||
                       (t.invoiceNumber && t.invoiceNumber.toLowerCase().includes(lowercasedQuery)) ||
                       (t.customerPhone && t.customerPhone.includes(lowercasedQuery)) ||
                       (t.saleCategory && t.saleCategory.toLowerCase().includes(lowercasedQuery)) ||
                       (t.vehicleNumber && t.vehicleNumber.toLowerCase().includes(lowercasedQuery)) ||
                       (t.vehicleModel && t.vehicleModel.toLowerCase().includes(lowercasedQuery));
            }
            return true;
        });

        filtered.sort((a, b) => {
            const aVal = a[sortConfig.key] ?? '';
            const bVal = b[sortConfig.key] ?? '';
            if (aVal < bVal) return sortConfig.direction === 'asc' ? -1 : 1;
            if (aVal > bVal) return sortConfig.direction === 'asc' ? 1 : -1;
            return 0;
        });

        return filtered;
    }, [transactions, searchQuery, categoryFilter, dateRange, sortConfig, activeTab, quotationStatusFilter]);

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, categoryFilter, dateRange, sortConfig, activeTab, quotationStatusFilter, itemsPerPage]);

    const openReceiptForTransaction = useCallback((transaction: Transaction) => {
        setTransactionToEdit(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setFormOpen(false);
        setIsQuickPrint(true);
        setSelectedTransaction(transaction);
    }, []);

    const applySalesPageIntent = useCallback(() => {
        if (consumeOpenSaleRequest()) {
            setActiveTab('sales');
            openNewSaleForm();
        }
        const receiptRequest = consumeViewReceiptRequest();
        if (receiptRequest) {
            const needle = receiptRequest.transactionId.trim().toLowerCase();
            const tx = transactions.find(
                t => t.id.toLowerCase() === needle || (t.invoiceNumber?.trim().toLowerCase() === needle),
            );
            if (tx) {
                setActiveTab(isQuotationTransaction(tx) ? 'quotations' : tx.type === 'Return' ? 'returns' : 'sales');
                openReceiptForTransaction(tx);
                setIsQuickPrint(false);
            } else {
                addToast(`Receipt "${receiptRequest.transactionId}" not found.`, 'error');
            }
        }
    }, [openNewSaleForm, transactions, openReceiptForTransaction, addToast]);

    usePageIntent(applySalesPageIntent);

    const totalPages = Math.ceil(filteredAndSortedTransactions.length / itemsPerPage) || 1;

    const paginatedTransactions = useMemo(() => {
        const startIndex = (currentPage - 1) * itemsPerPage;
        return filteredAndSortedTransactions.slice(startIndex, startIndex + itemsPerPage);
    }, [filteredAndSortedTransactions, currentPage, itemsPerPage]);

    const handleAddSale = async (saleData: Omit<Transaction, 'id'>, proRataContext?: ProRataSalePrefill | null): Promise<boolean> => {
        const created = await addTransaction(saleData);
        if (!created) return false;
        if (proRataContext?.claimId && saleData.status !== 'Quotation' && saleData.type !== 'Return') {
            const stockLines = created.items.filter(i => !i.isCustom && !i.isBuyback);
            const replacementLine = stockLines.find(i => i.id === proRataContext.replacementInventoryId)
                ?? stockLines.find(i => i.serialNumbers?.trim())
                ?? stockLines[0];
            const firstSerial = replacementLine?.serialNumbers?.split(',').map(s => s.trim()).filter(Boolean)[0];
            const link = {
                claimId: proRataContext.claimId,
                transactionId: created.id,
                replacementInventoryId: replacementLine?.id ?? proRataContext.replacementInventoryId,
                replacementSerialNumber: firstSerial ?? proRataContext.replacementSerialNumber,
            };
            const linkClaim = async () => {
                if (await completeProRataClaimSale(link)) return;
                addToast(
                    `The bill is saved, but warranty claim ${link.claimId} was not updated.`,
                    'error',
                    { action: { label: 'Try again', onClick: () => void linkClaim() } },
                );
            };
            await linkClaim();
        }
        setFormOpen(false);
        setTransactionToReturn(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        if (isQuotationTransaction(created)) {
            setActiveTab('quotations');
        } else if (created.type === 'Return') {
            setActiveTab('returns');
        } else {
            setActiveTab('sales');
            openReceiptForTransaction(created);
        }
        return true;
    };

    const handleConvertQuotationSubmit = async (quotation: Transaction, saleData: Omit<Transaction, 'id'>): Promise<boolean> => {
        const createdInvoice = await convertQuotationToSale(quotation, saleData);
        if (!createdInvoice) return false;
        setQuotationToConvert(null);
        setFormOpen(false);
        setIsViewMode(false);
        setActiveTab('sales');
        openReceiptForTransaction(createdInvoice);
        return true;
    };

    const handleUpdateSale = async (originalTransaction: Transaction, updatedSaleData: Omit<Transaction, 'id'>): Promise<boolean> => {
        const updated = await updateTransaction(originalTransaction, updatedSaleData);
        if (!updated) return false;
        const wasQuotationConversion = isQuotationTransaction(originalTransaction) && !isQuotationTransaction(updated);
        setTransactionToEdit(null);
        setFormOpen(false);
        setIsViewMode(false);
        if (isQuotationTransaction(updated)) {
            setActiveTab('quotations');
        } else if (updated.type === 'Return') {
            setActiveTab('returns');
        } else {
            setActiveTab('sales');
            if (wasQuotationConversion) {
                openReceiptForTransaction(updated);
            }
        }
        return true;
    };

    const handleEditClick = (transaction: Transaction) => {
        setSelectedTransaction(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setTransactionToEdit(transaction);
        setIsViewMode(false);
        setFormOpen(true);
    };

    const handleConvertQuotationClick = (quotation: Transaction) => {
        setSelectedTransaction(null);
        setTransactionToEdit(null);
        setTransactionToReturn(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setQuotationToConvert(quotation);
        setIsViewMode(false);
        setFormOpen(true);
    };

    const handleReviseQuotationClick = (quotation: Transaction) => {
        setSelectedTransaction(null);
        setTransactionToEdit(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setHeldBillToResume(null);
        setQuotationToRevise(quotation);
        setIsViewMode(false);
        setFormOpen(true);
    };

    const handleResumeHeldBill = (bill: HeldBill) => {
        setIsHeldBillsOpen(false);
        setSelectedTransaction(null);
        setTransactionToEdit(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(bill);
        setIsViewMode(false);
        setFormOpen(true);
    };

    const handleViewLinkedInvoice = (invoiceId: string) => {
        const linked = transactions.find(t => t.id === invoiceId);
        if (linked) {
            setIsQuickPrint(false);
            setSelectedTransaction(linked);
        }
    };

    const handleReturnClick = (transaction: Transaction) => {
        setSelectedTransaction(null);
        setTransactionToEdit(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setTransactionToReturn(transaction);
        setIsViewMode(false);
        setFormOpen(true);
    };

    const handleViewDetails = (transaction: Transaction) => {
        setSelectedTransaction(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setTransactionToEdit(transaction);
        setIsViewMode(true);
        setFormOpen(true);
    };

    const handleViewReceipt = (transaction: Transaction) => {
        openReceiptForTransaction(transaction);
    };

    const handleViewReceiptManual = (transaction: Transaction) => {
        setTransactionToEdit(null);
        setFormOpen(false);
        setIsQuickPrint(false);
        setSelectedTransaction(transaction);
    };

    const handleDeleteTransaction = (transaction: Transaction) => {
        const warnings = getTransactionDeleteWarnings(transaction.id);
        if (!warnings) return;
        if (!warnings.ok) setStockDeleteWarnings(warnings.warnings);
        setTransactionToDelete(transaction);
    };

    const confirmDeleteTransaction = async () => {
        if (!transactionToDelete) return;
        const deleted = await deleteTransaction(transactionToDelete.id, userRole!, true);
        if (deleted) {
            setSelectedTransaction(null);
        }
        setTransactionToDelete(null);
        setStockDeleteWarnings(null);
    };

    const handleCancelTransaction = (transaction: Transaction) => {
        const warnings = getTransactionDeleteWarnings(transaction.id);
        setCancelStockWarnings(warnings && !warnings.ok ? warnings.warnings : null);
        setCancelReason('');
        setTransactionToCancel(transaction);
    };

    const confirmCancelTransaction = async () => {
        if (!transactionToCancel || !cancelReason.trim()) return;
        const ok = await cancelTransaction(transactionToCancel.id, cancelReason.trim());
        if (ok) {
            setTransactionToCancel(null);
            setCancelReason('');
            setCancelStockWarnings(null);
        }
    };

    const closeForm = () => {
        setFormOpen(false);
        setTransactionToEdit(null);
        setTransactionToReturn(null);
        setQuotationToConvert(null);
        setQuotationToRevise(null);
        setHeldBillToResume(null);
        setIsViewMode(false);
    };

    const setTodayFilter = () => {
        const today = new Date().toISOString().split('T')[0];
        setDateRange({ start: today, end: today });
    };

    const salesTabs: { id: ActiveTab; label: string }[] = [
        { id: 'sales', label: 'Sales Log' },
        { id: 'returns', label: 'Returns' },
        { id: 'quotations', label: `Quotations${quotationCounts.Open > 0 ? ` (${quotationCounts.Open})` : ''}` },
    ];

    return (
        <div className="page-shell relative">
            <PageHeader title="Sales & Billing" subtitle="Create invoices, track payments, and manage returns">
                <div className="flex items-center gap-2">
                    {queueCount > 0 && activeTab === 'sales' && (
                        <span className="text-xs font-bold bg-brand-red text-white px-2 py-0.5 rounded-full">
                            {queueCount} scanned
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={() => setIsHeldBillsOpen(true)}
                        className="btn-secondary flex items-center gap-1.5 flex-shrink-0"
                    >
                        <IconClock className="h-4 w-4" />
                        Held Bills
                        {heldBills.length > 0 && (
                            <span className="ml-0.5 text-xs font-bold bg-brand-red text-white px-1.5 py-0.5 rounded-full">
                                {heldBills.length}
                            </span>
                        )}
                    </button>
                    {activeTab === 'returns' ? (
                        <button type="button" onClick={() => setIsReturnPickerOpen(true)} className="btn-primary flex-shrink-0">
                            <IconPlus className="h-4 w-4" /> New Credit Note
                        </button>
                    ) : (
                        <button type="button" onClick={tryOpenNewSale} className="btn-primary flex-shrink-0">
                            <IconPlus className="h-4 w-4" /> New Sale
                        </button>
                    )}
                </div>
            </PageHeader>

            {queueCount > 0 && !isFormOpen && activeTab === 'sales' && (
                <div className="mb-4 p-4 bg-status-blue-bg border border-status-blue-text/25 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                        <IconScan className="h-6 w-6 text-brand-red flex-shrink-0" />
                        <p className="text-sm font-medium text-status-blue-text">
                            {queueCount} item{queueCount !== 1 ? 's' : ''} scanned on mobile — continue billing on desktop
                        </p>
                    </div>
                    <button type="button" onClick={() => openNewSaleForm()} className="btn-primary btn-sm whitespace-nowrap">
                        Continue Sale
                    </button>
                </div>
            )}

            <TabBar
                tabs={salesTabs}
                activeTab={activeTab}
                onChange={setActiveTab}
                ariaLabel="Sales views"
            />

            {activeTab === 'quotations' && (
                <div className="flex flex-wrap items-center gap-2 mb-4" role="group" aria-label="Filter quotations by status">
                    {([
                        { id: 'all', label: 'All', count: quotationCounts.all },
                        { id: 'Open', label: 'Open', count: quotationCounts.Open },
                        { id: 'Converted', label: 'Converted', count: quotationCounts.Converted },
                        { id: 'Expired', label: 'Expired', count: quotationCounts.Expired },
                    ] as { id: QuotationFilter; label: string; count: number }[]).map(pill => (
                        <button
                            key={pill.id}
                            type="button"
                            onClick={() => setQuotationStatusFilter(pill.id)}
                            className={`filter-pill ${quotationStatusFilter === pill.id ? 'active bg-brand-red text-white border-brand-red' : ''}`}
                        >
                            {pill.label} ({pill.count})
                        </button>
                    ))}
                </div>
            )}

            <TransactionsLog
                transactions={paginatedTransactions}
                onViewDetails={handleViewDetails}
                onViewReceipt={handleViewReceipt}
                onCancel={handleCancelTransaction}
                onDelete={handleDeleteTransaction}
                onAddTransaction={tryOpenNewSale}
                onNewReturn={() => setIsReturnPickerOpen(true)}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                dateRange={dateRange}
                setDateRange={setDateRange}
                onTodayFilter={setTodayFilter}
                categoryFilter={categoryFilter}
                setCategoryFilter={setCategoryFilter}
                saleCategories={saleCategories}
                sortConfig={sortConfig}
                setSortConfig={setSortConfig}
                currentPage={currentPage}
                totalPages={totalPages}
                onPageChange={setCurrentPage}
                itemsPerPage={itemsPerPage}
                onItemsPerPageChange={setItemsPerPage}
                logMode={activeTab}
                onConvertQuotation={handleConvertQuotationClick}
                onReviseQuotation={handleReviseQuotationClick}
                onViewLinkedInvoice={handleViewLinkedInvoice}
            />

            {activeTab === 'sales' && !isFormOpen && (
                <button
                    type="button"
                    onClick={tryOpenNewSale}
                    className="fixed bottom-20 md:bottom-8 right-4 md:right-8 z-10 flex items-center gap-2 btn-primary shadow-lg shadow-brand-red/30 rounded-full px-5 py-3"
                    aria-label="New sale"
                >
                    <IconPlus className="h-5 w-5" /> Sale
                </button>
            )}

            {isFormOpen && (
                <SalesForm
                    key={salesFormKey}
                    inventory={inventory}
                    productTypes={productTypes}
                    transactions={transactions}
                    transactionToEdit={transactionToEdit}
                    transactionToReturn={transactionToReturn}
                    quotationToConvert={quotationToConvert}
                    quotationToRevise={quotationToRevise}
                    heldBillToResume={heldBillToResume}
                    initialViewMode={isViewMode}
                    onAddSale={handleAddSale}
                    onUpdateSale={handleUpdateSale}
                    onConvertQuotation={handleConvertQuotationSubmit}
                    onClose={closeForm}
                    onViewReceipt={handleViewReceiptManual}
                />
            )}

            {isReturnPickerOpen && (
                <ReturnInvoicePickerModal
                    transactions={transactions}
                    currencySymbol={currencySymbol}
                    onSelectSale={(sale) => {
                        setIsReturnPickerOpen(false);
                        handleReturnClick(sale);
                    }}
                    onClose={() => setIsReturnPickerOpen(false)}
                />
            )}

            {isHeldBillsOpen && (
                <HeldBillsDrawer
                    heldBills={heldBills}
                    currencySymbol={currencySymbol}
                    onResume={handleResumeHeldBill}
                    onDelete={removeHeldBill}
                    onClearExpired={clearExpiredHeldBills}
                    onClearAll={clearAllHeldBills}
                    onClose={() => setIsHeldBillsOpen(false)}
                />
            )}

            {selectedTransaction && (
                <TransactionDetailModal
                    transaction={selectedTransaction}
                    onClose={() => {
                        setSelectedTransaction(null);
                        setIsQuickPrint(false);
                    }}
                    onReturn={selectedTransaction.type === 'Sale' && !isNonSaleTransaction(selectedTransaction) ? handleReturnClick : undefined}
                    onEdit={selectedTransaction.type === 'Sale' && !isNonSaleTransaction(selectedTransaction) ? undefined : handleEditClick}
                    onCancel={handleCancelTransaction}
                    onConvert={handleConvertQuotationClick}
                    onRevise={handleReviseQuotationClick}
                    onViewLinkedTransaction={handleViewLinkedInvoice}
                    onDelete={handleDeleteTransaction}
                    autoPrint={isQuickPrint}
                />
            )}

            {transactionToDelete && stockDeleteWarnings && (
                <ConfirmationModal
                    title="Stock Warning"
                    message={`Deleting this transaction will cause negative stock:\n\n${stockDeleteWarnings.join('\n')}\n\nProceed anyway?`}
                    variant="default"
                    confirmText="Delete Anyway"
                    onConfirm={confirmDeleteTransaction}
                    onCancel={() => { setTransactionToDelete(null); setStockDeleteWarnings(null); }}
                />
            )}

            {transactionToDelete && !stockDeleteWarnings && (
                <ConfirmationModal
                    title={isQuotationTransaction(transactionToDelete) ? 'Delete Quotation' : 'Delete Transaction'}
                    message={`Delete ${isQuotationTransaction(transactionToDelete) ? 'quotation' : 'transaction'} ${transactionToDelete.invoiceNumber || transactionToDelete.id}?${isQuotationTransaction(transactionToDelete) ? ' You can undo this within 10 seconds.' : ''}`}
                    confirmText="Delete"
                    onConfirm={confirmDeleteTransaction}
                    onCancel={() => setTransactionToDelete(null)}
                />
            )}

            {transactionToCancel && (
                <Modal
                    onClose={() => { setTransactionToCancel(null); setCancelReason(''); setCancelStockWarnings(null); }}
                    size="sm"
                    ariaLabel="Cancel Invoice"
                >
                    <ModalHeader
                        title={`Cancel ${transactionToCancel.type === 'Return' ? 'Return' : 'Invoice'} ${transactionToCancel.invoiceNumber || transactionToCancel.id}`}
                        onClose={() => { setTransactionToCancel(null); setCancelReason(''); setCancelStockWarnings(null); }}
                    />
                    <div className="p-5 space-y-4">
                        <p className="text-sm text-text-secondary">
                            This will mark <span className="font-mono font-semibold text-text-primary">{transactionToCancel.invoiceNumber || transactionToCancel.id}</span> as <span className="font-semibold text-red-600">Cancelled</span>, preserve the GST invoice sequence, reverse inventory stock, void warranty logs, and exclude it from all reports and balances.
                        </p>
                        {cancelStockWarnings && cancelStockWarnings.length > 0 && (
                            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-300 dark:border-amber-700 text-xs text-amber-800 dark:text-amber-200">
                                <p className="font-bold mb-1">Stock Warning:</p>
                                <ul className="list-disc pl-4 space-y-0.5">
                                    {cancelStockWarnings.map((w, idx) => <li key={idx}>{w}</li>)}
                                </ul>
                            </div>
                        )}
                        <div>
                            <label htmlFor="cancel-reason-input" className="block text-sm font-semibold text-text-primary mb-1">
                                Cancellation Reason <span className="text-red-500">*</span>
                            </label>
                            <textarea
                                id="cancel-reason-input"
                                value={cancelReason}
                                onChange={e => setCancelReason(e.target.value)}
                                rows={3}
                                placeholder="e.g., Incorrect customer GSTIN, duplicate billing, customer cancelled order"
                                className="form-input w-full text-sm"
                                autoFocus
                            />
                        </div>
                    </div>
                    <ModalFooter>
                        <button
                            type="button"
                            onClick={() => { setTransactionToCancel(null); setCancelReason(''); setCancelStockWarnings(null); }}
                            className="btn-secondary"
                        >
                            Keep Invoice
                        </button>
                        <button
                            type="button"
                            onClick={confirmCancelTransaction}
                            disabled={!cancelReason.trim()}
                            className="btn-danger disabled:opacity-50"
                        >
                            Confirm Cancellation
                        </button>
                    </ModalFooter>
                </Modal>
            )}
        </div>
    );
};
