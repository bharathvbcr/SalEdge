import React, { useState, useMemo, useEffect } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { Customer, Page, ReminderLog, ServiceJob } from '../types.ts';
import { CustomerDetailModal } from './CustomerDetailModal.tsx';
import { BulkReminderQueueDrawer, QueueCustomerEntry } from './BulkReminderQueueDrawer.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { EmptyState } from './EmptyState.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { isStandbyDepositVoucher } from '../utils/standbyPool.ts';
import { shouldCountServiceJobInCustomerSpend } from '../utils/serviceDelivery.ts';
import { IconCustomers, IconClock } from './icons.tsx';
import { requestOpenSale } from '../utils/mobileSaleQueue.ts';
import { requestSaleCustomerPrefill } from '../utils/pageActions.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import {
    computeCustomerOverdueMeta,
    CustomerOverdueMeta,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';

// A simple card for displaying customer info
const CustomerCard: React.FC<{
    customer: Customer;
    meta?: CustomerOverdueMeta;
    latestReminder?: ReminderLog;
    onClick: () => void;
}> = ({ customer, meta, latestReminder, onClick }) => {
    const { defaultFirm, config } = useConfig();
    const tiers = config.preferences.loyaltyProgram.tiers;
    const inCooldown = isWithinCooldown(latestReminder);

    let badge = null;
    if (customer.totalSpent >= tiers.platinum) {
        badge = <span className="badge badge-purple">Platinum</span>;
    } else if (customer.totalSpent >= tiers.gold) {
        badge = <span className="badge badge-yellow">Gold</span>;
    } else {
        badge = <span className="badge bg-bg-tertiary text-text-muted border border-border-color">Silver</span>;
    }

    return (
        <div onClick={onClick} className="card card-interactive p-4 cursor-pointer transition-all group relative overflow-hidden">
            <div className="absolute top-0 right-0 p-2 flex items-center gap-1">
                <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-status-blue-bg text-status-blue-text border border-status-blue-text/20">
                     {customer.loyaltyPoints} Pts
                </span>
                {badge}
            </div>
            <div className="flex justify-between items-start mt-4">
                <div>
                    <h3 className="font-bold text-text-primary group-hover:text-brand-red transition-colors">{customer.name}</h3>
                    <p className="text-xs text-text-muted mt-0.5">Last seen: {new Date(customer.lastSeen).toLocaleDateString()}</p>
                </div>
            </div>
            <p className="text-sm text-text-secondary mt-2 font-mono">
                {customer.phone ? (
                    <a href={`tel:${customer.phone}`} onClick={e => e.stopPropagation()} className="hover:text-brand-red">{customer.phone}</a>
                ) : '—'}
            </p>
            {(customer.totalDue > 0 || latestReminder) && (
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    {customer.totalDue > 0 && meta && meta.overdueDays > 0 && (
                        <span className="px-2 py-0.5 text-[10px] font-bold rounded-full bg-red-500/15 text-red-600 dark:text-red-400">
                            {meta.overdueDays}d overdue
                        </span>
                    )}
                    {latestReminder && (
                        <span
                            className={`px-2 py-0.5 text-[10px] font-semibold rounded-full inline-flex items-center gap-1 ${
                                inCooldown
                                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                    : 'bg-bg-tertiary text-text-muted'
                            }`}
                            title={`WhatsApp launched ${new Date(latestReminder.sentAt).toLocaleString()}`}
                        >
                            <IconClock className="h-3 w-3" />
                            Reminded {formatRelativeReminderTime(latestReminder.sentAt)}
                        </span>
                    )}
                </div>
            )}
            <div className="flex justify-between items-end mt-4 pt-3 border-t border-border-color/50">
                <div>
                    <p className="text-xs text-text-muted">Total Spent</p>
                    <p className="font-semibold text-positive">{defaultFirm?.financials.currencySymbol || '₹'}{customer.totalSpent.toLocaleString('en-IN')}</p>
                </div>
                {customer.totalDue > 0 ? (
                    <div>
                        <p className="text-xs text-text-muted text-right">Total Due</p>
                        <p className="font-semibold text-negative">{defaultFirm?.financials.currencySymbol || '₹'}{customer.totalDue.toLocaleString('en-IN')}</p>
                    </div>
                ) : customer.totalDue < 0 && (
                     <div>
                        <p className="text-xs text-text-muted text-right">Advance/Credit</p>
                        <p className="font-semibold text-positive">{defaultFirm?.financials.currencySymbol || '₹'}{Math.abs(customer.totalDue).toLocaleString('en-IN')}</p>
                    </div>
                )}
            </div>
        </div>
    );
};

export const CustomersPage: React.FC<{ onNavigate?: (page: Page) => void }> = ({ onNavigate }) => {
    const { transactions, serviceJobs, warrantyLogs, paymentVouchers, reminderLogs, logReminder } = useAppData();
    const { config, defaultFirm } = useConfig();
    const [searchQuery, setSearchQuery] = useState('');
    const [viewMode, setViewMode] = useState<'all' | 'dues'>('all');
    const [duesSort, setDuesSort] = useState<'highest_due' | 'oldest_overdue'>('highest_due');
    const [isQueueOpen, setIsQueueOpen] = useState(false);
    const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(25);

    const customers = useMemo<Customer[]>(() => {
        const customerMap = new Map<string, Customer>();
        const loyaltySettings = config.preferences.loyaltyProgram;

        // Group transactions per customer, then derive ALL financials through
        // the shared helper so this page and the sales form can never
        // disagree (returns reverse spend/due/points; quotations are skipped;
        // voucher receipts settle dues).
        const txnsByCustomer = new Map<string, { name: string; phone: string; txns: typeof transactions }>();
        transactions.forEach(t => {
            const name = t.customerName;
            const phone = t.customerPhone;
            if (!name || name === 'Walk-in' || !phone) return;
            const id = `${name.toLowerCase().trim()}|${phone.trim()}`;
            const entry = txnsByCustomer.get(id) || { name, phone: phone.trim(), txns: [] };
            entry.txns.push(t);
            txnsByCustomer.set(id, entry);
        });

        txnsByCustomer.forEach((entry, id) => {
            const financials = computeCustomerFinancials(entry.txns, [], loyaltySettings);

            const existing = customerMap.get(id) || {
                id, name: entry.name, phone: entry.phone,
                totalSpent: 0, totalDue: 0, loyaltyPoints: 0,
                firstSeen: entry.txns[0].date, lastSeen: entry.txns[0].date,
                transactionIds: [], serviceJobIds: []
            };

            existing.totalSpent += financials.totalSpent;
            existing.totalDue += financials.totalDue;
            existing.loyaltyPoints += financials.loyaltyPoints;

            entry.txns.forEach(t => {
                if (new Date(t.date) < new Date(existing.firstSeen)) existing.firstSeen = t.date;
                if (new Date(t.date) > new Date(existing.lastSeen)) existing.lastSeen = t.date;
                if (!existing.transactionIds.includes(t.id)) existing.transactionIds.push(t.id);
            });

            customerMap.set(id, existing);
        });

        const processService = (j: ServiceJob) => {
             const name = j.customerName;
             const phone = j.customerPhone;
             if (!name || !phone) return;
             const id = `${name.toLowerCase().trim()}|${phone.trim()}`;
             
             const existing: Customer = customerMap.get(id) || {
                 id, name, phone, 
                 totalSpent: 0, totalDue: 0, loyaltyPoints: 0,
                 firstSeen: j.receivedDate, lastSeen: j.receivedDate,
                 transactionIds: [], serviceJobIds: []
             };

             if (shouldCountServiceJobInCustomerSpend(j)) {
                 const jobSpent = j.chargeAmount || 0;
                 existing.totalSpent += jobSpent;
                 if (loyaltySettings.enabled && loyaltySettings.earnRate > 0) {
                     const pointsEarned = Math.floor(jobSpent / loyaltySettings.earnRate);
                     existing.loyaltyPoints += pointsEarned;
                 }
             }

             const activityDate = j.deliveredDate || j.receivedDate;
             if (new Date(j.receivedDate) < new Date(existing.firstSeen)) existing.firstSeen = j.receivedDate;
             if (new Date(activityDate) > new Date(existing.lastSeen)) existing.lastSeen = activityDate;
             if (!existing.serviceJobIds.includes(j.id)) existing.serviceJobIds.push(j.id);

             customerMap.set(id, existing);
        };

        serviceJobs.forEach(j => processService(j));
        
        // 2. Process Banking Vouchers (Standalone Receipts)
        // These reduce total due (Credit the customer ledger)
        paymentVouchers.forEach(v => {
            if (isStandbyDepositVoucher(v)) return;
            if (v.partyType === 'Customer' && v.partyId) {
                // partyId for customers is "Name|Phone"
                const customer = customerMap.get(v.partyId);
                if (customer) {
                    if (v.type === 'Receipt') {
                        customer.totalDue -= v.amount; // Customer paid us, due decreases
                    } else if (v.type === 'Payment') {
                        customer.totalDue += v.amount; // We refunded customer? (Rare but possible)
                    }
                }
            }
        });
        
        // Ensure points don't go below zero (due to data anomalies or deleted transactions)
        for (const customer of customerMap.values()) {
            customer.loyaltyPoints = Math.max(0, customer.loyaltyPoints);
        }

        return Array.from(customerMap.values()).sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());

    }, [transactions, serviceJobs, config.preferences.loyaltyProgram, paymentVouchers]);
    
    const overdueMetaByCustomer = useMemo(() => {
        const map = new Map<string, CustomerOverdueMeta>();
        for (const c of customers) {
            map.set(c.id, computeCustomerOverdueMeta(c, transactions));
        }
        return map;
    }, [customers, transactions]);

    const latestReminderByCustomer = useMemo(() => {
        const map = new Map<string, ReminderLog>();
        for (const c of customers) {
            const latest = getLatestReminderForCustomer(reminderLogs, c.id);
            if (latest) map.set(c.id, latest);
        }
        return map;
    }, [customers, reminderLogs]);

    const dueCustomers = useMemo(() => {
        return customers.filter(c => c.totalDue > 0);
    }, [customers]);

    const totalOutstandingDues = useMemo(
        () => dueCustomers.reduce((sum, c) => sum + c.totalDue, 0),
        [dueCustomers]
    );

    const filteredCustomers = useMemo(() => {
        let list = viewMode === 'dues' ? dueCustomers : customers;
        if (searchQuery) {
            const lowerQuery = searchQuery.toLowerCase();
            list = list.filter(c =>
                c.name.toLowerCase().includes(lowerQuery) ||
                c.phone.includes(lowerQuery)
            );
        }
        if (viewMode === 'dues') {
            return [...list].sort((a, b) => {
                if (duesSort === 'oldest_overdue') {
                    const metaA = overdueMetaByCustomer.get(a.id);
                    const metaB = overdueMetaByCustomer.get(b.id);
                    const diffDays = (metaB?.overdueDays ?? 0) - (metaA?.overdueDays ?? 0);
                    if (diffDays !== 0) return diffDays;
                }
                return b.totalDue - a.totalDue;
            });
        }
        return list;
    }, [customers, dueCustomers, searchQuery, viewMode, duesSort, overdueMetaByCustomer]);

    const queueEntries = useMemo<QueueCustomerEntry[]>(() => {
        const base = viewMode === 'dues' ? filteredCustomers : [...dueCustomers].sort((a, b) => {
            if (duesSort === 'oldest_overdue') {
                const metaA = overdueMetaByCustomer.get(a.id);
                const metaB = overdueMetaByCustomer.get(b.id);
                const diffDays = (metaB?.overdueDays ?? 0) - (metaA?.overdueDays ?? 0);
                if (diffDays !== 0) return diffDays;
            }
            return b.totalDue - a.totalDue;
        });
        return base.map(customer => ({
            customer,
            meta: overdueMetaByCustomer.get(customer.id) || { overdueDays: 0, oldestDueDate: null, dueInvoiceCount: 0 },
        }));
    }, [viewMode, filteredCustomers, dueCustomers, duesSort, overdueMetaByCustomer]);

    const totalPages = Math.ceil(filteredCustomers.length / itemsPerPage) || 1;

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, itemsPerPage, viewMode, duesSort]);

    useEffect(() => {
        if (currentPage > totalPages) {
            setCurrentPage(totalPages);
        }
    }, [currentPage, totalPages]);

    const paginatedCustomers = useMemo(() => {
        const startIndex = (currentPage - 1) * itemsPerPage;
        return filteredCustomers.slice(startIndex, startIndex + itemsPerPage);
    }, [filteredCustomers, currentPage, itemsPerPage]);

    const handleStartSale = (customer: Customer) => {
        requestSaleCustomerPrefill({ customerName: customer.name, customerPhone: customer.phone });
        requestOpenSale();
        setSelectedCustomer(null);
        onNavigate?.('Sales');
    };

    const currency = defaultFirm?.financials.currencySymbol || '₹';

    return (
        <div className="page-shell">
            <PageHeader title="Customers" subtitle="View loyalty status, dues, and contact details">
                <SearchInput
                    value={searchQuery}
                    onChange={setSearchQuery}
                    placeholder="Search by name or phone..."
                />
            </PageHeader>

            {/* View mode switcher + Dues & Reminders actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="inline-flex items-center gap-1 p-1 bg-bg-secondary rounded-lg border border-border-color">
                    <button
                        type="button"
                        onClick={() => setViewMode('all')}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                            viewMode === 'all'
                                ? 'bg-brand-red text-white shadow-sm'
                                : 'text-text-secondary hover:text-text-primary'
                        }`}
                    >
                        All Customers ({customers.length})
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewMode('dues')}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold transition flex items-center gap-1.5 ${
                            viewMode === 'dues'
                                ? 'bg-brand-red text-white shadow-sm'
                                : 'text-text-secondary hover:text-text-primary'
                        }`}
                    >
                        <span>Dues &amp; Reminders</span>
                        <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                            viewMode === 'dues'
                                ? 'bg-white/20 text-white'
                                : dueCustomers.length > 0
                                    ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                                    : 'bg-bg-tertiary text-text-muted'
                        }`}>
                            {dueCustomers.length}
                        </span>
                    </button>
                </div>

                {dueCustomers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                        {viewMode === 'dues' && (
                            <select
                                value={duesSort}
                                onChange={e => setDuesSort(e.target.value as 'highest_due' | 'oldest_overdue')}
                                className="form-input py-1.5 text-xs w-auto"
                                aria-label="Sort overdue customers"
                            >
                                <option value="highest_due">Sort: Highest Due</option>
                                <option value="oldest_overdue">Sort: Oldest Overdue</option>
                            </select>
                        )}
                        <button
                            type="button"
                            onClick={() => setIsQueueOpen(true)}
                            className="btn-success btn-sm"
                        >
                            Start Reminder Queue ({dueCustomers.length})
                        </button>
                    </div>
                )}
            </div>

            {viewMode === 'dues' && dueCustomers.length > 0 && (
                <div className="mb-4 p-3 rounded-xl bg-bg-secondary border border-border-color flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                        <span>
                            <strong className="text-text-primary">{dueCustomers.length}</strong>{' '}
                            <span className="text-text-muted">accounts with dues</span>
                        </span>
                        <span>
                            <span className="text-text-muted">Total Receivable:</span>{' '}
                            <strong className="text-negative">{currency}{totalOutstandingDues.toLocaleString('en-IN')}</strong>
                        </span>
                    </div>
                    <span className="text-text-muted">
                        Sent status reflects launching WhatsApp from SalEdge, not confirmed delivery.
                    </span>
                </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {paginatedCustomers.map(customer => (
                    <CustomerCard
                        key={customer.id}
                        customer={customer}
                        meta={overdueMetaByCustomer.get(customer.id)}
                        latestReminder={latestReminderByCustomer.get(customer.id)}
                        onClick={() => setSelectedCustomer(customer)}
                    />
                ))}
                {filteredCustomers.length === 0 && (
                    <div className="col-span-full">
                        <EmptyState
                            icon={<IconCustomers />}
                            title={
                                searchQuery
                                    ? 'No Customers Found'
                                    : viewMode === 'dues'
                                        ? 'No Pending Dues'
                                        : 'No Customers Yet'
                            }
                            message={
                                searchQuery
                                    ? 'Try a different name or phone number.'
                                    : viewMode === 'dues'
                                        ? 'All customer balances are settled!'
                                        : 'Customers appear here after their first sale or service job.'
                            }
                        />
                    </div>
                )}
            </div>

            <PaginationBar
                currentPage={currentPage}
                totalPages={totalPages}
                onPageChange={setCurrentPage}
                itemsPerPage={itemsPerPage}
                onItemsPerPageChange={setItemsPerPage}
            />

            {selectedCustomer && (
                <CustomerDetailModal 
                    customer={selectedCustomer} 
                    transactions={transactions.filter(t => selectedCustomer.transactionIds.includes(t.id))}
                    serviceJobs={serviceJobs.filter(j => selectedCustomer.serviceJobIds.includes(j.id))}
                    warrantyLogs={warrantyLogs.filter(w => w.customerPhone === selectedCustomer.phone && w.customerName === selectedCustomer.name)}
                    paymentVouchers={paymentVouchers.filter(v => !isStandbyDepositVoucher(v) && v.partyType === 'Customer' && v.partyId === selectedCustomer.id)}
                    onClose={() => setSelectedCustomer(null)}
                    onStartSale={onNavigate ? handleStartSale : undefined}
                />
            )}

            {isQueueOpen && (
                <BulkReminderQueueDrawer
                    queue={queueEntries}
                    reminderLogs={reminderLogs}
                    templates={config.preferences.whatsappTemplates}
                    firm={defaultFirm}
                    transactions={transactions}
                    onLogReminder={logReminder}
                    onClose={() => setIsQueueOpen(false)}
                />
            )}
        </div>
    );
};