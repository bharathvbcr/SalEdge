





import React, { useState, useEffect, useMemo } from 'react';
import { PaymentMethod, ServiceJob } from '../types.ts';
import { IconShieldCheck } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { StandbyCheckoutInput, useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { buildCustomerIndex, searchCustomers } from '../utils/customerLookup.ts';
import { formatWarrantyVehicleDetails, getWarrantyStatus, WarrantyStatus } from '../utils/warrantyLookup.ts';
import { getAvailableStandbyBatteries } from '../utils/standbyPool.ts';

interface AddServiceJobModalProps {
    onClose: () => void;
    onAdd: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>, standbyCheckout?: StandbyCheckoutInput) => ServiceJob | null;
}

export const AddServiceJobModal: React.FC<AddServiceJobModalProps> = ({ onClose, onAdd }) => {
    const { transactions, warrantyLogs, standbyBatteries, serviceJobs } = useAppData();
    const { defaultFirm } = useConfig();
    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const { addToast } = useToast();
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

    const [formData, setFormData] = useState({
        customerName: '',
        customerPhone: '',
        vehicleDetails: '',
        issueDescription: '',
        estimatedCompletionDate: defaultEstDate,
        assignedTo: '',
        priority: 'Medium' as 'Low' | 'Medium' | 'High',
        isWarrantyClaim: false,
        warrantyCompany: '',
        warrantyLogId: '',
    });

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
            setStandbyExpectedReturn(formData.estimatedCompletionDate || defaultEstDate);
        } else {
            setStandbyDeposit('0');
            setStandbyDailyRate('0');
        }
    };

    const customerIndex = useMemo(() => buildCustomerIndex(transactions), [transactions]);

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
            key: `${c.name}|${c.phone}`,
            data: c,
            label: `${c.name} (${c.phone})`,
        }));

        setSearchResults([...matchedWarranties, ...matchedCustomers]);
        setShowDropdown(true);
    }, [searchQuery, warrantyLogs, customerIndex]);

    const handleSelectResult = (result: any) => {
        if (result.type === 'warranty') {
            const w = result.data;
            setFormData(prev => ({
                ...prev,
                customerName: w.customerName,
                customerPhone: w.customerPhone || '',
                vehicleDetails: formatWarrantyVehicleDetails(w, transactions),
                issueDescription: `Issue with ${w.productName} (SN: ${w.serialNumber})`,
                isWarrantyClaim: true,
                warrantyCompany: w.productName ? w.productName.split(' ')[0] : '', // Guess brand from name
                warrantyLogId: w.id,
            }));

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
            setFormData(prev => ({
                ...prev,
                customerName: t.name ?? t.customerName,
                customerPhone: t.phone ?? t.customerPhone ?? '',
                vehicleDetails: `${t.saleCategory ? `[${t.saleCategory}] ` : ''}${t.vehicleModel || ''} ${t.vehicleNo || t.vehicleNumber || ''}`.trim(),
                warrantyLogId: '',
            }));
            setWarrantyAlert(null);
        }
        setShowDropdown(false);
        setSearchQuery('');
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        setFormData(prev => ({ ...prev, [name]: value }));
    };

    const handleCheckboxChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const { name, checked } = e.target;
        setFormData(prev => ({ ...prev, [name]: checked }));
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (!formData.customerName || !formData.customerPhone || !formData.issueDescription) {
            addToast('Please fill all required fields.', 'warning');
            return;
        }

        const {
            isWarrantyClaim,
            warrantyCompany,
            warrantyLogId,
            ...baseFields
        } = formData;

        const trimmedCompany = warrantyCompany.trim();
        const linkedLog = warrantyLogs.find(w => w.id === warrantyLogId);
        const warrantyClaim: ServiceJob['warrantyClaim'] = isWarrantyClaim
            ? {
                isClaim: true,
                ...(warrantyLogId ? { warrantyLogId } : {}),
                ...(linkedLog?.claimStatus === 'Active' && linkedLog.activeClaimId ? { claimId: linkedLog.activeClaimId } : {}),
                ...(trimmedCompany ? { companyName: trimmedCompany } : {}),
            }
            : undefined;

        const jobData: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'> = {
            ...baseFields,
            ...(warrantyClaim ? { warrantyClaim } : {}),
        };

        const standbyCheckout: StandbyCheckoutInput | undefined = selectedStandbyId
            ? {
                standbyBatteryId: selectedStandbyId,
                expectedReturnDate: standbyExpectedReturn || formData.estimatedCompletionDate || defaultEstDate,
                depositAmount: Math.max(0, Number(standbyDeposit) || 0),
                depositPaymentMethod: standbyPaymentMethod,
                dailyRentalRate: Math.max(0, Number(standbyDailyRate) || 0),
            }
            : undefined;

        const created = onAdd(jobData, standbyCheckout);
        if (created) {
            onClose();
        }
    };

    return (
        <Modal onClose={onClose} size="lg" ariaLabel="Add New Service Job">
            <ModalHeader title="Add New Service Job" onClose={onClose} />
                
                <div className="p-6 pb-0 relative">
                    <div className="relative">
                        <label className="text-xs font-bold text-brand-red uppercase tracking-wide mb-1 block">Smart Lookup</label>
                        <input 
                            type="text" 
                            placeholder="🔍 Search Serial Number, Customer Name or Phone..." 
                            value={searchQuery}
                            onChange={e => setSearchQuery(e.target.value)}
                            className="form-input border-brand-red/30 focus:border-brand-red"
                        />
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

                <form onSubmit={handleSubmit} className="p-6">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                         <div className="form-group"><label>Customer Name</label><input type="text" name="customerName" value={formData.customerName} onChange={handleInputChange} required /></div>
                         <div className="form-group"><label>Customer Phone</label><input type="tel" name="customerPhone" value={formData.customerPhone} onChange={handleInputChange} required /></div>
                         <div className="form-group md:col-span-2"><label>Vehicle Details</label><input type="text" name="vehicleDetails" value={formData.vehicleDetails} onChange={handleInputChange} placeholder="e.g., Maruti Swift (DL-5C-1234)" /></div>
                         <div className="form-group md:col-span-2"><label>Issue Description</label><textarea name="issueDescription" value={formData.issueDescription} onChange={handleInputChange} required rows={3}></textarea></div>
                         <div className="form-group"><label>Est. Completion Date</label><input type="date" name="estimatedCompletionDate" value={formData.estimatedCompletionDate} onChange={handleInputChange} /></div>
                         <div className="form-group">
                             <label>Priority</label>
                             <select name="priority" value={formData.priority} onChange={handleInputChange}>
                                 <option value="Low">Low</option>
                                 <option value="Medium">Medium</option>
                                 <option value="High">High</option>
                             </select>
                         </div>
                         <div className="form-group md:col-span-2"><label>Assigned To</label><input type="text" name="assignedTo" value={formData.assignedTo} onChange={handleInputChange} /></div>
                         
                         <div className="form-group md:col-span-2 border-t border-border-color pt-3 mt-2 space-y-3">
                             <label className="text-blue-600 dark:text-blue-400 font-semibold">Standby Battery (Loaner Pool)</label>
                             <select
                                 name="standbyBatteryId"
                                 value={selectedStandbyId}
                                 onChange={e => handleStandbySelect(e.target.value)}
                             >
                                 <option value="">No standby battery issued</option>
                                 {availableStandbyUnits.map(unit => (
                                     <option key={unit.id} value={unit.id}>
                                         {unit.serialNumber} — {unit.label} ({unit.capacity}) · Deposit {currency}{unit.defaultDeposit}
                                     </option>
                                 ))}
                             </select>
                             {availableStandbyUnits.length === 0 && (
                                 <p className="text-xs text-text-muted">
                                     No available standby units in the pool. Add units in the Standby Pool tab to issue loaners.
                                 </p>
                             )}
                             {selectedStandbyId && (
                                 <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg bg-status-blue-bg border border-status-blue-text/20">
                                     <div className="form-group mb-0">
                                         <label>Refundable Deposit ({currency})</label>
                                         <input
                                             type="number"
                                             min="0"
                                             step="1"
                                             value={standbyDeposit}
                                             onChange={e => setStandbyDeposit(e.target.value)}
                                         />
                                     </div>
                                     <div className="form-group mb-0">
                                         <label>Deposit Payment Method</label>
                                         <select
                                             value={standbyPaymentMethod}
                                             onChange={e => setStandbyPaymentMethod(e.target.value as PaymentMethod)}
                                         >
                                             <option value="Cash">Cash</option>
                                             <option value="UPI">UPI</option>
                                             <option value="Card">Card</option>
                                             <option value="Bank Transfer">Bank Transfer</option>
                                         </select>
                                     </div>
                                     <div className="form-group mb-0">
                                         <label>Daily Rental Rate ({currency}/day)</label>
                                         <input
                                             type="number"
                                             min="0"
                                             step="1"
                                             value={standbyDailyRate}
                                             onChange={e => setStandbyDailyRate(e.target.value)}
                                         />
                                     </div>
                                     <div className="form-group mb-0">
                                         <label>Expected Return Date</label>
                                         <input
                                             type="date"
                                             value={standbyExpectedReturn}
                                             onChange={e => setStandbyExpectedReturn(e.target.value)}
                                         />
                                     </div>
                                 </div>
                             )}
                         </div>

                         <div className="form-group md:col-span-2 pt-2">
                             <div className="flex items-center gap-2">
                                <input type="checkbox" id="isWarrantyClaim" name="isWarrantyClaim" checked={formData.isWarrantyClaim} onChange={handleCheckboxChange} className="h-4 w-4" />
                                <label htmlFor="isWarrantyClaim" className="text-brand-red font-semibold cursor-pointer">{t('companyWarrantyClaimRma')}</label>
                             </div>
                             <p className="text-xs text-text-muted mt-1">{subtitle('companyWarrantyClaimRma')}</p>
                             {formData.isWarrantyClaim && (
                                 <input type="text" name="warrantyCompany" value={formData.warrantyCompany} onChange={handleInputChange} placeholder="Company Name (e.g. Exide, Amaron)" className="mt-2" />
                             )}
                         </div>
                    </div>
                    <ModalFooter>
                        <div className="flex gap-3 ml-auto">
                            <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
                            <button type="submit" className="btn-primary">Add Job</button>
                        </div>
                    </ModalFooter>
                </form>
        </Modal>
    );
};