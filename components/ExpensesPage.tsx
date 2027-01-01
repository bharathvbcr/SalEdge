import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useTheme } from '../context/ThemeContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { Expense } from '../types.ts';
import {
    IconAdjustments,
    IconDownload,
    IconPlus,
    IconReceipt,
    IconTrash,
} from './icons.tsx';
import { ExpenseForm } from './ExpenseForm.tsx';
import { ExpenseCategoryManagerModal } from './ExpenseCategoryManagerModal.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip, Legend } from 'recharts';
import { consumeOpenExpenseFormRequest } from '../utils/pageActions.ts';
import type { ExpenseFormPrefill } from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import {
    buildExpenseItemsCsv,
    buildExpenseVouchersCsv,
    computeExpenseVoucherTotals,
    getExpenseCategoriesList,
    getExpenseLines,
    isGstExpense,
} from '../utils/expenses.ts';
import { fetchExpenseReceiptBlob } from '../utils/api.ts';
import { roundPaise } from '../indianGST.ts';

type GstFilterMode = 'all' | 'gst' | 'non-gst' | 'itc';

function downloadTextCsv(csv: string, filename: string): void {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
}

export const ExpensesPage: React.FC = () => {
    const { expenses, addExpense, updateExpense, deleteExpense } = useAppData();
    const { expenseCategories } = useMasterData();
    const { config, defaultFirm } = useConfig();
    const { theme } = useTheme();
    const { addToast } = useToast();

    const [isFormOpen, setFormOpen] = useState(false);
    const [isCategoryManagerOpen, setCategoryManagerOpen] = useState(false);
    const [expenseToEdit, setExpenseToEdit] = useState<Expense | null>(null);
    const [expenseToDelete, setExpenseToDelete] = useState<Expense | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [firmFilter, setFirmFilter] = useState('all');
    const [categoryFilter, setCategoryFilter] = useState('all');
    const [gstFilter, setGstFilter] = useState<GstFilterMode>('all');
    const [formPrefill, setFormPrefill] = useState<ExpenseFormPrefill | null>(null);
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(25);

    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const firmById = useMemo(
        () => new Map(config.firms.map(f => [f.id, f])),
        [config.firms]
    );

    const applyExpenseFormIntent = useCallback(() => {
        const request = consumeOpenExpenseFormRequest();
        if (request) {
            setFormPrefill(request);
            setExpenseToEdit(null);
            setFormOpen(true);
        }
    }, []);

    usePageIntent(applyExpenseFormIntent);

    const filterCategoryOptions = useMemo(() => {
        const names = new Set<string>(expenseCategories.map(c => c.name));
        for (const e of expenses) {
            for (const cat of getExpenseCategoriesList(e)) {
                names.add(cat);
            }
        }
        return [...names].sort((a, b) => a.localeCompare(b));
    }, [expenseCategories, expenses]);

    const filteredExpenses = useMemo(() => {
        const lowerQuery = searchQuery.trim().toLowerCase();
        return expenses.filter(e => {
            if (startDate) {
                const expDateKey = new Date(e.date).toISOString().split('T')[0];
                if (expDateKey < startDate) return false;
            }
            if (endDate) {
                const expDateKey = new Date(e.date).toISOString().split('T')[0];
                if (expDateKey > endDate) return false;
            }
            if (firmFilter !== 'all' && e.firmId !== firmFilter) {
                return false;
            }
            if (categoryFilter !== 'all') {
                const cats = getExpenseCategoriesList(e);
                if (!cats.includes(categoryFilter)) return false;
            }
            if (gstFilter !== 'all') {
                const gst = isGstExpense(e);
                if (gstFilter === 'gst' && !gst) return false;
                if (gstFilter === 'non-gst' && gst) return false;
                if (gstFilter === 'itc') {
                    const firm = e.firmId ? firmById.get(e.firmId) : undefined;
                    const totals = computeExpenseVoucherTotals(getExpenseLines(e), firm?.financials?.taxRegime === 'Composition');
                    if (totals.eligibleItc <= 0) return false;
                }
            }
            if (lowerQuery) {
                const lines = getExpenseLines(e);
                const matches =
                    e.description.toLowerCase().includes(lowerQuery)
                    || e.category.toLowerCase().includes(lowerQuery)
                    || (e.vendorName || '').toLowerCase().includes(lowerQuery)
                    || (e.invoiceNumber || '').toLowerCase().includes(lowerQuery)
                    || lines.some(l =>
                        l.description.toLowerCase().includes(lowerQuery)
                        || l.category.toLowerCase().includes(lowerQuery)
                        || (l.hsnSac || '').toLowerCase().includes(lowerQuery)
                    );
                if (!matches) return false;
            }
            return true;
        });
    }, [expenses, searchQuery, startDate, endDate, firmFilter, categoryFilter, gstFilter, firmById]);

    const kpiSummary = useMemo(() => {
        let totalAmount = 0;
        let totalTaxable = 0;
        let totalGst = 0;
        let eligibleItc = 0;
        let lineCount = 0;

        for (const e of filteredExpenses) {
            const lines = getExpenseLines(e);
            const firm = e.firmId ? firmById.get(e.firmId) : undefined;
            const totals = computeExpenseVoucherTotals(lines, firm?.financials?.taxRegime === 'Composition');
            totalAmount += totals.amount;
            totalTaxable += totals.subtotal;
            totalGst += totals.taxAmount;
            eligibleItc += totals.eligibleItc;
            lineCount += lines.length;
        }
        return {
            voucherCount: filteredExpenses.length,
            lineCount,
            totalAmount: roundPaise(totalAmount),
            totalTaxable: roundPaise(totalTaxable),
            totalGst: roundPaise(totalGst),
            eligibleItc: roundPaise(eligibleItc),
        };
    }, [filteredExpenses, firmById]);

    const totalPages = Math.ceil(filteredExpenses.length / itemsPerPage) || 1;

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, startDate, endDate, firmFilter, categoryFilter, gstFilter, expenses, itemsPerPage]);

    useEffect(() => {
        if (currentPage > totalPages) {
            setCurrentPage(totalPages);
        }
    }, [currentPage, totalPages]);

    const paginatedExpenses = useMemo(() => {
        const startIndex = (currentPage - 1) * itemsPerPage;
        return filteredExpenses.slice(startIndex, startIndex + itemsPerPage);
    }, [filteredExpenses, currentPage, itemsPerPage]);

    const chartData = useMemo(() => {
        const data: Record<string, number> = {};
        filteredExpenses.forEach(e => {
            for (const line of getExpenseLines(e)) {
                data[line.category] = roundPaise((data[line.category] || 0) + line.lineTotal);
            }
        });
        return Object.entries(data)
            .map(([name, value]) => ({ name, value }))
            .sort((a, b) => b.value - a.value);
    }, [filteredExpenses]);

    const COLORS = ['#ef4444', '#f97316', '#f59e0b', '#84cc16', '#06b6d4', '#6366f1', '#8b5cf6', '#d946ef'];
    const legendTextColor = theme === 'light' ? '#475569' : theme === 'high-contrast' ? '#ffffff' : '#cbd5e1';

    const handleSaveExpense = (data: Omit<Expense, 'id'> | Expense) => {
        const saved = 'id' in data ? updateExpense(data) : addExpense(data);
        if (!saved) return;
        setFormOpen(false);
        setExpenseToEdit(null);
        setFormPrefill(null);
    };

    const handleEditClick = (expense: Expense) => {
        setExpenseToEdit(expense);
        setFormOpen(true);
    };

    const handleDeleteConfirm = () => {
        if (expenseToDelete) {
            deleteExpense(expenseToDelete.id);
            setExpenseToDelete(null);
        }
    };

    const handleOpenReceipt = async (expense: Expense) => {
        if (!expense.receipt) return;
        try {
            const blob = await fetchExpenseReceiptBlob(expense.receipt.id, expense.receipt.filename, false);
            const url = URL.createObjectURL(blob);
            window.open(url, '_blank', 'noopener,noreferrer');
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to open receipt.', 'error');
        }
    };

    const handleExportVouchersCsv = () => {
        if (filteredExpenses.length === 0) {
            addToast('No expenses to export for the current filters.', 'warning');
            return;
        }
        const stamp = new Date().toISOString().split('T')[0];
        downloadTextCsv(buildExpenseVouchersCsv(filteredExpenses, config.firms), `Expenses_Vouchers_${stamp}.csv`);
    };

    const handleExportItemsCsv = () => {
        if (filteredExpenses.length === 0) {
            addToast('No expense line items to export for the current filters.', 'warning');
            return;
        }
        const stamp = new Date().toISOString().split('T')[0];
        downloadTextCsv(buildExpenseItemsCsv(filteredExpenses, config.firms), `Expenses_Items_${stamp}.csv`);
    };

    const hasActiveFilters = Boolean(
        searchQuery || startDate || endDate || firmFilter !== 'all' || categoryFilter !== 'all' || gstFilter !== 'all'
    );

    const clearFilters = () => {
        setSearchQuery('');
        setStartDate('');
        setEndDate('');
        setFirmFilter('all');
        setCategoryFilter('all');
        setGstFilter('all');
    };

    return (
        <div className="page-shell">
            <PageHeader title="Expense Management" subtitle="Multi-line GST expense vouchers, category tax defaults & receipts">
                <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="Search vendor, bill #, item..." />
                <button
                    type="button"
                    onClick={() => setCategoryManagerOpen(true)}
                    className="btn-secondary flex-shrink-0"
                >
                    <IconAdjustments className="h-4 w-4" /> Categories
                </button>
                <button
                    type="button"
                    onClick={() => { setExpenseToEdit(null); setFormOpen(true); }}
                    className="btn-primary flex-shrink-0"
                >
                    <IconPlus className="h-4 w-4" /> New Expense
                </button>
            </PageHeader>

            {/* Summary KPI Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="card-section-padded">
                    <p className="text-xs text-text-secondary uppercase font-medium">Total Expenses</p>
                    <p className="text-2xl font-bold text-red-500 mt-1">
                        {currency}{kpiSummary.totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-text-secondary mt-1">
                        {kpiSummary.voucherCount} voucher{kpiSummary.voucherCount === 1 ? '' : 's'} · {kpiSummary.lineCount} line{kpiSummary.lineCount === 1 ? '' : 's'}
                    </p>
                </div>
                <div className="card-section-padded">
                    <p className="text-xs text-text-secondary uppercase font-medium">Taxable Value</p>
                    <p className="text-2xl font-bold text-text-primary mt-1">
                        {currency}{kpiSummary.totalTaxable.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-text-secondary mt-1">Excl. GST base cost</p>
                </div>
                <div className="card-section-padded">
                    <p className="text-xs text-text-secondary uppercase font-medium">Total GST Paid</p>
                    <p className="text-2xl font-bold text-text-primary mt-1">
                        {currency}{kpiSummary.totalGst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-text-secondary mt-1">CGST + SGST + IGST</p>
                </div>
                <div className="card-section-padded">
                    <p className="text-xs text-text-secondary uppercase font-medium">Eligible ITC</p>
                    <p className="text-2xl font-bold text-emerald-500 mt-1">
                        {currency}{kpiSummary.eligibleItc.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-text-secondary mt-1">GSTR-3B Table 4 claimable</p>
                </div>
            </div>

            {/* Filters & CSV Export Toolbar */}
            <div className="card-section-padded space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
                    <div>
                        <label className="block text-xs text-text-secondary mb-1">From Date</label>
                        <input
                            type="date"
                            aria-label="Filter from date"
                            value={startDate}
                            onChange={e => setStartDate(e.target.value)}
                            className="form-input text-xs py-1.5"
                        />
                    </div>
                    <div>
                        <label className="block text-xs text-text-secondary mb-1">To Date</label>
                        <input
                            type="date"
                            aria-label="Filter to date"
                            value={endDate}
                            onChange={e => setEndDate(e.target.value)}
                            className="form-input text-xs py-1.5"
                        />
                    </div>
                    <div>
                        <label className="block text-xs text-text-secondary mb-1">Firm</label>
                        <select
                            aria-label="Filter by firm"
                            value={firmFilter}
                            onChange={e => setFirmFilter(e.target.value)}
                            className="form-input text-xs py-1.5"
                        >
                            <option value="all">All Firms</option>
                            {config.firms.map(f => (
                                <option key={f.id} value={f.id}>{f.shopDetails.name}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className="block text-xs text-text-secondary mb-1">Category</label>
                        <select
                            aria-label="Filter by category"
                            value={categoryFilter}
                            onChange={e => setCategoryFilter(e.target.value)}
                            className="form-input text-xs py-1.5"
                        >
                            <option value="all">All Categories</option>
                            {filterCategoryOptions.map(c => (
                                <option key={c} value={c}>{c}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className="block text-xs text-text-secondary mb-1">GST Status</label>
                        <select
                            aria-label="Filter by GST status"
                            value={gstFilter}
                            onChange={e => setGstFilter(e.target.value as GstFilterMode)}
                            className="form-input text-xs py-1.5"
                        >
                            <option value="all">All Vouchers</option>
                            <option value="gst">GST Only</option>
                            <option value="non-gst">Non-GST Only</option>
                            <option value="itc">ITC Eligible</option>
                        </select>
                    </div>
                    <div className="flex items-end gap-2">
                        {hasActiveFilters && (
                            <button type="button" onClick={clearFilters} className="btn-secondary text-xs py-1.5 px-3 w-full">
                                Clear Filters
                            </button>
                        )}
                    </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-border-color">
                    <button type="button" onClick={handleExportVouchersCsv} className="btn-secondary text-xs py-1.5 px-3">
                        <IconDownload className="h-3.5 w-3.5" /> Export Vouchers CSV
                    </button>
                    <button type="button" onClick={handleExportItemsCsv} className="btn-secondary text-xs py-1.5 px-3">
                        <IconDownload className="h-3.5 w-3.5" /> Export Line Items CSV
                    </button>
                </div>
            </div>

            {/* Expense Analytics Chart */}
            {chartData.length > 0 && (
                <div className="card-section-padded">
                    <h3 className="text-lg font-bold text-text-primary mb-4">Expenses by Category (Itemized)</h3>
                    <div className="h-64">
                        <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                                <Pie
                                    data={chartData}
                                    cx="50%"
                                    cy="50%"
                                    innerRadius={60}
                                    outerRadius={80}
                                    fill="#8884d8"
                                    paddingAngle={5}
                                    dataKey="value"
                                >
                                    {chartData.map((entry, index) => (
                                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                                    ))}
                                </Pie>
                                <Tooltip
                                    formatter={(value) => `${currency}${Number(value).toLocaleString('en-IN')}`}
                                    contentStyle={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)', borderRadius: '0.5rem' }}
                                />
                                <Legend
                                    formatter={(value) => <span style={{ color: legendTextColor }}>{value}</span>}
                                />
                            </PieChart>
                        </ResponsiveContainer>
                    </div>
                </div>
            )}

            {/* Expense Register Table */}
            <div className="card-section">
                <div className="overflow-x-auto">
                    <table className="w-full text-sm text-left text-text-secondary">
                        <thead className="text-xs text-text-primary uppercase bg-bg-tertiary sticky top-0 z-10">
                            <tr>
                                <th className="p-4">Date</th>
                                <th className="p-4">Category</th>
                                <th className="p-4">Description & Vendor</th>
                                <th className="p-4">Firm</th>
                                <th className="p-4 text-right">Taxable</th>
                                <th className="p-4 text-right">GST / ITC</th>
                                <th className="p-4">Method</th>
                                <th className="p-4 text-right">Total</th>
                                <th className="p-4 text-center">Receipt</th>
                                <th className="p-4 text-center">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredExpenses.length > 0 ? paginatedExpenses.map((e) => {
                                const lines = getExpenseLines(e);
                                const firm = e.firmId ? firmById.get(e.firmId) : undefined;
                                const totals = computeExpenseVoucherTotals(lines, firm?.financials?.taxRegime === 'Composition');
                                const categories = getExpenseCategoriesList(e);
                                return (
                                    <tr key={e.id} className="border-b border-border-color hover:bg-bg-tertiary">
                                        <td className="p-4 whitespace-nowrap">{new Date(e.date).toLocaleDateString()}</td>
                                        <td className="p-4">
                                            <div className="flex flex-wrap gap-1">
                                                <span className="px-2 py-0.5 text-xs font-medium rounded-full bg-status-blue-bg text-status-blue-text">
                                                    {categories[0] || e.category}
                                                </span>
                                                {lines.length > 1 && (
                                                    <span className="px-2 py-0.5 text-xs font-medium rounded-full bg-bg-tertiary text-text-secondary">
                                                        {lines.length} lines
                                                    </span>
                                                )}
                                            </div>
                                        </td>
                                        <td className="p-4">
                                            <div className="font-medium text-text-primary">{e.description}</div>
                                            {(e.vendorName || e.invoiceNumber) && (
                                                <div className="text-xs text-text-secondary mt-0.5">
                                                    {[e.vendorName, e.invoiceNumber ? `Ref: ${e.invoiceNumber}` : ''].filter(Boolean).join(' · ')}
                                                </div>
                                            )}
                                        </td>
                                        <td className="p-4 text-xs whitespace-nowrap">{firm?.shopDetails.name || '—'}</td>
                                        <td className="p-4 text-right whitespace-nowrap">
                                            {currency}{totals.subtotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </td>
                                        <td className="p-4 text-right whitespace-nowrap">
                                            {totals.isGst ? (
                                                <div>
                                                    <div className="text-text-primary">
                                                        {currency}{totals.taxAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                    </div>
                                                    {totals.eligibleItc > 0 && (
                                                        <div className="text-[11px] text-emerald-500">
                                                            ITC {currency}{totals.eligibleItc.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className="text-xs text-text-secondary">Non-GST</span>
                                            )}
                                        </td>
                                        <td className="p-4 whitespace-nowrap">{e.method ?? 'Cash'}</td>
                                        <td className="p-4 text-right font-bold text-red-500 whitespace-nowrap">
                                            {currency}{e.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </td>
                                        <td className="p-4 text-center">
                                            {e.receipt ? (
                                                <button
                                                    type="button"
                                                    onClick={() => handleOpenReceipt(e)}
                                                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium bg-bg-tertiary hover:bg-brand-primary/15 text-brand-primary"
                                                    title={`Open ${e.receipt.filename}`}
                                                >
                                                    <IconReceipt className="h-3.5 w-3.5" /> View
                                                </button>
                                            ) : (
                                                <span className="text-xs text-text-secondary">—</span>
                                            )}
                                        </td>
                                        <td className="p-4">
                                            <div className="flex justify-center items-center gap-3">
                                                <button type="button" onClick={() => handleEditClick(e)} className="btn-link text-sm">Edit</button>
                                                <button
                                                    type="button"
                                                    onClick={() => setExpenseToDelete(e)}
                                                    className="btn-icon text-red-500 hover:bg-red-500/10"
                                                    aria-label="Delete expense"
                                                >
                                                    <IconTrash />
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            }) : (
                                <tr>
                                    <td colSpan={10}>
                                        <EmptyState
                                            icon={<IconReceipt />}
                                            title="No Expenses Found"
                                            message={hasActiveFilters ? 'No expenses match your active filters.' : 'Log your first expense voucher to track overheads and GST ITC.'}
                                            action={hasActiveFilters
                                                ? { label: 'Clear Filters', onClick: clearFilters }
                                                : { label: 'New Expense Voucher', onClick: () => setFormOpen(true) }}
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
                    onPageChange={setCurrentPage}
                    itemsPerPage={itemsPerPage}
                    onItemsPerPageChange={setItemsPerPage}
                />
            </div>

            {isFormOpen && (
                <ExpenseForm
                    key={expenseToEdit?.id ?? (formPrefill?.intentId != null ? `intent-${formPrefill.intentId}` : 'new')}
                    expense={expenseToEdit}
                    initialData={formPrefill ?? undefined}
                    onSave={handleSaveExpense}
                    onClose={() => { setFormOpen(false); setFormPrefill(null); }}
                />
            )}
            {isCategoryManagerOpen && (
                <ExpenseCategoryManagerModal onClose={() => setCategoryManagerOpen(false)} />
            )}
            {expenseToDelete && (
                <ConfirmationModal
                    title="Delete Expense"
                    message={`Are you sure you want to delete this expense of ${currency}${expenseToDelete.amount}? You can restore it from the Audit Log if needed.`}
                    confirmText="Delete"
                    onConfirm={handleDeleteConfirm}
                    onCancel={() => setExpenseToDelete(null)}
                />
            )}
        </div>
    );
};
