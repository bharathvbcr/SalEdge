


import React from 'react';
import { Transaction } from '../types.ts';
import { EmptyState } from './EmptyState.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { SearchInput } from './SearchInput.tsx';
import { IconBox, IconChevronUp, IconChevronDown, IconPrint, IconTrash, IconX } from './icons.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { getEffectiveQuotationStatus, isQuotationTransaction } from '../utils/transactionStatus.ts';

type SortKey = keyof Transaction;

interface TransactionsLogProps {
    transactions: Transaction[];
    onViewDetails: (transaction: Transaction) => void;
    onViewReceipt: (transaction: Transaction) => void;
    onCancel?: (transaction: Transaction) => void;
    onDelete?: (transaction: Transaction) => void;
    onAddTransaction: () => void;
    onNewReturn?: () => void;
    searchQuery: string;
    setSearchQuery: (query: string) => void;
    dateRange: { start: string, end: string };
    setDateRange: (range: { start: string, end: string }) => void;
    categoryFilter: string;
    setCategoryFilter: (category: string) => void;
    saleCategories: string[];
    sortConfig: { key: SortKey; direction: 'asc' | 'desc' };
    setSortConfig: (config: { key: SortKey; direction: 'asc' | 'desc' }) => void;
    currentPage: number;
    totalPages: number;
    onPageChange: (page: number) => void;
    itemsPerPage?: number;
    onItemsPerPageChange?: (size: number) => void;
    onTodayFilter?: () => void;
    logMode?: 'sales' | 'quotations' | 'returns';
    onConvertQuotation?: (transaction: Transaction) => void;
    onReviseQuotation?: (transaction: Transaction) => void;
    onViewLinkedInvoice?: (transactionId: string) => void;
}

export const TransactionsLog: React.FC<TransactionsLogProps> = ({
    transactions,
    onViewDetails,
    onViewReceipt,
    onCancel,
    onDelete,
    onAddTransaction,
    onNewReturn,
    searchQuery,
    setSearchQuery,
    dateRange,
    setDateRange,
    categoryFilter,
    setCategoryFilter,
    saleCategories,
    sortConfig,
    setSortConfig,
    currentPage,
    totalPages,
    onPageChange,
    itemsPerPage,
    onItemsPerPageChange,
    onTodayFilter,
    logMode = 'sales',
    onConvertQuotation,
    onReviseQuotation,
    onViewLinkedInvoice,
}) => {
    const { config } = useConfig();
    const { userRole } = useAuth();
    
    const requestSort = (key: SortKey) => {
        let direction: 'asc' | 'desc' = 'asc';
        if (sortConfig && sortConfig.key === key && sortConfig.direction === 'asc') {
            direction = 'desc';
        }
        setSortConfig({ key, direction });
    };

    const SortableHeader: React.FC<{ sortKey: SortKey; children: React.ReactNode; align?: 'left' | 'center' | 'right' }> = ({ sortKey, children, align = 'left' }) => {
        const isSorted = sortConfig.key === sortKey;
        const alignClass = align === 'right' ? 'ml-auto' : align === 'center' ? 'mx-auto' : '';
        return (
            <th scope="col">
                <button type="button" onClick={() => requestSort(sortKey)} className={`sort-header ${alignClass}`}>
                    {children}
                    {isSorted ? (
                        sortConfig.direction === 'asc' ? <IconChevronUp className="h-3.5 w-3.5" /> : <IconChevronDown className="h-3.5 w-3.5" />
                    ) : <span className="w-3.5 h-3.5 inline-block" aria-hidden="true" />}
                </button>
            </th>
        );
    };

    return (
        <div className="card-section p-4 md:p-6 min-w-0 overflow-x-auto">
            <div className="flex flex-col lg:flex-row justify-between items-stretch lg:items-center gap-3 mb-4">
                 <div className="toolbar">
                    {onTodayFilter && (
                        <button type="button" onClick={onTodayFilter} className="filter-pill">Today</button>
                    )}
                    <input type="date" value={dateRange.start} onChange={e => setDateRange({...dateRange, start: e.target.value})} className="form-input w-auto text-sm" aria-label="Start date" />
                    <span className="text-text-muted text-sm">to</span>
                    <input type="date" value={dateRange.end} onChange={e => setDateRange({...dateRange, end: e.target.value})} className="form-input w-auto text-sm" aria-label="End date" />
                    <select
                        value={categoryFilter}
                        onChange={e => setCategoryFilter(e.target.value)}
                        className="form-input w-auto text-sm"
                        aria-label="Filter by category"
                    >
                        <option value="">All Categories</option>
                        {saleCategories.map(cat => (
                            <option key={cat} value={cat}>{cat}</option>
                        ))}
                    </select>
                </div>
                <SearchInput
                    value={searchQuery}
                    onChange={setSearchQuery}
                    placeholder="Search customer, ID, phone..."
                    className="w-full lg:w-auto lg:min-w-[16rem]"
                />
            </div>
            <div className="table-wrap rounded-lg border border-border-color">
                <table className="data-table">
                    <thead>
                        <tr>
                            <SortableHeader sortKey="id">Invoice No.</SortableHeader>
                            <SortableHeader sortKey="date">Date</SortableHeader>
                            <SortableHeader sortKey="customerName">Customer</SortableHeader>
                            <SortableHeader sortKey="saleCategory">Category</SortableHeader>
                            <SortableHeader sortKey="total" align="right">Amount</SortableHeader>
                            <SortableHeader sortKey="status" align="center">Status</SortableHeader>
                            <th scope="col" className="text-center">{logMode === 'quotations' ? 'Valid Until' : 'Compliance'}</th>
                            <th scope="col" className="text-center">Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {transactions.length > 0 ? transactions.map(t => {
                            const firm = config.firms.find(f => f.id === t.firmId);
                            const isCancelled = t.status === 'Cancelled';
                            const isQuotation = isQuotationTransaction(t);
                            const quoteStatus = logMode === 'quotations' ? getEffectiveQuotationStatus(t) : null;
                            const displayStatus = quoteStatus ?? t.status;
                            const statusBadgeClass = displayStatus === 'Paid' || displayStatus === 'Converted'
                                ? 'badge-green'
                                : displayStatus === 'Due' || displayStatus === 'Expired'
                                    ? 'badge-red'
                                    : displayStatus === 'Cancelled'
                                        ? 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
                                        : 'badge-yellow';
                            return (
                                <tr key={t.id} className={isCancelled ? 'opacity-65 bg-bg-tertiary/40' : undefined}>
                                    <td className={`font-mono font-medium text-text-primary text-xs ${isCancelled ? 'line-through' : ''}`}>
                                        <div>{t.invoiceNumber || t.id}</div>
                                        {logMode === 'quotations' && t.revisedFromTransactionId && (
                                            <div className="text-[10px] text-text-muted">Rev. of {t.revisedFromTransactionId}</div>
                                        )}
                                    </td>
                                    <td className="whitespace-nowrap">{new Date(t.date).toLocaleDateString()}</td>
                                    <td className="font-medium text-text-primary">{t.customerName}</td>
                                    <td>
                                        {t.saleCategory ? (
                                            <span className="badge badge-blue">{t.saleCategory}</span>
                                        ) : (
                                            <span className="text-text-muted text-xs">—</span>
                                        )}
                                    </td>
                                    <td className={`text-right font-semibold text-text-primary whitespace-nowrap ${isCancelled ? 'line-through text-text-muted' : ''}`}>
                                        {firm?.financials.currencySymbol || '₹'}{t.total.toFixed(2)}
                                    </td>
                                    <td className="text-center">
                                        <span
                                            className={`badge ${statusBadgeClass}`}
                                            title={isCancelled && t.cancelReason ? `Reason: ${t.cancelReason}` : undefined}
                                        >
                                            {displayStatus}
                                        </span>
                                    </td>
                                    <td className="text-center text-xs">
                                        {logMode === 'quotations' ? (
                                            <div className="flex flex-col items-center gap-0.5">
                                                {t.validUntil ? (
                                                    <span className={quoteStatus === 'Expired' ? 'text-negative font-semibold' : 'text-text-secondary'}>
                                                        {new Date(`${t.validUntil.slice(0, 10)}T00:00:00`).toLocaleDateString()}
                                                    </span>
                                                ) : (
                                                    <span className="text-text-muted">—</span>
                                                )}
                                                {t.convertedToTransactionId && (
                                                    <button
                                                        type="button"
                                                        onClick={() => onViewLinkedInvoice?.(t.convertedToTransactionId!)}
                                                        className="text-[10px] font-mono text-green-600 hover:underline"
                                                        title={`View linked invoice ${t.convertedToTransactionId}`}
                                                    >
                                                        → {t.convertedToTransactionId}
                                                    </button>
                                                )}
                                            </div>
                                        ) : (() => {
                                            const hasLiveIrn = t.eInvoiceStatus === 'Generated' && Boolean(t.eInvoiceIrn);
                                            const hasMockIrn = t.eInvoiceStatus === 'MockGenerated' && Boolean(t.eInvoiceIrn);
                                            const hasLiveEwb = t.eWayBillStatus === 'Generated' && Boolean(t.eWayBillNo);
                                            const hasMockEwb = t.eWayBillStatus === 'MockGenerated' && Boolean(t.eWayBillNo);

                                            if (!hasLiveIrn && !hasMockIrn && !hasLiveEwb && !hasMockEwb) {
                                                return <span className="text-text-muted">—</span>;
                                            }

                                            return (
                                                <div className="flex items-center justify-center gap-1 flex-wrap">
                                                    {hasLiveIrn && (
                                                        <span className="text-green-600 font-semibold" title={`Live IRN: ${t.eInvoiceIrn}`}>
                                                            IRN ✓
                                                        </span>
                                                    )}
                                                    {hasMockIrn && (
                                                        <span
                                                            className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700"
                                                            title={`Sandbox Mock IRN (not filed with IRP): ${t.eInvoiceIrn}`}
                                                        >
                                                            Mock IRN
                                                        </span>
                                                    )}
                                                    {hasLiveEwb && (
                                                        <span className="text-purple-600 font-semibold" title={`Live E-Way Bill: ${t.eWayBillNo}`}>
                                                            EWB ✓
                                                        </span>
                                                    )}
                                                    {hasMockEwb && (
                                                        <span
                                                            className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700"
                                                            title={`Sandbox Mock E-Way Bill (not filed with portal): ${t.eWayBillNo}`}
                                                        >
                                                            Mock EWB
                                                        </span>
                                                    )}
                                                </div>
                                            );
                                        })()}
                                    </td>
                                    <td className="text-right">
                                        <div className="flex flex-wrap justify-end items-center gap-1">
                                            <button onClick={() => onViewReceipt(t)} title="View Receipt" className="btn-icon !p-1.5" aria-label="View receipt">
                                                <IconPrint className="w-4 h-4" />
                                            </button>
                                            <button onClick={() => onViewDetails(t)} className="btn-link text-xs px-1.5 py-1 whitespace-nowrap">
                                                Details
                                            </button>
                                            {logMode === 'quotations' && quoteStatus === 'Open' && onConvertQuotation && (
                                                <button
                                                    type="button"
                                                    onClick={() => onConvertQuotation(t)}
                                                    className="btn-success btn-sm !px-2 !py-1 text-xs whitespace-nowrap"
                                                >
                                                    Convert
                                                </button>
                                            )}
                                            {logMode === 'quotations' && onReviseQuotation && (
                                                <button
                                                    type="button"
                                                    onClick={() => onReviseQuotation(t)}
                                                    className="btn-secondary btn-sm !px-2 !py-1 text-xs whitespace-nowrap"
                                                >
                                                    Revise
                                                </button>
                                            )}
                                            {!isQuotation && !isCancelled && onCancel && (
                                                <button
                                                    type="button"
                                                    onClick={() => onCancel(t)}
                                                    title="Cancel Invoice"
                                                    className="btn-icon !p-1.5 text-amber-600 hover:text-amber-700"
                                                    aria-label="Cancel invoice"
                                                >
                                                    <IconX className="w-4 h-4" />
                                                </button>
                                            )}
                                            {isQuotation && onDelete && (
                                                <button
                                                    type="button"
                                                    onClick={() => onDelete(t)}
                                                    title="Delete Quotation"
                                                    className="btn-icon !p-1.5 text-red-500 hover:text-red-700"
                                                    aria-label="Delete quotation"
                                                >
                                                    <IconTrash className="w-4 h-4" />
                                                </button>
                                            )}
                                            {!isQuotation && !isCancelled && !onCancel && userRole === 'admin' && onDelete && (
                                                <button onClick={() => onDelete(t)} title="Delete" className="btn-icon !p-1.5 text-red-500 hover:text-red-700" aria-label="Delete transaction">
                                                    <IconTrash className="w-4 h-4" />
                                                </button>
                                            )}
                                        </div>
                                    </td>
                                </tr>
                            );
                        }) : (
                            <tr>
                                <td colSpan={8} className="!p-0">
                                    <EmptyState
                                        icon={<IconBox />}
                                        title={logMode === 'returns' ? 'No returns or credit notes found' : 'No transactions found'}
                                        message={
                                            logMode === 'returns'
                                                ? 'Try adjusting your filters or create a credit note from an existing sale.'
                                                : 'Try adjusting your filters or create a new sale.'
                                        }
                                        action={
                                            logMode === 'returns'
                                                ? { label: 'New Credit Note', onClick: onNewReturn ?? onAddTransaction }
                                                : { label: 'Create New Sale', onClick: onAddTransaction }
                                        }
                                        compact
                                    />
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>
            <PaginationBar
                currentPage={currentPage}
                totalPages={totalPages}
                onPageChange={onPageChange}
                itemsPerPage={itemsPerPage}
                onItemsPerPageChange={onItemsPerPageChange}
            />
        </div>
    );
};