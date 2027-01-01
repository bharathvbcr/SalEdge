import React, { useState, useMemo, useEffect } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { Customer, Page, ReminderLog } from '../types.ts';
import { CustomerDetailModal } from './CustomerDetailModal.tsx';
import { BulkReminderQueueDrawer, QueueCustomerEntry } from './BulkReminderQueueDrawer.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { EmptyState } from './EmptyState.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { isStandbyDepositVoucher } from '../utils/standbyPool.ts';
import { shouldCountServiceJobInCustomerSpend } from '../utils/serviceDelivery.ts';
import { IconCustomers, IconClock, IconPlus } from './icons.tsx';
import { requestOpenSale } from '../utils/mobileSaleQueue.ts';
import { requestOpenMigrationWizard, requestSaleCustomerPrefill } from '../utils/pageActions.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import {
    buildCustomerKey,
    computeCustomerOverdueMeta,
    CustomerOverdueMeta,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';
import { legacyCustomerKey, normalizeCustomerPhone } from '../utils/customerMigration.ts';
import { openingBalanceFields, todayIso } from '../utils/openingBalance.ts';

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

    const lastSeenLabel = customer.lastSeen && !Number.isNaN(new Date(customer.lastSeen).getTime())
        ? new Date(customer.lastSeen).toLocaleDateString()
        : 'New';

    return (
        <div
            role="button"
            tabIndex={0}
            aria-label={`View customer details for ${customer.name}`}
            onClick={onClick}
            onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onClick();
                }
            }}
            className="card card-interactive p-4 cursor-pointer transition-all group relative overflow-hidden"
        >
            <div className="absolute top-0 right-0 p-2 flex items-center gap-1">
                <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-status-blue-bg text-status-blue-text border border-status-blue-text/20">
                    {customer.loyaltyPoints} Pts
                </span>
                {badge}
            </div>
            <div className="flex justify-between items-start mt-4">
                <div>
                    <h3 className="font-bold text-text-primary group-hover:text-brand-red transition-colors">{customer.name}</h3>
                    <p className="text-xs text-text-muted mt-0.5">
                        {customer.transactionIds.length > 0 || customer.serviceJobIds.length > 0
                            ? `Last seen: ${lastSeenLabel}`
                            : `Added: ${lastSeenLabel}`}
                    </p>
                </div>
            </div>
            <p className="text-sm text-text-secondary mt-2 font-mono">
                {customer.phone ? (
                    <a href={`tel:${customer.phone}`} onClick={e => e.stopPropagation()} className="hover:text-brand-red">{customer.phone}</a>
                ) : 'No phone'}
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
            {(customer.gstin || customer.vehicleNumber) && (
                <p className="text-xs text-text-muted mt-1 truncate">
                    {[customer.gstin ? `GST: ${customer.gstin}` : null, customer.vehicleModel, customer.vehicleNumber].filter(Boolean).join(' · ')}
                </p>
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

const AddCustomerModal: React.FC<{
    onClose: () => void;
    onCreated: (customerId: string) => void;
}> = ({ onClose, onCreated }) => {
    const { addCustomer, customers } = useMasterData();
    const { config } = useConfig();
    const { addToast } = useToast();
    const saleCategories = config.preferences.saleCategories ?? [];

    const [name, setName] = useState('');
    const [phone, setPhone] = useState('');
    const [address, setAddress] = useState('');
    const [gstin, setGstin] = useState('');
    const [vehicleNumber, setVehicleNumber] = useState('');
    const [vehicleModel, setVehicleModel] = useState('');
    const [saleCategory, setSaleCategory] = useState('');
    const [creditLimit, setCreditLimit] = useState('');
    const [defaultPaymentTermsDays, setDefaultPaymentTermsDays] = useState('');
    const [openingBalance, setOpeningBalance] = useState('');
    const [openingBalanceDate, setOpeningBalanceDate] = useState(todayIso);
    const [notes, setNotes] = useState('');
    const [phoneError, setPhoneError] = useState('');

    const isDirty = Boolean(
        name.trim() || phone.trim() || address.trim() || gstin.trim() ||
        vehicleNumber.trim() || vehicleModel.trim() || saleCategory || creditLimit.trim() || defaultPaymentTermsDays.trim() || openingBalance.trim() || notes.trim()
    );

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmedName = name.trim();
        if (!trimmedName) {
            addToast('Customer name is required.', 'warning');
            return;
        }
        const normalizedPhone = normalizeCustomerPhone(phone);
        if (normalizedPhone && !/^\d{10}$/.test(normalizedPhone)) {
            setPhoneError('Phone number must be 10 digits.');
            return;
        }
        if (normalizedPhone) {
            const duplicate = customers.find(c => normalizeCustomerPhone(c.phone) === normalizedPhone);
            if (duplicate) {
                addToast(`A customer (${duplicate.name}) already uses phone ${normalizedPhone}.`, 'warning');
                return;
            }
        }
        setPhoneError('');
        const trimmedTerms = defaultPaymentTermsDays.trim();
        const parsedTerms = trimmedTerms !== '' ? Number(trimmedTerms) : undefined;
        if (parsedTerms !== undefined && (!Number.isInteger(parsedTerms) || parsedTerms < 0)) {
            addToast('Default payment terms must be a whole number of days (0 or greater).', 'warning');
            return;
        }
        const created = addCustomer({
            name: trimmedName,
            phone: normalizedPhone,
            address: address.trim() || undefined,
            gstin: gstin.trim().toUpperCase() || undefined,
            vehicleNumber: vehicleNumber.trim() || undefined,
            vehicleModel: vehicleModel.trim() || undefined,
            saleCategory: saleCategory || undefined,
            creditLimit: creditLimit ? Number(creditLimit) : undefined,
            defaultPaymentTermsDays: parsedTerms,
            ...openingBalanceFields(openingBalance, openingBalanceDate),
            notes: notes.trim() || undefined,
        });
        onCreated(created.id);
        onClose();
    };

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel="Add New Customer"
            isDirty={isDirty}
            dirtyTitle="Discard New Customer?"
            dirtyMessage="You have entered customer details that have not been saved. Discard them?"
        >
            <ModalHeader title="Add Customer" subtitle="Create a master customer profile" onClose={onClose} />
            <form onSubmit={handleSubmit} className="flex-1 flex flex-col overflow-hidden">
                <div className="flex-1 overflow-y-auto p-6 space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-name">
                                Customer Name <span className="text-red-500">*</span>
                            </label>
                            <input
                                id="new-cust-name"
                                type="text"
                                value={name}
                                onChange={e => setName(e.target.value)}
                                className="form-input"
                                placeholder="e.g. Rajesh Kumar"
                                required
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-phone">
                                Phone Number (10 digits)
                            </label>
                            <input
                                id="new-cust-phone"
                                type="tel"
                                value={phone}
                                onChange={e => {
                                    setPhone(e.target.value);
                                    if (phoneError) setPhoneError('');
                                }}
                                className={`form-input ${phoneError ? 'has-error' : ''}`}
                                placeholder="Optional 10-digit mobile"
                                maxLength={15}
                            />
                            {phoneError && <p className="text-xs text-red-500 mt-1">{phoneError}</p>}
                        </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-gstin">
                                GSTIN (Optional)
                            </label>
                            <input
                                id="new-cust-gstin"
                                type="text"
                                value={gstin}
                                onChange={e => setGstin(e.target.value.toUpperCase())}
                                className="form-input uppercase"
                                placeholder="15-character GSTIN"
                                maxLength={15}
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-credit">
                                Credit Limit (₹)
                            </label>
                            <input
                                id="new-cust-credit"
                                type="number"
                                min="0"
                                value={creditLimit}
                                onChange={e => setCreditLimit(e.target.value)}
                                className="form-input"
                                placeholder="Leave empty for no limit"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-payment-terms">
                                Payment Terms (Days)
                            </label>
                            <input
                                id="new-cust-payment-terms"
                                type="number"
                                min="0"
                                step="1"
                                value={defaultPaymentTermsDays}
                                onChange={e => setDefaultPaymentTermsDays(e.target.value)}
                                className="form-input"
                                placeholder="e.g. 15 (0 = due on receipt)"
                            />
                        </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-opening">
                                Opening Balance (₹)
                            </label>
                            <input
                                id="new-cust-opening"
                                type="number"
                                step="0.01"
                                value={openingBalance}
                                onChange={e => setOpeningBalance(e.target.value)}
                                className="form-input"
                                placeholder="0 (positive = due, negative = advance)"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-opening-date">
                                Opening Balance Date
                            </label>
                            <input
                                id="new-cust-opening-date"
                                type="date"
                                value={openingBalanceDate}
                                onChange={e => setOpeningBalanceDate(e.target.value)}
                                className="form-input"
                            />
                        </div>
                    </div>

                    <div>
                        <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-address">
                            Billing Address
                        </label>
                        <textarea
                            id="new-cust-address"
                            value={address}
                            onChange={e => setAddress(e.target.value)}
                            className="form-input"
                            rows={2}
                            placeholder="Street, locality, city..."
                        />
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-cat">
                                Default Category
                            </label>
                            <select
                                id="new-cust-cat"
                                value={saleCategory}
                                onChange={e => setSaleCategory(e.target.value)}
                                className="form-input"
                            >
                                <option value="">Select Category</option>
                                {saleCategories.map(cat => (
                                    <option key={cat} value={cat}>{cat}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-vno">
                                Vehicle / Equipment No.
                            </label>
                            <input
                                id="new-cust-vno"
                                type="text"
                                value={vehicleNumber}
                                onChange={e => setVehicleNumber(e.target.value)}
                                className="form-input"
                                placeholder="e.g. DL-01-AB-1234"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-vmodel">
                                Vehicle / Model
                            </label>
                            <input
                                id="new-cust-vmodel"
                                type="text"
                                value={vehicleModel}
                                onChange={e => setVehicleModel(e.target.value)}
                                className="form-input"
                                placeholder="e.g. Maruti Swift"
                            />
                        </div>
                    </div>

                    <div>
                        <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="new-cust-notes">
                            Notes
                        </label>
                        <textarea
                            id="new-cust-notes"
                            value={notes}
                            onChange={e => setNotes(e.target.value)}
                            className="form-input"
                            rows={2}
                            placeholder="Internal notes about this customer..."
                        />
                    </div>
                </div>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
                        <button type="submit" className="btn-primary">Save Customer</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};

export const CustomersPage: React.FC<{ onNavigate?: (page: Page) => void }> = ({ onNavigate }) => {
    const { transactions, serviceJobs, warrantyLogs, paymentVouchers, reminderLogs, logReminder } = useAppData();
    const { customers: masterCustomers } = useMasterData();
    const { userRole } = useAuth();
    const { config, defaultFirm } = useConfig();
    const [searchQuery, setSearchQuery] = useState('');
    const [viewMode, setViewMode] = useState<'all' | 'dues'>('all');
    const [duesSort, setDuesSort] = useState<'highest_due' | 'oldest_overdue'>('highest_due');
    const [isQueueOpen, setIsQueueOpen] = useState(false);
    const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
    const [isAddModalOpen, setAddModalOpen] = useState(false);
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(25);

    const customers = useMemo<Customer[]>(() => {
        const loyaltySettings = config.preferences.loyaltyProgram;

        // Index transactions, service jobs, and vouchers by stable customerId
        // (with legacy name|phone fallback for any not-yet-linked records).
        const legacyKeyToMasterId = new Map<string, string>();
        masterCustomers.forEach(c => {
            legacyKeyToMasterId.set(legacyCustomerKey(c.name, c.phone), c.id);
        });

        const txnsByCustomerId = new Map<string, typeof transactions>();
        transactions.forEach(t => {
            const cid = t.customerId || legacyKeyToMasterId.get(legacyCustomerKey(t.customerName, t.customerPhone));
            if (!cid) return;
            const list = txnsByCustomerId.get(cid) || [];
            list.push(t);
            txnsByCustomerId.set(cid, list);
        });

        const jobsByCustomerId = new Map<string, typeof serviceJobs>();
        serviceJobs.forEach(j => {
            const cid = j.customerId || legacyKeyToMasterId.get(legacyCustomerKey(j.customerName, j.customerPhone));
            if (!cid) return;
            const list = jobsByCustomerId.get(cid) || [];
            list.push(j);
            jobsByCustomerId.set(cid, list);
        });

        const vouchersByCustomerId = new Map<string, typeof paymentVouchers>();
        paymentVouchers.forEach(v => {
            if (v.partyType !== 'Customer' || !v.partyId || isStandbyDepositVoucher(v)) return;
            const cid = masterCustomers.some(c => c.id === v.partyId)
                ? v.partyId
                : legacyKeyToMasterId.get(v.partyId.toLowerCase());
            if (!cid) return;
            const list = vouchersByCustomerId.get(cid) || [];
            list.push(v);
            vouchersByCustomerId.set(cid, list);
        });

        return masterCustomers
            .map<Customer>(master => {
                const custTxns = txnsByCustomerId.get(master.id) || [];
                const custJobs = jobsByCustomerId.get(master.id) || [];
                const custVouchers = vouchersByCustomerId.get(master.id) || [];

                const financials = computeCustomerFinancials(custTxns, custVouchers, loyaltySettings, master.openingBalance);

                let totalSpent = financials.totalSpent;
                let loyaltyPoints = financials.loyaltyPoints;
                let firstSeen = master.createdAt || new Date().toISOString();
                let lastSeen = master.updatedAt || master.createdAt || new Date().toISOString();

                const transactionIds: string[] = [];
                custTxns.forEach(t => {
                    if (new Date(t.date) < new Date(firstSeen)) firstSeen = t.date;
                    if (new Date(t.date) > new Date(lastSeen)) lastSeen = t.date;
                    if (!transactionIds.includes(t.id)) transactionIds.push(t.id);
                });

                const serviceJobIds: string[] = [];
                custJobs.forEach(j => {
                    if (shouldCountServiceJobInCustomerSpend(j)) {
                        const jobSpent = j.chargeAmount || 0;
                        totalSpent += jobSpent;
                        if (loyaltySettings.enabled && loyaltySettings.earnRate > 0) {
                            loyaltyPoints += Math.floor(jobSpent / loyaltySettings.earnRate);
                        }
                    }
                    const activityDate = j.deliveredDate || j.receivedDate;
                    if (new Date(j.receivedDate) < new Date(firstSeen)) firstSeen = j.receivedDate;
                    if (new Date(activityDate) > new Date(lastSeen)) lastSeen = activityDate;
                    if (!serviceJobIds.includes(j.id)) serviceJobIds.push(j.id);
                });

                return {
                    ...master,
                    totalSpent,
                    totalDue: financials.totalDue,
                    loyaltyPoints: Math.max(0, loyaltyPoints),
                    firstSeen,
                    lastSeen,
                    transactionIds,
                    serviceJobIds,
                };
            })
            .sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());
    }, [masterCustomers, transactions, serviceJobs, paymentVouchers, config.preferences.loyaltyProgram]);

    const selectedCustomer = useMemo(
        () => (selectedCustomerId ? customers.find(c => c.id === selectedCustomerId) ?? null : null),
        [customers, selectedCustomerId]
    );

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
            const latest = getLatestReminderForCustomer(reminderLogs, c.id, buildCustomerKey(c.name, c.phone));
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
        const lowerQuery = searchQuery.toLowerCase().trim();
        if (lowerQuery) {
            list = list.filter(c =>
                c.name.toLowerCase().includes(lowerQuery) ||
                (c.phone && c.phone.includes(lowerQuery)) ||
                (c.gstin && c.gstin.toLowerCase().includes(lowerQuery)) ||
                (c.vehicleNumber && c.vehicleNumber.toLowerCase().includes(lowerQuery)) ||
                (c.vehicleModel && c.vehicleModel.toLowerCase().includes(lowerQuery)) ||
                (c.address && c.address.toLowerCase().includes(lowerQuery))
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
        requestSaleCustomerPrefill({
            customerId: customer.id,
            customerName: customer.name,
            customerPhone: customer.phone,
            customerGst: customer.gstin,
            billingAddress: customer.address,
            vehicleNumber: customer.vehicleNumber,
            vehicleModel: customer.vehicleModel,
            saleCategory: customer.saleCategory,
        });
        requestOpenSale();
        setSelectedCustomerId(null);
        onNavigate?.('Sales');
    };

    const currency = defaultFirm?.financials.currencySymbol || '₹';

    return (
        <div className="page-shell">
            <PageHeader title="Customers" subtitle="Manage customer profiles, loyalty status, dues, and history">
                <div className="flex items-center gap-2 flex-wrap">
                    <SearchInput
                        value={searchQuery}
                        onChange={setSearchQuery}
                        placeholder="Search by name, phone, GSTIN, vehicle..."
                    />
                    <button
                        type="button"
                        onClick={() => setAddModalOpen(true)}
                        className="btn-primary flex-shrink-0"
                    >
                        <IconPlus className="h-4 w-4" /> Add Customer
                    </button>
                </div>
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
                        onClick={() => setSelectedCustomerId(customer.id)}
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
                                    ? 'Try a different name, phone, GSTIN, or vehicle number.'
                                    : viewMode === 'dues'
                                        ? 'All customer balances are settled!'
                                        : 'Add your first customer directly or import parties with opening balances from Excel, CSV, or Tally XML.'
                            }
                            action={!searchQuery && viewMode === 'all' ? { label: 'Add Customer', onClick: () => setAddModalOpen(true) } : undefined}
                            secondaryAction={!searchQuery && viewMode === 'all' && userRole === 'admin' && onNavigate ? {
                                label: 'Import via Migration Wizard',
                                onClick: () => {
                                    requestOpenMigrationWizard();
                                    onNavigate('Settings');
                                }
                            } : undefined}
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

            {isAddModalOpen && (
                <AddCustomerModal
                    onClose={() => setAddModalOpen(false)}
                    onCreated={(id) => setSelectedCustomerId(id)}
                />
            )}

            {selectedCustomer && (
                <CustomerDetailModal
                    customer={selectedCustomer}
                    transactions={transactions.filter(t => selectedCustomer.transactionIds.includes(t.id))}
                    serviceJobs={serviceJobs.filter(j => selectedCustomer.serviceJobIds.includes(j.id))}
                    warrantyLogs={warrantyLogs.filter(w =>
                        w.customerId === selectedCustomer.id ||
                        (!w.customerId && w.customerPhone === selectedCustomer.phone && w.customerName === selectedCustomer.name)
                    )}
                    paymentVouchers={paymentVouchers.filter(v =>
                        !isStandbyDepositVoucher(v) && v.partyType === 'Customer' && (
                            v.partyId === selectedCustomer.id ||
                            v.partyId?.toLowerCase() === legacyCustomerKey(selectedCustomer.name, selectedCustomer.phone)
                        )
                    )}
                    onClose={() => setSelectedCustomerId(null)}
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
