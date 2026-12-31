import React, { useState, useMemo, useEffect } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { Customer, Page } from '../types.ts';
import { CustomerDetailModal } from './CustomerDetailModal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { EmptyState } from './EmptyState.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { IconCustomers, IconPlus } from './icons.tsx';
import { requestOpenSale } from '../utils/mobileSaleQueue.ts';
import { requestOpenMigrationWizard, requestSaleCustomerPrefill } from '../utils/pageActions.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { legacyCustomerKey, normalizeCustomerPhone } from '../utils/customerMigration.ts';
import { openingBalanceFields, todayIso } from '../utils/openingBalance.ts';

// A simple card for displaying customer info
const CustomerCard: React.FC<{ customer: Customer; onClick: () => void }> = ({ customer, onClick }) => {
    const { defaultFirm, config } = useConfig();
    const tiers = config.preferences.loyaltyProgram.tiers;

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
    const [openingBalance, setOpeningBalance] = useState('');
    const [openingBalanceDate, setOpeningBalanceDate] = useState(todayIso);
    const [notes, setNotes] = useState('');
    const [phoneError, setPhoneError] = useState('');

    const isDirty = Boolean(
        name.trim() || phone.trim() || address.trim() || gstin.trim() ||
        vehicleNumber.trim() || vehicleModel.trim() || saleCategory || creditLimit.trim() || openingBalance.trim() || notes.trim()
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
        const created = addCustomer({
            name: trimmedName,
            phone: normalizedPhone,
            address: address.trim() || undefined,
            gstin: gstin.trim().toUpperCase() || undefined,
            vehicleNumber: vehicleNumber.trim() || undefined,
            vehicleModel: vehicleModel.trim() || undefined,
            saleCategory: saleCategory || undefined,
            creditLimit: creditLimit ? Number(creditLimit) : undefined,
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

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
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
    const { transactions, serviceJobs, warrantyLogs, paymentVouchers } = useAppData();
    const { customers: masterCustomers } = useMasterData();
    const { userRole } = useAuth();
    const { config } = useConfig();
    const [searchQuery, setSearchQuery] = useState('');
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
            if (v.partyType !== 'Customer' || !v.partyId) return;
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
                    const jobSpent = j.chargeAmount || 0;
                    totalSpent += jobSpent;
                    if (loyaltySettings.enabled && loyaltySettings.earnRate > 0) {
                        loyaltyPoints += Math.floor(jobSpent / loyaltySettings.earnRate);
                    }
                    if (new Date(j.receivedDate) < new Date(firstSeen)) firstSeen = j.receivedDate;
                    if (new Date(j.receivedDate) > new Date(lastSeen)) lastSeen = j.receivedDate;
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

    const filteredCustomers = useMemo(() => {
        if (!searchQuery.trim()) return customers;
        const lowerQuery = searchQuery.toLowerCase().trim();
        return customers.filter(c =>
            c.name.toLowerCase().includes(lowerQuery) ||
            (c.phone && c.phone.includes(lowerQuery)) ||
            (c.gstin && c.gstin.toLowerCase().includes(lowerQuery)) ||
            (c.vehicleNumber && c.vehicleNumber.toLowerCase().includes(lowerQuery)) ||
            (c.vehicleModel && c.vehicleModel.toLowerCase().includes(lowerQuery)) ||
            (c.address && c.address.toLowerCase().includes(lowerQuery))
        );
    }, [customers, searchQuery]);

    const totalPages = Math.ceil(filteredCustomers.length / itemsPerPage) || 1;

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, itemsPerPage]);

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

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {paginatedCustomers.map(customer => (
                    <CustomerCard
                        key={customer.id}
                        customer={customer}
                        onClick={() => setSelectedCustomerId(customer.id)}
                    />
                ))}
                {filteredCustomers.length === 0 && (
                    <div className="col-span-full">
                        <EmptyState
                            icon={<IconCustomers />}
                            title={searchQuery ? 'No Customers Found' : 'No Customers Yet'}
                            message={searchQuery ? 'Try a different name, phone, GSTIN, or vehicle number.' : 'Add your first customer directly or import parties with opening balances from Excel, CSV, or Tally XML.'}
                            action={!searchQuery ? { label: 'Add Customer', onClick: () => setAddModalOpen(true) } : undefined}
                            secondaryAction={!searchQuery && userRole === 'admin' && onNavigate ? {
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
                        v.partyType === 'Customer' && (
                            v.partyId === selectedCustomer.id ||
                            v.partyId === legacyCustomerKey(selectedCustomer.name, selectedCustomer.phone)
                        )
                    )}
                    onClose={() => setSelectedCustomerId(null)}
                    onStartSale={onNavigate ? handleStartSale : undefined}
                />
            )}
        </div>
    );
};
