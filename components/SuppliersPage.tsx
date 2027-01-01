



import React, { useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { Page, Supplier } from '../types.ts';
import { IconPlus, IconTrash, IconTruck } from './icons.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { FormField, FormInput, FormTextarea } from './FormField.tsx';
import { SupplierDetailModal } from './SupplierDetailModal.tsx';
import { computeSupplierSummary } from '../utils/partyLedger.ts';
import { supplierFormSchema, SupplierFormValues } from '../utils/formSchemas.ts';
import { requestOpenMigrationWizard } from '../utils/pageActions.ts';
import { openingBalanceFields, todayIso } from '../utils/openingBalance.ts';

const SupplierForm: React.FC<{
    supplier?: Supplier | null;
    onSave: (data: Omit<Supplier, 'id'> | Supplier) => void;
    onClose: () => void;
}> = ({ supplier, onSave, onClose }) => {
    const {
        register,
        handleSubmit,
        formState: { errors },
    } = useForm<SupplierFormValues>({
        resolver: zodResolver(supplierFormSchema),
        mode: 'onBlur',
        defaultValues: {
            name: supplier?.name || '',
            contactPerson: supplier?.contactPerson || '',
            // Quick-created suppliers carry a dash where no number was known.
            phone: supplier?.phone === '—' ? '' : supplier?.phone || '',
            email: supplier?.email || '',
            gstin: supplier?.gstin || '',
            address: supplier?.address || '',
            openingBalance: supplier?.openingBalance?.toString() || '',
            openingBalanceDate: supplier?.openingBalanceDate || todayIso(),
            defaultPaymentTermsDays: supplier?.defaultPaymentTermsDays !== undefined ? String(supplier.defaultPaymentTermsDays) : '',
        },
    });

    const onValid = (values: SupplierFormValues) => {
        const trimmedTerms = (values.defaultPaymentTermsDays ?? '').trim();
        const cleaned = {
            name: values.name.trim(),
            contactPerson: values.contactPerson.trim(),
            phone: values.phone.trim(),
            email: values.email.trim(),
            gstin: values.gstin.trim().toUpperCase(),
            address: values.address.trim(),
            defaultPaymentTermsDays: trimmedTerms !== '' ? Number(trimmedTerms) : undefined,
            ...openingBalanceFields(values.openingBalance ?? '', values.openingBalanceDate ?? ''),
        };
        onSave(supplier ? { ...cleaned, id: supplier.id } : cleaned);
    };

    return (
        <Modal onClose={onClose} size="md" ariaLabel={supplier ? 'Edit Supplier' : 'Add New Supplier'}>
            <ModalHeader title={supplier ? 'Edit Supplier' : 'Add New Supplier'} onClose={onClose} />
                <form onSubmit={handleSubmit(onValid)} className="p-6 space-y-4" noValidate>
                    <FormField label="Company Name" required error={errors.name?.message}>
                        <FormInput type="text" placeholder="Company Name" {...register('name')} className="form-input" />
                    </FormField>
                    <FormField label="Contact Person" required error={errors.contactPerson?.message}>
                        <FormInput type="text" placeholder="Contact Person" {...register('contactPerson')} className="form-input" />
                    </FormField>
                    <div className="grid grid-cols-2 gap-4">
                        <FormField label="Phone" required error={errors.phone?.message}>
                            <FormInput type="tel" placeholder="Mobile or landline with STD code" {...register('phone')} className="form-input" />
                        </FormField>
                        <FormField label="Email" error={errors.email?.message}>
                            <FormInput type="email" placeholder="Email" {...register('email')} className="form-input" />
                        </FormField>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                        <FormField label="GSTIN" error={errors.gstin?.message}>
                            <FormInput type="text" placeholder="GSTIN (Optional)" {...register('gstin')} className="form-input uppercase" maxLength={15} />
                        </FormField>
                        <FormField label="Default Payment Terms (Days)" error={errors.defaultPaymentTermsDays?.message}>
                            <FormInput type="number" min="0" step="1" placeholder="e.g. 30 (0 = due on receipt)" {...register('defaultPaymentTermsDays')} className="form-input" />
                        </FormField>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                        <FormField label="Opening Payable (₹)" error={errors.openingBalance?.message}>
                            <FormInput type="number" step="0.01" placeholder="0 (positive = payable)" {...register('openingBalance')} className="form-input" />
                        </FormField>
                        <FormField label="Opening Balance Date" error={errors.openingBalanceDate?.message}>
                            <FormInput type="date" {...register('openingBalanceDate')} className="form-input" />
                        </FormField>
                    </div>
                    <FormField label="Address" error={errors.address?.message}>
                        <FormTextarea placeholder="Address" {...register('address')} className="form-input" rows={3} />
                    </FormField>

                    <ModalFooter>
                        <div className="flex gap-3 ml-auto">
                            <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
                            <button type="submit" className="btn-primary">Save Supplier</button>
                        </div>
                    </ModalFooter>
                </form>
        </Modal>
    );
};

export const SuppliersView: React.FC<{ onNavigate?: (page: Page) => void }> = ({ onNavigate }) => {
    const { suppliers, addSupplier, updateSupplier, deleteSupplier } = useMasterData();
    const { purchases, paymentVouchers } = useAppData();
    const { defaultFirm } = useConfig();
    const { userRole } = useAuth();
    const [isFormOpen, setFormOpen] = useState(false);
    const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);
    const [selectedSupplier, setSelectedSupplier] = useState<Supplier | null>(null);
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';

    const summariesBySupplier = useMemo(() => {
        const map = new Map<string, ReturnType<typeof computeSupplierSummary>>();
        for (const s of suppliers) {
            map.set(s.id, computeSupplierSummary(s.id, purchases, paymentVouchers, null, s.openingBalance));
        }
        return map;
    }, [suppliers, purchases, paymentVouchers]);
    const [supplierToDelete, setSupplierToDelete] = useState<Supplier | null>(null);

    const handleSave = (data: Omit<Supplier, 'id'> | Supplier) => {
        if ('id' in data) {
            updateSupplier(data);
        } else {
            addSupplier(data);
        }
        setFormOpen(false);
        setEditingSupplier(null);
    };

    return (
        <div className="card-section-padded space-y-6">
            <div className="flex justify-between items-center">
                 <h3 className="text-lg font-bold text-text-primary flex items-center gap-2">
                    <IconTruck className="text-brand-red" /> 
                    Supplier Management
                </h3>
                <button onClick={() => { setEditingSupplier(null); setFormOpen(true); }} className="btn-primary">
                    <IconPlus className="h-4 w-4" /> Add Supplier
                </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {suppliers.length > 0 ? suppliers.map(supplier => {
                    const summary = summariesBySupplier.get(supplier.id);
                    const payable = summary?.totalPayable ?? 0;
                    const purchased = summary?.totalPurchased ?? 0;
                    return (
                    <div
                        key={supplier.id}
                        onClick={() => setSelectedSupplier(supplier)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={e => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setSelectedSupplier(supplier);
                            }
                        }}
                        className="card card-interactive p-5 hover:shadow-md transition-all cursor-pointer group"
                    >
                        <div className="flex justify-between items-start mb-2">
                            <h3 className="text-lg font-bold text-text-primary group-hover:text-brand-red transition-colors">{supplier.name}</h3>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    onClick={e => { e.stopPropagation(); setEditingSupplier(supplier); setFormOpen(true); }}
                                    className="btn-link text-sm"
                                >
                                    Edit
                                </button>
                                <button
                                    type="button"
                                    onClick={e => { e.stopPropagation(); setSupplierToDelete(supplier); }}
                                    className="btn-icon text-red-500 hover:text-red-700"
                                    aria-label={`Delete ${supplier.name}`}
                                >
                                    <IconTrash className="h-4 w-4" />
                                </button>
                            </div>
                        </div>
                        <p className="text-sm text-text-secondary mb-3">{supplier.contactPerson}</p>
                        <div className="space-y-1 text-sm text-text-muted">
                            <p className="flex items-center gap-2">📞 {supplier.phone || '—'}</p>
                            {supplier.email && <p className="flex items-center gap-2">✉️ {supplier.email}</p>}
                            {supplier.gstin && <p className="flex items-center gap-2">🏢 {supplier.gstin}</p>}
                            {supplier.address && <p className="flex items-center gap-2">📍 {supplier.address}</p>}
                        </div>
                        <div className="flex justify-between items-end mt-4 pt-3 border-t border-border-color/50 text-sm">
                            <div>
                                <p className="text-xs text-text-muted">Total Purchased</p>
                                <p className="font-semibold text-text-primary">
                                    {currencySymbol}{purchased.toLocaleString('en-IN')}
                                </p>
                            </div>
                            <div className="text-right">
                                <p className="text-xs text-text-muted">Payable Balance</p>
                                <p className={`font-semibold ${payable > 0 ? 'text-red-500' : 'text-green-600'}`}>
                                    {currencySymbol}{payable.toLocaleString('en-IN')}
                                </p>
                            </div>
                        </div>
                        {supplier.openingBalance !== undefined && supplier.openingBalance !== 0 && (
                            <div className="mt-4 pt-3 border-t border-border-color/60 flex justify-between items-center text-xs">
                                <span className="text-text-muted">
                                    Opening {supplier.openingBalance > 0 ? 'Payable' : 'Advance'}
                                    {supplier.openingBalanceDate ? ` (${new Date(supplier.openingBalanceDate).toLocaleDateString()})` : ''}
                                </span>
                                <span className={`font-bold font-mono ${supplier.openingBalance > 0 ? 'text-negative' : 'text-positive'}`}>
                                    {currencySymbol}{Math.abs(supplier.openingBalance).toLocaleString('en-IN')}
                                </span>
                            </div>
                        )}
                    </div>
                    );
                }) : (
                    <div className="col-span-full">
                        <EmptyState
                            icon={<IconTruck />}
                            title="No Suppliers Found"
                            message="Manage your distributors and vendors here, or import them from Excel, CSV, or Tally XML."
                            action={{ label: "Add Supplier", onClick: () => setFormOpen(true) }}
                            secondaryAction={userRole === 'admin' && onNavigate ? {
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

            {isFormOpen && <SupplierForm supplier={editingSupplier} onSave={handleSave} onClose={() => setFormOpen(false)} />}
            {selectedSupplier && (
                <SupplierDetailModal
                    supplier={selectedSupplier}
                    purchases={purchases}
                    paymentVouchers={paymentVouchers}
                    onClose={() => setSelectedSupplier(null)}
                />
            )}
            {supplierToDelete && (
                <ConfirmationModal
                    title="Delete Supplier"
                    message={`Are you sure you want to delete ${supplierToDelete.name}? This cannot be undone.`}
                    confirmText="Delete"
                    onConfirm={() => {
                        deleteSupplier(supplierToDelete.id);
                        setSupplierToDelete(null);
                    }}
                    onCancel={() => setSupplierToDelete(null)}
                />
            )}
        </div>
    );
};
