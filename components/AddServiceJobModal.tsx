import React, { useState, useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { PaymentMethod, ServiceJob } from '../types.ts';
import { IconShieldCheck } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect, FormTextarea } from './FormField.tsx';
import { StandbyCheckoutInput, useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { buildCustomerIndex, searchCustomers } from '../utils/customerLookup.ts';
import { serviceJobFormSchema, ServiceJobFormValues } from '../utils/formSchemas.ts';
import { formatWarrantyVehicleDetails, getWarrantyStatus, WarrantyStatus } from '../utils/warrantyLookup.ts';
import { getAvailableStandbyBatteries } from '../utils/standbyPool.ts';
import { useAsyncAction } from '../hooks/useAsyncAction.ts';

interface AddServiceJobModalProps {
    onClose: () => void;
    onAdd: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>, standbyCheckout?: StandbyCheckoutInput) => Promise<ServiceJob | null>;
}

export const AddServiceJobModal: React.FC<AddServiceJobModalProps> = ({ onClose, onAdd }) => {
    const { busy, run } = useAsyncAction();
    const { transactions, warrantyLogs, standbyBatteries, serviceJobs } = useAppData();
    const { defaultFirm } = useConfig();
    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const { customers, ensureCustomer } = useMasterData();
    const { t, subtitle } = useTerminology();
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<any[]>([]);
    const [showDropdown, setShowDropdown] = useState(false);
    const [warrantyAlert, setWarrantyAlert] = useState<{
        phase: WarrantyStatus['phase'];
        className: string;
        message: string;
    } | null>(null);

    const defaultEstDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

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
            estimatedCompletionDate: defaultEstDate,
            assignedTo: '',
            priority: 'Medium',
            isWarrantyClaim: false,
            warrantyCompany: '',
            warrantyLogId: '',
        },
    });

    const isWarrantyClaim = watch('isWarrantyClaim');
    const customerIndex = useMemo(() => buildCustomerIndex(transactions, customers), [transactions, customers]);

    const [selectedStandbyId, setSelectedStandbyId] = useState('');
    const [standbyDeposit, setStandbyDeposit] = useState('0');
    const [standbyDailyRate, setStandbyDailyRate] = useState('0');
    const [standbyPaymentMethod, setStandbyPaymentMethod] = useState<PaymentMethod>('Cash');
    const [standbyExpectedReturn, setStandbyExpectedReturn] = useState(defaultEstDate);

    const availableStandbyUnits = useMemo(
        () => getAvailableStandbyBatteries(standbyBatteries, serviceJobs),
        [standbyBatteries, serviceJobs]
    );

    const handleStandbySelect = (unitId: string) => {
        setSelectedStandbyId(unitId);
        const unit = availableStandbyUnits.find(u => u.id === unitId);
        if (unit) {
            setStandbyDeposit(String(unit.defaultDeposit));
            setStandbyDailyRate(String(unit.defaultDailyRentalRate));
            setStandbyExpectedReturn(getValues('estimatedCompletionDate') || defaultEstDate);
        } else {
            setStandbyDeposit('0');
            setStandbyDailyRate('0');
        }
    };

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
            setValue('customerPhone', w.customerPhone || '', { shouldValidate: true, shouldDirty: true });
            setValue('vehicleDetails', formatWarrantyVehicleDetails(w, transactions));
            setValue('issueDescription', `Issue with ${w.productName} (SN: ${w.serialNumber})`, { shouldValidate: true, shouldDirty: true });
            setValue('isWarrantyClaim', true);
            setValue('warrantyCompany', w.productName ? w.productName.split(' ')[0] : ''); // Guess brand from name
            setValue('warrantyLogId', w.id);

            // Check warranty status using IST-safe local calendar-day comparison
            const status = getWarrantyStatus(w);
            const guaranteeEnd = new Date(w.guaranteeEndDate);
            const warrantyEnd = new Date(w.warrantyEndDate);
            if (status.phase === 'replaced' || w.claimStatus === 'Voided') {
                setWarrantyAlert({
                    phase: status.phase,
                    className: status.className,
                    message: status.phase === 'replaced'
                        ? `⚠️ Already replaced under warranty${w.replacedBySerialNumber ? ` by SN ${w.replacedBySerialNumber}` : ''}`
                        : '❌ Warranty Voided',
                });
            } else if (status.phase === 'guarantee') {
                setWarrantyAlert({
                    phase: status.phase,
                    className: status.className,
                    message: `✅ In Guarantee (Free Replacement) until ${guaranteeEnd.toLocaleDateString()}`,
                });
            } else if (status.phase === 'warranty') {
                setWarrantyAlert({
                    phase: status.phase,
                    className: status.className,
                    message: `⚠️ In ${t('proRataWarrantyStatus')} until ${warrantyEnd.toLocaleDateString()} — ${subtitle('proRataWarrantyStatus')}`,
                });
            } else {
                setWarrantyAlert({
                    phase: status.phase,
                    className: status.className,
                    message: `❌ Warranty Expired on ${warrantyEnd.toLocaleDateString()}`,
                });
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
            setValue('warrantyLogId', '');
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

    const onValid = (values: ServiceJobFormValues) => run(async () => {
        const trimmedCompany = values.warrantyCompany.trim();
        const warrantyLogId = values.warrantyLogId || '';
        const linkedLog = warrantyLogs.find(w => w.id === warrantyLogId);
        const customerName = values.customerName.trim();
        const customerPhone = values.customerPhone.trim();
        const customerId = values.customerId || ensureCustomer({ name: customerName, phone: customerPhone });
        const warrantyClaim: ServiceJob['warrantyClaim'] = values.isWarrantyClaim
            ? {
                isClaim: true,
                ...(warrantyLogId ? { warrantyLogId } : {}),
                ...(linkedLog?.claimStatus === 'Active' && linkedLog.activeClaimId ? { claimId: linkedLog.activeClaimId } : {}),
                ...(trimmedCompany ? { companyName: trimmedCompany } : {}),
            }
            : undefined;

        const jobData: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'> = {
            ...(customerId ? { customerId } : {}),
            customerName,
            customerPhone,
            vehicleDetails: values.vehicleDetails.trim(),
            issueDescription: values.issueDescription.trim(),
            estimatedCompletionDate: values.estimatedCompletionDate,
            assignedTo: values.assignedTo.trim(),
            priority: values.priority,
            ...(warrantyClaim ? { warrantyClaim } : {}),
        };

        const standbyCheckout: StandbyCheckoutInput | undefined = selectedStandbyId
            ? {
                standbyBatteryId: selectedStandbyId,
                expectedReturnDate: standbyExpectedReturn || values.estimatedCompletionDate || defaultEstDate,
                depositAmount: Math.max(0, Number(standbyDeposit) || 0),
                depositPaymentMethod: standbyPaymentMethod,
                dailyRentalRate: Math.max(0, Number(standbyDailyRate) || 0),
            }
            : undefined;

        const created = await onAdd(jobData, standbyCheckout);
        if (created) {
            onClose();
        }
    });

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel="Add New Service Job"
            isDirty={isDirty || Boolean(selectedStandbyId)}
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
                    <div className={`mt-3 p-3 rounded-lg text-sm font-bold flex items-center gap-2 ${warrantyAlert.className}`}>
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

                    <div className="md:col-span-2 border-t border-border-color pt-3 mt-2 space-y-3">
                        <FormField
                            label="Standby Battery (Loaner Pool)"
                            labelClassName="text-blue-600 dark:text-blue-400 font-semibold"
                            hint={availableStandbyUnits.length === 0 ? 'No available standby units in the pool. Add units in the Standby Pool tab to issue loaners.' : undefined}
                        >
                            <FormSelect value={selectedStandbyId} onChange={e => handleStandbySelect(e.target.value)} className="form-input">
                                <option value="">No standby battery issued</option>
                                {availableStandbyUnits.map(unit => (
                                    <option key={unit.id} value={unit.id}>
                                        {unit.serialNumber} — {unit.label} ({unit.capacity}) · Deposit {currency}{unit.defaultDeposit}
                                    </option>
                                ))}
                            </FormSelect>
                        </FormField>
                        {selectedStandbyId && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg bg-status-blue-bg border border-status-blue-text/20">
                                <FormField label={`Refundable Deposit (${currency})`}>
                                    <FormInput type="number" min="0" step="1" value={standbyDeposit} onChange={e => setStandbyDeposit(e.target.value)} className="form-input" />
                                </FormField>
                                <FormField label="Deposit Payment Method">
                                    <FormSelect value={standbyPaymentMethod} onChange={e => setStandbyPaymentMethod(e.target.value as PaymentMethod)} className="form-input">
                                        <option value="Cash">Cash</option>
                                        <option value="UPI">UPI</option>
                                        <option value="Card">Card</option>
                                        <option value="Bank Transfer">Bank Transfer</option>
                                    </FormSelect>
                                </FormField>
                                <FormField label={`Daily Rental Rate (${currency}/day)`}>
                                    <FormInput type="number" min="0" step="1" value={standbyDailyRate} onChange={e => setStandbyDailyRate(e.target.value)} className="form-input" />
                                </FormField>
                                <FormField label="Expected Return Date">
                                    <FormInput type="date" value={standbyExpectedReturn} onChange={e => setStandbyExpectedReturn(e.target.value)} className="form-input" />
                                </FormField>
                            </div>
                        )}
                    </div>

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
                        <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Adding...' : 'Add Job'}</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
