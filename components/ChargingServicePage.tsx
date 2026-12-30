
import React, { useState, useMemo, useCallback } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import { KanbanBoard } from './KanbanBoard.tsx';
import { AddServiceJobModal } from './AddServiceJobModal.tsx';
import { IconPlus } from './icons.tsx';
import { SetChargeModal } from './SetChargeModal.tsx';
import { PrintReceiptModal } from './PrintReceiptModal.tsx';
import { ServiceJobDetailModal } from './ServiceJobDetailModal.tsx';
import { DeliverServiceJobModal, ServiceDeliveryConfirmation } from './DeliverServiceJobModal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { SearchInput } from './SearchInput.tsx';
import { consumeOpenServiceJobRequest } from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts.ts';
import { buildDeliveredServiceJob, buildServiceTransaction } from '../utils/serviceDelivery.ts';
import { evaluateDeliveryGuards, hasChargeAmount } from '../utils/serviceJobGuards.ts';

export const ChargingServicePage: React.FC = () => {
    const { serviceJobs, addServiceJob, updateServiceJob, addTransaction } = useAppData();
    const { config, defaultFirm } = useConfig();
    const { addToast } = useToast();
    const [isAddModalOpen, setAddModalOpen] = useState(false);
    const [jobSearch, setJobSearch] = useState('');
    const [jobToSetCharge, setJobToSetCharge] = useState<ServiceJob | null>(null);
    const [jobToDeliver, setJobToDeliver] = useState<{ job: ServiceJob; loanerReturned: boolean } | null>(null);
    const [jobToPrint, setJobToPrint] = useState<ServiceJob | null>(null);
    const [jobToView, setJobToView] = useState<ServiceJob | null>(null);
    const [loanerConfirmJob, setLoanerConfirmJob] = useState<ServiceJob | null>(null);

    const applyServiceJobIntent = useCallback(() => {
        if (consumeOpenServiceJobRequest()) {
            setAddModalOpen(true);
        }
    }, []);

    usePageIntent(applyServiceJobIntent);

    const openNewJob = useCallback(() => setAddModalOpen(true), []);

    const isAnyModalOpen = isAddModalOpen || Boolean(jobToSetCharge) || Boolean(jobToDeliver) || Boolean(jobToPrint) || Boolean(jobToView) || Boolean(loanerConfirmJob);

    useKeyboardShortcuts(useMemo(() => [
        { key: 'n', handler: openNewJob, enabled: !isAnyModalOpen },
    ], [isAnyModalOpen, openNewJob]));

    const pendingCount = useMemo(() =>
        serviceJobs.filter(j => j.status !== ServiceJobStatus.DELIVERED).length,
        [serviceJobs]
    );

    const filteredJobs = useMemo(() => {
        if (!jobSearch.trim()) return serviceJobs;
        const q = jobSearch.toLowerCase();
        return serviceJobs.filter(j =>
            j.customerName.toLowerCase().includes(q) ||
            j.customerPhone.includes(q) ||
            j.id.toLowerCase().includes(q) ||
            j.vehicleDetails.toLowerCase().includes(q) ||
            j.issueDescription.toLowerCase().includes(q)
        );
    }, [serviceJobs, jobSearch]);

    const handleDeliver = useCallback((
        job: ServiceJob,
        options?: { preserveEdits?: boolean; fallbackStatus?: ServiceJobStatus }
    ) => {
        const guard = evaluateDeliveryGuards(job);
        const persistPendingEdits = () => {
            if (!options?.preserveEdits) return job;
            const preservedJob: ServiceJob = {
                ...job,
                status: options.fallbackStatus ?? ServiceJobStatus.COMPLETED,
            };
            updateServiceJob(preservedJob);
            setJobToView(null);
            return preservedJob;
        };

        if (!guard.allowed) {
            const pendingJob = persistPendingEdits();
            if (guard.reason === 'missing_charge') {
                addToast('Please set a charge amount before delivering.', 'warning');
                setJobToSetCharge(pendingJob);
                return;
            }
            if (guard.reason === 'loaner_unreturned') {
                setLoanerConfirmJob(pendingJob);
                return;
            }
        }

        const targetJob = persistPendingEdits();
        setJobToDeliver({ job: targetJob, loanerReturned: false });
    }, [updateServiceJob, addToast]);

    const handleUpdateStatus = (jobId: string, newStatus: ServiceJobStatus) => {
        const job = serviceJobs.find(j => j.id === jobId);
        if (!job || job.status === newStatus) {
            return;
        }
        if (newStatus === ServiceJobStatus.DELIVERED) {
            handleDeliver(job);
            return;
        }
        if (newStatus === ServiceJobStatus.COMPLETED && !hasChargeAmount(job.chargeAmount)) {
            setJobToSetCharge(job); // Prompt for charge before marking as complete
            return;
        }
        updateServiceJob({ ...job, status: newStatus });
    };

    const handleSetChargeAndUpdate = (updatedJob: ServiceJob) => {
        updateServiceJob({ ...updatedJob, status: ServiceJobStatus.COMPLETED });
        setJobToSetCharge(null);
    };

    const handleConfirmDelivery = useCallback((confirmation: ServiceDeliveryConfirmation) => {
        if (!jobToDeliver) return;
        // Re-read the latest job record from state to guard against stale/double submissions
        const currentJob = serviceJobs.find(j => j.id === jobToDeliver.job.id) || jobToDeliver.job;
        const firm = config.firms.find(f => f.id === confirmation.firmId) || defaultFirm || config.firms[0];
        if (!firm) {
            addToast('No billing firm configured.', 'error');
            return;
        }

        const deliveredDate = currentJob.deliveredDate || new Date().toISOString();
        let linkedTransactionId = currentJob.transactionId;

        if (!linkedTransactionId) {
            const txPayload = buildServiceTransaction({
                job: currentJob,
                firm,
                chargeAmount: confirmation.chargeAmount,
                paymentMethod: confirmation.paymentMethod,
                paymentStatus: confirmation.paymentStatus,
                paymentDueDate: confirmation.paymentDueDate,
                sacCode: confirmation.sacCode,
                deliveredDate,
                notes: currentJob.notes,
            });
            if (txPayload) {
                const created = addTransaction(txPayload);
                linkedTransactionId = created.id;
            }
        }

        const updatedJob = buildDeliveredServiceJob({
            job: currentJob,
            firmId: firm.id,
            chargeAmount: confirmation.chargeAmount,
            paymentMethod: confirmation.paymentMethod,
            paymentStatus: confirmation.paymentStatus,
            deliveredDate,
            transactionId: linkedTransactionId,
            sacCode: confirmation.sacCode,
            loanerReturned: confirmation.loanerReturned,
        });

        updateServiceJob(updatedJob);
        setJobToDeliver(null);
        setJobToPrint(updatedJob);
    }, [jobToDeliver, serviceJobs, config.firms, defaultFirm, addTransaction, updateServiceJob, addToast]);

    const handleModalUpdate = (updatedJob: ServiceJob) => {
        const existingJob = serviceJobs.find(j => j.id === updatedJob.id) ?? jobToView;
        const isTransitioningToDelivered =
            updatedJob.status === ServiceJobStatus.DELIVERED &&
            existingJob?.status !== ServiceJobStatus.DELIVERED;

        if (isTransitioningToDelivered) {
            handleDeliver(updatedJob, {
                preserveEdits: true,
                fallbackStatus: existingJob?.status ?? ServiceJobStatus.COMPLETED,
            });
            return;
        }

        updateServiceJob(updatedJob);
        setJobToView(updatedJob);
    };


    return (
        <div className="page-shell flex-1 h-full">
            <PageHeader title="Charging & Services" subtitle={`Manage battery charging and service jobs${pendingCount > 0 ? ` · ${pendingCount} active` : ''}`}>
                <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
                    <SearchInput
                        value={jobSearch}
                        onChange={setJobSearch}
                        placeholder="Search customer, phone, job ID..."
                        className="md:w-64"
                    />
                    <button onClick={openNewJob} className="btn-primary flex-shrink-0">
                        <IconPlus className="h-4 w-4" /> New Job
                    </button>
                </div>
            </PageHeader>
            <div className="flex-1 overflow-x-auto">
                 <KanbanBoard
                    jobs={filteredJobs}
                    onStatusChange={handleUpdateStatus}
                    onSetCharge={setJobToSetCharge}
                    onDeliver={handleDeliver}
                    onPrintReceipt={setJobToPrint}
                    onViewDetails={setJobToView}
                />
            </div>
           
            {isAddModalOpen && <AddServiceJobModal onClose={() => setAddModalOpen(false)} onAdd={addServiceJob} />}
            {jobToSetCharge && <SetChargeModal job={jobToSetCharge} onClose={() => setJobToSetCharge(null)} onUpdate={handleSetChargeAndUpdate} />}
            {jobToDeliver && (
                <DeliverServiceJobModal
                    job={jobToDeliver.job}
                    loanerReturned={jobToDeliver.loanerReturned}
                    onClose={() => setJobToDeliver(null)}
                    onConfirm={handleConfirmDelivery}
                />
            )}
            {jobToPrint && <PrintReceiptModal job={jobToPrint} onClose={() => setJobToPrint(null)} />}
            {jobToView && (
                <ServiceJobDetailModal
                    job={jobToView}
                    onClose={() => setJobToView(null)}
                    onUpdate={handleModalUpdate}
                    onPrintReceipt={(job) => {
                        setJobToView(null);
                        setJobToPrint(job);
                    }}
                />
            )}
            {loanerConfirmJob && (
                <ConfirmationModal
                    title="Standby Battery Return"
                    message={`Customer has a standby battery: "${loanerConfirmJob.loanerItemDetails}". Has it been returned? Mark as returned and proceed to delivery settlement?`}
                    variant="default"
                    confirmText="Mark Returned & Continue"
                    onConfirm={() => {
                        const targetJob = loanerConfirmJob;
                        setLoanerConfirmJob(null);
                        setJobToDeliver({ job: targetJob, loanerReturned: true });
                    }}
                    onCancel={() => setLoanerConfirmJob(null)}
                />
            )}
        </div>
    );
};
