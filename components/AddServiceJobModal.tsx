import React, { useState, useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { ServiceJob } from '../types.ts';
import { IconShieldCheck } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect, FormTextarea } from './FormField.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { buildCustomerIndex, searchCustomers } from '../utils/customerLookup.ts';
import { serviceJobFormSchema, ServiceJobFormValues } from '../utils/formSchemas.ts';

interface AddServiceJobModalProps {
    onClose: () => void;
    onAdd: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>) => void;
}

export const AddServiceJobModal: React.FC<AddServiceJobModalProps> = ({ onClose, onAdd }) => {
    const { transactions, warrantyLogs } = useAppData();
    const { customers, ensureCustomer } = useMasterData();
    const { t, subtitle } = useTerminology();
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<any[]>([]);
    const [showDropdown, setShowDropdown] = useState(false);
    const [warrantyAlert, setWarrantyAlert] = useState<{ type: 'valid' | 'expired' | 'info'; message: string } | null>(null);

    const {
        register,
        handleSubmit,
        watch,
        setValue,
        getValues,
        formState: { errors, isDirty },
    } = useForm<ServiceJobFormValues>({
        resolver: zodResolver(serviceJobFormSchema),
        mode: 'onBlur',
        defaultValues: {
            customerId: '',
            customerName: '',
            customerPhone: '',
            vehicleDetails: '',
            issueDescription: '',
            estimatedCompletionDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
            assignedTo: '',
            priority: 'Medium',
            loanerItemDetails: '',
            loanerStatus: 'Given',
            isWarrantyClaim: false,
            warrantyCompany: '',
        },
    });

    const isWarrantyClaim = watch('isWarrantyClaim');
    const customerIndex = useMemo(() => buildCustomerIndex(transactions, customers), [transactions, customers]);

    // Auto-search effect
    useEffect(() => {
        if (!searchQuery.trim()) {
            setSearchResults([]);
            setShowDropdown(false);
            return;
        }

        const query = searchQuery.toLowerCase();

        const matchedWarranties = warrantyLogs.filter(w =>
            w.serialNumber.toLowerCase().includes(query)
        ).map(w => ({ type: 'warranty' as const, data: w, label: `${w.serialNumber} - ${w.productName}` }));

        const matchedCustomers = searchCustomers(customerIndex, searchQuery).map(c => ({
            type: 'customer' as const,
            key: c.id || `${c.name}|${c.phone}`,
            data: c,
            label: c.phone ? `${c.name} (${c.phone})` : c.name,
        }));

        setSearchResults([...matchedWarranties, ...matchedCustomers]);
        setShowDropdown(true);
    }, [searchQuery, warrantyLogs, customerIndex]);

    const handleSelectResult = (result: any) => {
        if (result.type === 'warranty') {
            const w = result.data;
            setValue('customerId', w.customerId ?? '');
            setValue('customerName', w.customerName, { shouldValidate: true, shouldDirty: true });
            setValue('customerPhone', w.customerPhone, { shouldValidate: true, shouldDirty: true });
            setValue('vehicleDetails', '');
            setValue('issueDescription', `Issue with ${w.productName} (SN: ${w.serialNumber})`, { shouldValidate: true, shouldDirty: true });
            setValue('isWarrantyClaim', true);
            setValue('warrantyCompany', w.productName.split(' ')[0]);

            const now = new Date();
            const guaranteeEnd = new Date(w.guaranteeEndDate);
            const warrantyEnd = new Date(w.warrantyEndDate);

            if (now <= guaranteeEnd) {
                setWarrantyAlert({ type: 'valid', message: `✅ In Guarantee (Free Replacement) until ${guaranteeEnd.toLocaleDateString()}` });
            } else if (now <= warrantyEnd) {
                setWarrantyAlert({ type: 'valid', message: `⚠️ In ${t('proRataWarrantyStatus')} until ${warrantyEnd.toLocaleDateString()} — ${subtitle('proRataWarrantyStatus')}` });
            } else {
                setWarrantyAlert({ type: 'expired', message: `❌ Warranty Expired on ${warrantyEnd.toLocaleDateString()}` });
            }
        } else if (result.type === 'customer') {
            const t = result.data;
            setValue('customerId', t.id ?? '');
            setValue('customerName', t.name ?? t.customerName, { shouldValidate: true, shouldDirty: true });
            setValue('customerPhone', t.phone ?? t.customerPhone ?? '', { shouldValidate: true, shouldDirty: true });
            setValue(
                'vehicleDetails',
                `${t.saleCategory ? `[${t.saleCategory}] ` : ''}${t.vehicleModel || ''} ${t.vehicleNo || t.vehicleNumber || ''}`.trim()
            );
            setWarrantyAlert(null);
        }
        setShowDropdown(false);
        setSearchQuery('');
    };

    // Editing the number means a different customer, unless we are filling in a
    // number for a selected customer who had none on file.
    const handlePhoneChange = () => {
        const linked = customers.find(c => c.id === getValues('customerId'));
        if (linked?.phone) setValue('customerId', '');
    };

    const onValid = (values: ServiceJobFormValues) => {
        const jobData: any = {
            customerName: values.customerName.trim(),
            customerPhone: values.customerPhone.trim(),
            vehicleDetails: values.vehicleDetails.trim(),
            issueDescription: values.issueDescription.trim(),
            estimatedCompletionDate: values.estimatedCompletionDate,
            assignedTo: values.assignedTo.trim(),
            priority: values.priority,
            loanerItemDetails: values.loanerItemDetails.trim(),
            loanerStatus: values.loanerStatus,
        };
        const customerId = values.customerId || ensureCustomer({ name: jobData.customerName, phone: jobData.customerPhone });
        if (customerId) jobData.customerId = customerId;
        if (!jobData.loanerItemDetails) {
            delete jobData.loanerStatus;
        }
        if (values.isWarrantyClaim) {
            jobData.warrantyClaim = {
                isClaim: true,
                companyName: values.warrantyCompany.trim(),
                status: 'Sent to Company',
            };
        }

        onAdd(jobData);
        onClose();
    };

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel="Add New Service Job"
            isDirty={isDirty}
            dirtyTitle="Discard Service Job?"
            dirtyMessage="You have entered service job details. Closing will discard them."
        >
            <ModalHeader title="Add New Service Job" onClose={onClose} />

            <div className="p-6 pb-0 relative">
                <div className="relative">
                    <FormField
                        label="Smart Lookup"
                        labelClassName="text-xs font-bold text-brand-red uppercase tracking-wide"
                    >
                        <FormInput
                            type="text"
                            placeholder="🔍 Search Serial Number, Customer Name or Phone..."
                            value={searchQuery}
                            onChange={e => setSearchQuery(e.target.value)}
                            className="form-input border-brand-red/30 focus:border-brand-red"
                            autoComplete="off"
                        />
                    </FormField>
                    {showDropdown && searchResults.length > 0 && (
                        <ul className="absolute z-20 w-full bg-bg-secondary border border-border-color rounded-b-lg shadow-xl max-h-48 overflow-y-auto mt-1">
                            {searchResults.map((res, idx) => (
                                <li key={idx} onMouseDown={() => handleSelectResult(res)} className="p-3 hover:bg-bg-tertiary cursor-pointer border-b border-border-color last:border-0">
                                    <p className="font-bold text-sm text-text-primary">{res.label}</p>
                                    <p className="text-xs text-text-muted capitalize">{res.type} Record</p>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
                {warrantyAlert && (
                    <div className={`mt-3 p-3 rounded-lg text-sm font-bold flex items-center gap-2 ${warrantyAlert.type === 'expired' ? 'bg-status-red-bg text-status-red-text' : 'bg-status-green-bg text-status-green-text'}`}>
                        <IconShieldCheck className="h-5 w-5" />
                        {warrantyAlert.message}
                    </div>
                )}
            </div>

            <form onSubmit={handleSubmit(onValid)} className="p-6" noValidate>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <FormField label="Customer Name" required error={errors.customerName?.message}>
                        <FormInput type="text" {...register('customerName', { onChange: () => setValue('customerId', '') })} className="form-input" />
                    </FormField>
                    <FormField label="Customer Phone" required error={errors.customerPhone?.message}>
                        <FormInput type="tel" {...register('customerPhone', { onChange: handlePhoneChange })} placeholder="10-digit mobile" maxLength={10} className="form-input" />
                    </FormField>
                    <FormField label="Vehicle Details" className="md:col-span-2" error={errors.vehicleDetails?.message}>
                        <FormInput type="text" {...register('vehicleDetails')} placeholder="e.g., Maruti Swift (DL-5C-1234)" className="form-input" />
                    </FormField>
                    <FormField label="Issue Description" required className="md:col-span-2" error={errors.issueDescription?.message}>
                        <FormTextarea {...register('issueDescription')} rows={3} className="form-input" />
                    </FormField>
                    <FormField label="Est. Completion Date" error={errors.estimatedCompletionDate?.message}>
                        <FormInput type="date" {...register('estimatedCompletionDate')} className="form-input" />
                    </FormField>
                    <FormField label="Priority" error={errors.priority?.message}>
                        <FormSelect {...register('priority')} className="form-input">
                            <option value="Low">Low</option>
                            <option value="Medium">Medium</option>
                            <option value="High">High</option>
                        </FormSelect>
                    </FormField>
                    <FormField label="Assigned To" className="md:col-span-2" error={errors.assignedTo?.message}>
                        <FormInput type="text" {...register('assignedTo')} className="form-input" />
                    </FormField>

                    <FormField
                        label="Standby Battery (Loaner)"
                        className="md:col-span-2 border-t border-border-color pt-2 mt-2"
                        labelClassName="text-blue-500 font-semibold"
                        error={errors.loanerItemDetails?.message}
                    >
                        <FormInput type="text" {...register('loanerItemDetails')} placeholder="e.g. Exide 100Ah (Old) - S/N 123" className="form-input" />
                    </FormField>

                    <div className="form-group md:col-span-2 pt-2">
                        <div className="flex items-center gap-2">
                            <input type="checkbox" id="isWarrantyClaim" {...register('isWarrantyClaim')} className="h-4 w-4" />
                            <label htmlFor="isWarrantyClaim" className="text-brand-red font-semibold cursor-pointer">{t('companyWarrantyClaimRma')}</label>
                        </div>
                        <p className="text-xs text-text-muted mt-1">{subtitle('companyWarrantyClaimRma')}</p>
                        {isWarrantyClaim && (
                            <input
                                type="text"
                                {...register('warrantyCompany')}
                                placeholder="Company Name (e.g. Exide, Amaron)"
                                aria-label="Warranty Company Name"
                                className="mt-2 form-input"
                            />
                        )}
                    </div>
                </div>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} />
                        <button type="submit" className="btn-primary">Add Job</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
