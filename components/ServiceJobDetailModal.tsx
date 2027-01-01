
import React, { useState, useMemo } from 'react';
import { OemApprovalOutcome, PaymentMethod, ServiceJob, ServiceJobStatus, WarrantyClaimType } from '../types.ts';
import { IconDownload, IconAlertTriangle } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { StandbyReturnInput, useAppData } from '../context/AppDataContext.tsx';
import { generateWarrantyClaimPdf } from '../utils/warrantyClaimPdf.ts';
import { hasChargeAmount } from '../utils/serviceJobGuards.ts';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { DraftRestoreBanner } from './DraftRestoreBanner.tsx';
import { useModalDraft } from '../hooks/useModalDraft.ts';
import { computeRecordVersion } from '../utils/modalDraft.ts';
import { StandbyReturnModal } from './StandbyReturnModal.tsx';
import {
    getAvailableStandbyBatteries,
    hasActiveLoaner,
    isStandbyLoanerOverdue,
} from '../utils/standbyPool.ts';
import { FormField } from './FormField.tsx';
import { ServiceJobValidationErrors, validateServiceJobEdit } from '../utils/serviceJobValidation.ts';
import { useAsyncAction } from '../hooks/useAsyncAction.ts';

interface ServiceJobDetailModalProps {
    job: ServiceJob;
    onClose: () => void;
    /** Resolves to false when the server rejected the change. */
    onUpdate: (updatedJob: ServiceJob) => Promise<boolean>;
    onPrintReceipt?: (job: ServiceJob) => void;
}

export const ServiceJobDetailModal: React.FC<ServiceJobDetailModalProps> = ({ job, onClose, onUpdate, onPrintReceipt }) => {
    const { busy, run } = useAsyncAction();
    const { defaultFirm, config } = useConfig();
    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const { transactions, warrantyLogs, warrantyClaims, standbyBatteries, serviceJobs, assignStandbyToJob, settleStandbyReturn } = useAppData();
    const [isEditing, setIsEditing] = useState(false);
    const [baselineJob, setBaselineJob] = useState<ServiceJob>(job);
    const [formData, setFormData] = useState<ServiceJob>(job);
    const [isReturnModalOpen, setIsReturnModalOpen] = useState(false);
    const [chargeAmountInput, setChargeAmountInput] = useState<string>(
        job.chargeAmount !== undefined && job.chargeAmount !== null ? String(job.chargeAmount) : ''
    );
    const [errors, setErrors] = useState<ServiceJobValidationErrors>({});

    // State for assigning a pool standby battery during edit mode
    const [assignStandbyId, setAssignStandbyId] = useState('');
    const [assignDeposit, setAssignDeposit] = useState('0');
    const [assignDailyRate, setAssignDailyRate] = useState('0');
    const [assignMethod, setAssignMethod] = useState<PaymentMethod>('Cash');
    const [assignExpectedReturn, setAssignExpectedReturn] = useState(
        job.estimatedCompletionDate?.split('T')[0] || new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
    );

    const availableStandbyUnits = useMemo(
        () => getAvailableStandbyBatteries(standbyBatteries, serviceJobs, formData.id),
        [standbyBatteries, serviceJobs, formData.id]
    );

    const handleSelectAssignStandby = (unitId: string) => {
        setAssignStandbyId(unitId);
        const unit = availableStandbyUnits.find(u => u.id === unitId);
        if (unit) {
            setAssignDeposit(String(unit.defaultDeposit));
            setAssignDailyRate(String(unit.defaultDailyRentalRate));
        }
    };

    const linkedWarranty = warrantyLogs.find(w => w.id === formData.warrantyClaim?.warrantyLogId);
    const linkedClaim = warrantyClaims.find(c =>
        c.id === formData.warrantyClaim?.claimId || c.linkedServiceJobId === formData.id
    );
    const linkedTransaction = formData.transactionId
        ? transactions.find(t => t.id === formData.transactionId)
        : undefined;
    const billingFirm = (formData.firmId ? config.firms.find(f => f.id === formData.firmId) : undefined) || defaultFirm;

    const baselineChargeInput =
        baselineJob.chargeAmount !== undefined && baselineJob.chargeAmount !== null
            ? String(baselineJob.chargeAmount)
            : '';

    const isDirty = useMemo(() => {
        if (!isEditing) return false;
        return (
            JSON.stringify(formData) !== JSON.stringify(baselineJob) ||
            chargeAmountInput !== baselineChargeInput ||
            Boolean(assignStandbyId)
        );
    }, [isEditing, formData, baselineJob, chargeAmountInput, baselineChargeInput, assignStandbyId]);

    const draftPayload = useMemo(() => ({
        formData,
        chargeAmountInput,
        assignStandbyId,
        assignDeposit,
        assignDailyRate,
        assignMethod,
        assignExpectedReturn,
    }), [formData, chargeAmountInput, assignStandbyId, assignDeposit, assignDailyRate, assignMethod, assignExpectedReturn]);

    const recordVersion = useMemo(() => computeRecordVersion(job), [job]);

    const {
        hasDraft,
        savedAt: draftSavedAt,
        isStale: isDraftStale,
        staleReason: draftStaleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    } = useModalDraft({
        modalId: 'service-job-detail',
        entityId: job.id,
        firmId: billingFirm?.id,
        data: draftPayload,
        isDirty,
        recordVersion,
    });

    const handleRestoreDraft = () => {
        const restored = restoreDraft();
        if (!restored) return;
        if (restored.formData) setFormData(restored.formData);
        if (typeof restored.chargeAmountInput === 'string') setChargeAmountInput(restored.chargeAmountInput);
        if (typeof restored.assignStandbyId === 'string') setAssignStandbyId(restored.assignStandbyId);
        if (typeof restored.assignDeposit === 'string') setAssignDeposit(restored.assignDeposit);
        if (typeof restored.assignDailyRate === 'string') setAssignDailyRate(restored.assignDailyRate);
        if (restored.assignMethod) setAssignMethod(restored.assignMethod);
        if (typeof restored.assignExpectedReturn === 'string') setAssignExpectedReturn(restored.assignExpectedReturn);
        setIsEditing(true);
    };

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

    const handleSave = () => run(async () => {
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
        if (!(await onUpdate(updatedJob))) return;
        let finalJob = updatedJob;
        if (!updatedJob.standbyLoaner && assignStandbyId && updatedJob.status !== ServiceJobStatus.DELIVERED) {
            const assigned = await assignStandbyToJob(updatedJob.id, {
                standbyBatteryId: assignStandbyId,
                expectedReturnDate: assignExpectedReturn,
                depositAmount: Math.max(0, Number(assignDeposit) || 0),
                depositPaymentMethod: assignMethod,
                dailyRentalRate: Math.max(0, Number(assignDailyRate) || 0),
            });
            if (assigned) {
                finalJob = assigned;
                setFormData(assigned);
                setAssignStandbyId('');
            }
        }
        setBaselineJob(finalJob);
        clearDraft();
        setIsEditing(false);
    });

    const handleStandbyReturnConfirm = (input: StandbyReturnInput) => run(async () => {
        const updated = await settleStandbyReturn(input);
        if (updated) {
            setFormData(prev => ({ ...prev, loanerStatus: updated.loanerStatus, standbyLoaner: updated.standbyLoaner }));
            setIsReturnModalOpen(false);
        }
    });

    const handleGenerateClaimPdf = () => {
        const firm = config.firms.find(f => f.id === config.preferences.defaultFirmId) || config.firms[0];
        generateWarrantyClaimPdf(formData, linkedWarranty, firm, linkedClaim);
        const stamped: ServiceJob = {
            ...formData,
            warrantyClaim: {
                ...formData.warrantyClaim,
                isClaim: true,
                claimDocumentGeneratedAt: new Date().toISOString(),
            },
        };
        setFormData(stamped);
        void onUpdate(stamped);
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
        <>
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel={`Job Details: ${job.id}`}
            isDirty={isDirty}
            dirtyTitle="Discard Service Job Edits?"
            dirtyMessage="You have unsaved changes to this service job. Closing will discard them."
            onDiscard={clearDraft}
        >
            <ModalHeader title={`Job Details: ${job.id}`} onClose={onClose} />

                <div className="flex-1 overflow-y-auto p-6 space-y-4 max-h-[60vh]">
                    {hasDraft && (
                        <DraftRestoreBanner
                            savedAt={draftSavedAt}
                            isStale={isDraftStale}
                            staleReason={draftStaleReason}
                            onRestore={handleRestoreDraft}
                            onDiscard={discardDraft}
                        />
                    )}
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
                                    disabled={Boolean(formData.transactionId)}
                                    title={formData.transactionId ? 'Already invoiced. Edit the linked invoice to change the charge.' : undefined}
                                    className="form-input"
                                    placeholder="Charge Amount"
                                />
                            </FormField>
                            <div className="md:col-span-2 border-t border-border-color pt-3 mt-1 space-y-3">
                                <p className="text-xs font-bold uppercase text-blue-600 dark:text-blue-400">Standby Battery (Loaner Pool)</p>
                                {formData.standbyLoaner ? (
                                    <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-status-blue-bg border border-status-blue-text/20">
                                        <div className="col-span-2 text-sm">
                                            <span className="font-bold">{formData.standbyLoaner.label}</span> · <span className="font-mono">{formData.standbyLoaner.serialNumber}</span>
                                            <span className="ml-2 text-xs px-2 py-0.5 rounded bg-bg-secondary font-semibold">
                                                Deposit: {currency}{formData.standbyLoaner.depositAmount} ({formData.standbyLoaner.depositStatus})
                                            </span>
                                        </div>
                                        {hasActiveLoaner(formData) && (
                                            <>
                                                <div>
                                                    <label className="text-xs text-text-muted block mb-1">Expected Return Date</label>
                                                    <input
                                                        type="date"
                                                        value={formData.standbyLoaner.expectedReturnDate?.split('T')[0] || ''}
                                                        onChange={e => setFormData(prev => ({
                                                            ...prev,
                                                            standbyLoaner: prev.standbyLoaner ? { ...prev.standbyLoaner, expectedReturnDate: e.target.value } : undefined,
                                                        }))}
                                                        className="form-input"
                                                    />
                                                </div>
                                                <div>
                                                    <label className="text-xs text-text-muted block mb-1">Daily Rental Rate ({currency})</label>
                                                    <input
                                                        type="number"
                                                        min="0"
                                                        value={formData.standbyLoaner.dailyRentalRate}
                                                        onChange={e => setFormData(prev => ({
                                                            ...prev,
                                                            standbyLoaner: prev.standbyLoaner ? { ...prev.standbyLoaner, dailyRentalRate: Math.max(0, Number(e.target.value) || 0) } : undefined,
                                                        }))}
                                                        className="form-input"
                                                    />
                                                </div>
                                            </>
                                        )}
                                    </div>
                                ) : (
                                    <>
                                        {formData.loanerItemDetails && (
                                            <div className="grid grid-cols-2 gap-3 p-2.5 rounded bg-bg-tertiary border border-border-color">
                                                <div>
                                                    <label className="text-xs text-text-muted block mb-1">Legacy Loaner Record</label>
                                                    <p className="text-sm font-medium text-text-primary">{formData.loanerItemDetails}</p>
                                                </div>
                                                <div>
                                                    <label className="text-xs text-text-muted block mb-1">Legacy Status</label>
                                                    <select name="loanerStatus" value={formData.loanerStatus || 'Given'} onChange={handleInputChange} className="form-input">
                                                        <option value="Given">Given</option>
                                                        <option value="Returned">Returned</option>
                                                    </select>
                                                </div>
                                            </div>
                                        )}
                                        {formData.status !== ServiceJobStatus.DELIVERED && (
                                            <div className="space-y-3">
                                                <select
                                                    value={assignStandbyId}
                                                    onChange={e => handleSelectAssignStandby(e.target.value)}
                                                    className="form-input"
                                                >
                                                    <option value="">Assign available standby from pool...</option>
                                                    {availableStandbyUnits.map(u => (
                                                        <option key={u.id} value={u.id}>
                                                            {u.serialNumber} — {u.label} ({u.capacity}) · Deposit {currency}{u.defaultDeposit}
                                                        </option>
                                                    ))}
                                                </select>
                                                {assignStandbyId && (
                                                    <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-status-blue-bg border border-status-blue-text/20">
                                                        <div>
                                                            <label className="text-xs text-text-muted block mb-1">Deposit ({currency})</label>
                                                            <input type="number" min="0" value={assignDeposit} onChange={e => setAssignDeposit(e.target.value)} className="form-input" />
                                                        </div>
                                                        <div>
                                                            <label className="text-xs text-text-muted block mb-1">Payment Method</label>
                                                            <select value={assignMethod} onChange={e => setAssignMethod(e.target.value as PaymentMethod)} className="form-input">
                                                                <option value="Cash">Cash</option>
                                                                <option value="UPI">UPI</option>
                                                                <option value="Card">Card</option>
                                                                <option value="Bank Transfer">Bank Transfer</option>
                                                            </select>
                                                        </div>
                                                        <div>
                                                            <label className="text-xs text-text-muted block mb-1">Daily Rate ({currency})</label>
                                                            <input type="number" min="0" value={assignDailyRate} onChange={e => setAssignDailyRate(e.target.value)} className="form-input" />
                                                        </div>
                                                        <div>
                                                            <label className="text-xs text-text-muted block mb-1">Expected Return</label>
                                                            <input type="date" value={assignExpectedReturn} onChange={e => setAssignExpectedReturn(e.target.value)} className="form-input" />
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </>
                                )}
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
                                        <FormField label="Linked RMA Claim Record" className="md:col-span-2">
                                            <select
                                                value={formData.warrantyClaim?.claimId || ''}
                                                onChange={e => handleClaimChange('claimId', e.target.value)}
                                                className="form-input"
                                            >
                                                <option value="">Link RMA claim record (optional)...</option>
                                                {warrantyClaims
                                                    .filter(c => c.customerPhone === formData.customerPhone || c.customerName === formData.customerName || c.id === formData.warrantyClaim?.claimId)
                                                    .map(c => (
                                                        <option key={c.id} value={c.id}>
                                                            {c.id} — {c.claimType} ({c.status}) · SN: {c.originalSerialNumber}
                                                        </option>
                                                    ))}
                                            </select>
                                        </FormField>
                                        <FormField label="Claim Type">
                                            <select
                                                value={formData.warrantyClaim?.claimType || 'Free Replacement'}
                                                onChange={e => handleClaimChange('claimType', e.target.value as WarrantyClaimType)}
                                                className="form-input"
                                            >
                                                <option value="Free Replacement">Free Replacement</option>
                                                <option value="Pro-Rata">Pro-Rata</option>
                                            </select>
                                        </FormField>
                                        <FormField label="OEM Approval Status">
                                            <select
                                                value={formData.warrantyClaim?.oemApprovalStatus || 'Pending'}
                                                onChange={e => handleClaimChange('oemApprovalStatus', e.target.value as OemApprovalOutcome)}
                                                className="form-input"
                                            >
                                                <option value="Pending">OEM Pending</option>
                                                <option value="Approved - Replacement">Approved - Replacement</option>
                                                <option value="Approved - Credit Note">Approved - Credit Note</option>
                                                <option value="Rejected">Rejected</option>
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
                                        <FormField label="Received Date">
                                            <input
                                                type="date"
                                                value={formData.warrantyClaim?.receivedDate?.split('T')[0] || ''}
                                                onChange={e => handleClaimChange('receivedDate', e.target.value ? new Date(e.target.value).toISOString() : '')}
                                                className="form-input"
                                            />
                                        </FormField>
                                        <FormField label="Replacement Serial Number" className="md:col-span-2">
                                            <input
                                                type="text"
                                                placeholder="Replacement Serial Number"
                                                value={formData.warrantyClaim?.replacementSerialNumber || ''}
                                                onChange={e => handleClaimChange('replacementSerialNumber', e.target.value)}
                                                className="form-input font-mono"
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
                            {formData.standbyLoaner ? (
                                <div className="col-span-2 p-3 bg-status-blue-bg rounded-lg border border-status-blue-text/20 space-y-2">
                                    <div className="flex flex-wrap justify-between items-center gap-2">
                                        <p className="text-xs font-semibold text-status-blue-text uppercase">Standby Battery (Pool)</p>
                                        <div className="flex items-center gap-2">
                                            {isStandbyLoanerOverdue(formData) && (
                                                <span className="inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded bg-status-red-bg text-status-red-text">
                                                    <IconAlertTriangle className="h-3.5 w-3.5" /> Overdue
                                                </span>
                                            )}
                                            <span className={`text-xs font-bold px-2 py-0.5 rounded ${formData.loanerStatus === 'Returned' ? 'bg-green-200 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
                                                {formData.loanerStatus || 'Given'}
                                            </span>
                                            <span className={`text-xs font-bold px-2 py-0.5 rounded ${
                                                formData.standbyLoaner.depositStatus === 'Refunded'
                                                    ? 'bg-status-green-bg text-status-green-text'
                                                    : formData.standbyLoaner.depositStatus === 'Forfeited'
                                                        ? 'bg-status-red-bg text-status-red-text'
                                                        : 'bg-status-blue-bg text-status-blue-text'
                                            }`}>
                                                Deposit: {formData.standbyLoaner.depositStatus}
                                            </span>
                                        </div>
                                    </div>
                                    <p className="text-text-primary text-sm font-semibold">
                                        {formData.standbyLoaner.label} · <span className="font-mono">{formData.standbyLoaner.serialNumber}</span>
                                        {formData.standbyLoaner.capacity ? ` (${formData.standbyLoaner.capacity})` : ''}
                                    </p>
                                    <div className="grid grid-cols-2 gap-2 text-xs text-text-secondary">
                                        <div>Checked out: <strong>{new Date(formData.standbyLoaner.checkoutDate).toLocaleDateString()}</strong></div>
                                        <div>Expected return: <strong>{new Date(formData.standbyLoaner.expectedReturnDate).toLocaleDateString()}</strong></div>
                                        <div>Deposit collected: <strong>{currency}{formData.standbyLoaner.depositAmount.toLocaleString('en-IN')} ({formData.standbyLoaner.depositPaymentMethod})</strong></div>
                                        <div>Daily rate: <strong>{currency}{formData.standbyLoaner.dailyRentalRate}/day</strong></div>
                                        {formData.standbyLoaner.returnedDate && (
                                            <div>Returned on: <strong>{new Date(formData.standbyLoaner.returnedDate).toLocaleDateString()} ({formData.standbyLoaner.returnCondition})</strong></div>
                                        )}
                                        {formData.standbyLoaner.rentalFeeCharged ? (
                                            <div>Rental charged: <strong>{currency}{formData.standbyLoaner.rentalFeeCharged}</strong></div>
                                        ) : null}
                                        {formData.standbyLoaner.damageDeduction ? (
                                            <div>Damage deduction: <strong>{currency}{formData.standbyLoaner.damageDeduction}</strong></div>
                                        ) : null}
                                        {formData.standbyLoaner.depositAppliedToService ? (
                                            <div>Applied to service: <strong>{currency}{formData.standbyLoaner.depositAppliedToService}</strong></div>
                                        ) : null}
                                        {formData.standbyLoaner.depositStatus === 'Refunded' && (
                                            <div>Refunded: <strong>{currency}{(formData.standbyLoaner.depositRefundedAmount ?? 0).toLocaleString('en-IN')}{formData.standbyLoaner.refundPaymentMethod ? ` (${formData.standbyLoaner.refundPaymentMethod})` : ''}</strong></div>
                                        )}
                                        {formData.standbyLoaner.forfeitureReason && (
                                            <div className="col-span-2 text-negative">Forfeiture reason: <strong>{formData.standbyLoaner.forfeitureReason}</strong></div>
                                        )}
                                    </div>
                                    {hasActiveLoaner(formData) && (
                                        <div className="pt-1">
                                            <button
                                                type="button"
                                                onClick={() => setIsReturnModalOpen(true)}
                                                className="btn-success px-3 py-1.5 text-xs font-semibold"
                                            >
                                                Return Standby & Settle Deposit
                                            </button>
                                        </div>
                                    )}
                                </div>
                            ) : formData.loanerItemDetails && (
                                <div className="col-span-2 p-2 bg-blue-50 dark:bg-blue-900/20 rounded border border-blue-100 dark:border-blue-800">
                                    <p className="text-xs font-semibold text-blue-800 dark:text-blue-300 uppercase">Standby Battery (Legacy)</p>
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
                                    <div className="flex items-center justify-between gap-2">
                                        <p className="text-xs font-semibold text-purple-800 dark:text-purple-300 uppercase">Warranty Claim</p>
                                        {linkedClaim && (
                                            <span className="text-xs font-mono font-bold text-purple-800 dark:text-purple-200">
                                                {linkedClaim.id} · {linkedClaim.status}
                                            </span>
                                        )}
                                    </div>
                                    <div className="grid grid-cols-2 gap-2">
                                        {renderField("Claim Type", formData.warrantyClaim.claimType || linkedClaim?.claimType)}
                                        {renderField("OEM Outcome", formData.warrantyClaim.oemApprovalStatus || linkedClaim?.approvalOutcome)}
                                        {renderField("Company", formData.warrantyClaim.companyName || linkedClaim?.companyName)}
                                        {renderField("Ticket", formData.warrantyClaim.ticketNumber || linkedClaim?.oemTicketNumber)}
                                        {(formData.warrantyClaim.sentDate || linkedClaim?.sentDate) && renderField("Sent Date", new Date((formData.warrantyClaim.sentDate || linkedClaim?.sentDate)!).toLocaleDateString('en-IN'))}
                                        {(formData.warrantyClaim.receivedDate || linkedClaim?.receivedDate) && renderField("Received Date", new Date((formData.warrantyClaim.receivedDate || linkedClaim?.receivedDate)!).toLocaleDateString('en-IN'))}
                                        {(formData.warrantyClaim.replacementSerialNumber || linkedClaim?.replacementSerialNumber) && renderField("Replacement SN", formData.warrantyClaim.replacementSerialNumber || linkedClaim?.replacementSerialNumber)}
                                    </div>
                                    {linkedWarranty && (
                                        <p className="text-sm">Linked: <strong>{linkedWarranty.productName}</strong> (SN: {linkedWarranty.serialNumber})</p>
                                    )}
                                    {(formData.warrantyClaim.companyRemarks || linkedClaim?.oemRemarks) && renderField("Remarks", formData.warrantyClaim.companyRemarks || linkedClaim?.oemRemarks)}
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
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Close</ModalCloseButton>
                        {isEditing ? (
                            <button type="button" onClick={() => void handleSave()} disabled={busy} className="btn-primary">Save Changes</button>
                        ) : (
                            <button type="button" onClick={() => setIsEditing(true)} className="btn-primary">Edit</button>
                        )}
                    </div>
                </ModalFooter>
        </Modal>
        {isReturnModalOpen && formData.standbyLoaner && (
            <StandbyReturnModal
                job={formData}
                onConfirm={handleStandbyReturnConfirm}
                onClose={() => setIsReturnModalOpen(false)}
            />
        )}
    </>
    );
};
