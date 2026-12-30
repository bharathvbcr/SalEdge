
import React, { useState } from 'react';
import { ServiceJob, ServiceJobStatus, WarrantyLog } from '../types.ts';
import { IconDownload } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { generateWarrantyClaimPdf } from '../utils/warrantyClaimPdf.ts';
import { hasChargeAmount } from '../utils/serviceJobGuards.ts';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { FormField } from './FormField.tsx';
import { ServiceJobValidationErrors, validateServiceJobEdit } from '../utils/serviceJobValidation.ts';

interface ServiceJobDetailModalProps {
    job: ServiceJob;
    onClose: () => void;
    onUpdate: (updatedJob: ServiceJob) => void;
    onPrintReceipt?: (job: ServiceJob) => void;
}

export const ServiceJobDetailModal: React.FC<ServiceJobDetailModalProps> = ({ job, onClose, onUpdate, onPrintReceipt }) => {
    const { defaultFirm, config } = useConfig();
    const { warrantyLogs, transactions } = useAppData();
    const [isEditing, setIsEditing] = useState(false);
    const [formData, setFormData] = useState<ServiceJob>(job);
    const [chargeAmountInput, setChargeAmountInput] = useState<string>(
        job.chargeAmount !== undefined && job.chargeAmount !== null ? String(job.chargeAmount) : ''
    );
    const [errors, setErrors] = useState<ServiceJobValidationErrors>({});

    const linkedWarranty = warrantyLogs.find(w => w.id === formData.warrantyClaim?.warrantyLogId);
    const linkedTransaction = formData.transactionId
        ? transactions.find(t => t.id === formData.transactionId)
        : undefined;
    const billingFirm = (formData.firmId ? config.firms.find(f => f.id === formData.firmId) : undefined) || defaultFirm;

    const clearFieldError = (field: keyof ServiceJobValidationErrors) => {
        setErrors(prev => {
            if (!prev[field]) return prev;
            const next = { ...prev };
            delete next[field];
            return next;
        });
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        setFormData(prev => ({ ...prev, [name]: value }));
        if (name === 'customerName' || name === 'customerPhone' || name === 'issueDescription') {
            clearFieldError(name);
        }
    };

    const handleChargeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setChargeAmountInput(e.target.value);
        clearFieldError('chargeAmount');
    };

    const handleClaimChange = (field: string, value: string | boolean) => {
        setFormData(prev => ({
            ...prev,
            warrantyClaim: {
                isClaim: prev.warrantyClaim?.isClaim ?? false,
                ...prev.warrantyClaim,
                [field]: value,
            },
        }));
    };

    const handleSave = () => {
        const validation = validateServiceJobEdit({
            customerName: formData.customerName,
            customerPhone: formData.customerPhone,
            issueDescription: formData.issueDescription,
            chargeAmount: chargeAmountInput,
        });

        if (!validation.valid) {
            setErrors(validation.errors);
            return;
        }

        const updatedJob: ServiceJob = {
            ...formData,
            customerName: formData.customerName.trim(),
            customerPhone: formData.customerPhone.trim(),
            issueDescription: formData.issueDescription.trim(),
            chargeAmount: validation.parsedChargeAmount,
        };

        setErrors({});
        setFormData(updatedJob);
        setChargeAmountInput(
            updatedJob.chargeAmount !== undefined && updatedJob.chargeAmount !== null
                ? String(updatedJob.chargeAmount)
                : ''
        );
        onUpdate(updatedJob);
        setIsEditing(false);
    };

    const handleGenerateClaimPdf = () => {
        const firm = config.firms.find(f => f.id === config.preferences.defaultFirmId) || config.firms[0];
        generateWarrantyClaimPdf(formData, linkedWarranty, firm);
        onUpdate({
            ...formData,
            warrantyClaim: {
                ...formData.warrantyClaim,
                isClaim: true,
                claimDocumentGeneratedAt: new Date().toISOString(),
            },
        });
    };

    const customerWarrantyLogs = warrantyLogs.filter(
        w => w.customerPhone === formData.customerPhone || w.customerName === formData.customerName
    );

    const renderField = (label: string, value: React.ReactNode) => (
        <div>
            <p className="text-xs font-semibold text-text-muted uppercase">{label}</p>
            <p className="text-text-primary">{value || 'N/A'}</p>
        </div>
    );

    return (
        <Modal onClose={onClose} size="lg" ariaLabel={`Job Details: ${job.id}`}>
            <ModalHeader title={`Job Details: ${job.id}`} onClose={onClose} />

                <div className="flex-1 overflow-y-auto p-6 space-y-4 max-h-[60vh]">
                    {isEditing ? (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <FormField label="Customer Name" required error={errors.customerName}>
                                <input
                                    type="text"
                                    name="customerName"
                                    value={formData.customerName}
                                    onChange={handleInputChange}
                                    className="form-input"
                                    placeholder="Customer Name"
                                    required
                                />
                            </FormField>
                            <FormField label="Customer Phone" required error={errors.customerPhone}>
                                <input
                                    type="tel"
                                    name="customerPhone"
                                    value={formData.customerPhone}
                                    onChange={handleInputChange}
                                    className="form-input"
                                    placeholder="Phone"
                                    required
                                />
                            </FormField>
                            <FormField label="Vehicle Details" className="md:col-span-2">
                                <input
                                    type="text"
                                    name="vehicleDetails"
                                    value={formData.vehicleDetails}
                                    onChange={handleInputChange}
                                    className="form-input"
                                    placeholder="Vehicle Details"
                                />
                            </FormField>
                            <FormField label="Issue Description" required error={errors.issueDescription} className="md:col-span-2">
                                <textarea
                                    name="issueDescription"
                                    value={formData.issueDescription}
                                    onChange={handleInputChange}
                                    className="form-input"
                                    rows={3}
                                    placeholder="Issue Description"
                                    required
                                />
                            </FormField>
                            <FormField label="Assigned To">
                                <input
                                    type="text"
                                    name="assignedTo"
                                    value={formData.assignedTo || ''}
                                    onChange={handleInputChange}
                                    className="form-input"
                                    placeholder="Assigned To"
                                />
                            </FormField>
                            <FormField label="Status">
                                <select
                                    name="status"
                                    value={formData.status}
                                    onChange={handleInputChange}
                                    className="form-input"
                                >
                                    {Object.values(ServiceJobStatus).map(s => <option key={s} value={s}>{s}</option>)}
                                </select>
                            </FormField>
                            <FormField label="Priority">
                                <select
                                    name="priority"
                                    value={formData.priority || 'Medium'}
                                    onChange={handleInputChange}
                                    className="form-input"
                                >
                                    <option value="Low">Low</option>
                                    <option value="Medium">Medium</option>
                                    <option value="High">High</option>
                                </select>
                            </FormField>
                            <FormField
                                label={`Charge Amount (${defaultFirm?.financials.currencySymbol || '₹'})`}
                                error={errors.chargeAmount}
                            >
                                <input
                                    type="number"
                                    name="chargeAmount"
                                    min="0"
                                    step="any"
                                    value={chargeAmountInput}
                                    onChange={handleChargeChange}
                                    className="form-input"
                                    placeholder="Charge Amount"
                                />
                            </FormField>
                            <div className="md:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-4 border-t border-border-color pt-3 mt-1">
                                <FormField label="Standby Battery (Loaner)">
                                    <input
                                        type="text"
                                        name="loanerItemDetails"
                                        value={formData.loanerItemDetails || ''}
                                        onChange={handleInputChange}
                                        className="form-input"
                                        placeholder="Loaner Details"
                                    />
                                </FormField>
                                <FormField label="Loaner Status">
                                    <select
                                        name="loanerStatus"
                                        value={formData.loanerStatus || 'Given'}
                                        onChange={handleInputChange}
                                        className="form-input"
                                    >
                                        <option value="Given">Given</option>
                                        <option value="Returned">Returned</option>
                                    </select>
                                </FormField>
                            </div>
                            <div className="md:col-span-2 border-t border-border-color pt-4 mt-1 space-y-3">
                                <label className="flex items-center gap-2 text-sm font-semibold">
                                    <input
                                        type="checkbox"
                                        checked={formData.warrantyClaim?.isClaim || false}
                                        onChange={e => handleClaimChange('isClaim', e.target.checked)}
                                    />
                                    Warranty / RMA Claim
                                </label>
                                {formData.warrantyClaim?.isClaim && (
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        <FormField label="Linked Warranty Record" className="md:col-span-2">
                                            <select
                                                value={formData.warrantyClaim?.warrantyLogId || ''}
                                                onChange={e => handleClaimChange('warrantyLogId', e.target.value)}
                                                className="form-input"
                                            >
                                                <option value="">Link warranty record...</option>
                                                {customerWarrantyLogs.map(w => (
                                                    <option key={w.id} value={w.id}>
                                                        {w.productName} — SN: {w.serialNumber} (sold {new Date(w.saleDate).toLocaleDateString()})
                                                    </option>
                                                ))}
                                            </select>
                                        </FormField>
                                        <FormField label="Company Name">
                                            <input
                                                type="text"
                                                placeholder="Company Name"
                                                value={formData.warrantyClaim?.companyName || ''}
                                                onChange={e => handleClaimChange('companyName', e.target.value)}
                                                className="form-input"
                                            />
                                        </FormField>
                                        <FormField label="Ticket Number">
                                            <input
                                                type="text"
                                                placeholder="Ticket Number"
                                                value={formData.warrantyClaim?.ticketNumber || ''}
                                                onChange={e => handleClaimChange('ticketNumber', e.target.value)}
                                                className="form-input"
                                            />
                                        </FormField>
                                        <FormField label="Sent Date">
                                            <input
                                                type="date"
                                                value={formData.warrantyClaim?.sentDate?.split('T')[0] || ''}
                                                onChange={e => handleClaimChange('sentDate', e.target.value ? new Date(e.target.value).toISOString() : '')}
                                                className="form-input"
                                            />
                                        </FormField>
                                        <FormField label="Company Remarks" className="md:col-span-2">
                                            <textarea
                                                placeholder="Company Remarks"
                                                value={formData.warrantyClaim?.companyRemarks || ''}
                                                onChange={e => handleClaimChange('companyRemarks', e.target.value)}
                                                className="form-input"
                                                rows={2}
                                            />
                                        </FormField>
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : (
                         <div className="grid grid-cols-2 gap-x-6 gap-y-4">
                            {renderField("Customer", `${formData.customerName} (${formData.customerPhone})`)}
                            {renderField("Status", formData.status)}
                            {renderField("Priority", formData.priority || 'Medium')}
                            {renderField("Vehicle", formData.vehicleDetails)}
                            {renderField("Received Date", new Date(formData.receivedDate).toLocaleString())}
                            {renderField("Assigned To", formData.assignedTo)}
                             {renderField("Est. Completion", formData.estimatedCompletionDate ? new Date(formData.estimatedCompletionDate).toLocaleDateString() : 'N/A')}
                            <div className="col-span-2">{renderField("Issue", formData.issueDescription)}</div>
                            {hasChargeAmount(formData.chargeAmount) && renderField("Charge Amount", `${billingFirm?.financials.currencySymbol || '₹'}${formData.chargeAmount.toFixed(2)}`)}
                            {formData.deliveredDate && renderField("Delivered Date", new Date(formData.deliveredDate).toLocaleString())}
                            {formData.firmId && renderField("Billing Firm", billingFirm?.shopDetails.name || formData.firmId)}
                            {(formData.paymentStatus || formData.paymentMethod) && renderField(
                                "Payment",
                                formData.paymentStatus === 'Due'
                                    ? 'Due (Udhaar)'
                                    : `${formData.paymentMethod || 'Paid'}${formData.paymentStatus ? ` (${formData.paymentStatus})` : ''}`
                            )}
                            {formData.transactionId && renderField("Linked Invoice", <span className="font-mono">{linkedTransaction?.invoiceNumber || formData.transactionId}</span>)}
                            {formData.loanerItemDetails && (
                                <div className="col-span-2 p-2 bg-blue-50 dark:bg-blue-900/20 rounded border border-blue-100 dark:border-blue-800">
                                    <p className="text-xs font-semibold text-blue-800 dark:text-blue-300 uppercase">Standby Battery</p>
                                    <div className="flex justify-between items-center">
                                        <p className="text-text-primary text-sm">{formData.loanerItemDetails}</p>
                                        <span className={`text-xs font-bold px-2 py-0.5 rounded ${formData.loanerStatus === 'Returned' ? 'bg-green-200 text-green-800' : 'bg-red-100 text-red-800'}`}>
                                            {formData.loanerStatus || 'Given'}
                                        </span>
                                    </div>
                                </div>
                            )}
                            {formData.warrantyClaim?.isClaim && (
                                <div className="col-span-2 p-3 bg-purple-50 dark:bg-purple-900/20 rounded border border-purple-200 dark:border-purple-800 space-y-2">
                                    <p className="text-xs font-semibold text-purple-800 dark:text-purple-300 uppercase">Warranty Claim</p>
                                    {renderField("Company", formData.warrantyClaim.companyName)}
                                    {renderField("Ticket", formData.warrantyClaim.ticketNumber)}
                                    {linkedWarranty && (
                                        <p className="text-sm">Linked: <strong>{linkedWarranty.productName}</strong> (SN: {linkedWarranty.serialNumber})</p>
                                    )}
                                    {formData.warrantyClaim.companyRemarks && renderField("Remarks", formData.warrantyClaim.companyRemarks)}
                                    {formData.warrantyClaim.claimDocumentGeneratedAt && (
                                        <p className="text-xs text-text-muted">Claim PDF generated {new Date(formData.warrantyClaim.claimDocumentGeneratedAt).toLocaleString()}</p>
                                    )}
                                </div>
                            )}
                            {formData.notes && <div className="col-span-2">{renderField("Notes", formData.notes)}</div>}
                        </div>
                    )}
                </div>

                <ModalFooter>
                    <div className="flex gap-2 mr-auto">
                        {formData.warrantyClaim?.isClaim && !isEditing && (
                            <button type="button" onClick={handleGenerateClaimPdf} className="btn-secondary">
                                <IconDownload className="h-4 w-4" /> Generate Claim PDF
                            </button>
                        )}
                        {formData.status === ServiceJobStatus.DELIVERED && !isEditing && onPrintReceipt && (
                            <button type="button" onClick={() => onPrintReceipt(formData)} className="btn-secondary">
                                Reprint Receipt
                            </button>
                        )}
                    </div>
                    <div className="flex gap-3 ml-auto">
                        <button type="button" onClick={onClose} className="btn-secondary">Close</button>
                        {isEditing ? (
                            <button type="button" onClick={handleSave} className="btn-primary">Save Changes</button>
                        ) : (
                            <button type="button" onClick={() => setIsEditing(true)} className="btn-primary">Edit</button>
                        )}
                    </div>
                </ModalFooter>
        </Modal>
    );
};
