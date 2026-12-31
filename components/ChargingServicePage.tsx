
import React, { useState, useMemo, useCallback } from 'react';
import { StandbyReturnInput, useAppData } from '../context/AppDataContext.tsx';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import { KanbanBoard } from './KanbanBoard.tsx';
import { AddServiceJobModal } from './AddServiceJobModal.tsx';
import { IconPlus, IconAlertTriangle } from './icons.tsx';
import { SetChargeModal } from './SetChargeModal.tsx';
import { PrintReceiptModal } from './PrintReceiptModal.tsx';
import { ServiceJobDetailModal } from './ServiceJobDetailModal.tsx';
import { StandbyPoolPanel } from './StandbyPoolPanel.tsx';
import { StandbyReturnModal } from './StandbyReturnModal.tsx';
import { DeliverServiceJobModal } from './DeliverServiceJobModal.tsx';
import { ServiceDeliveryConfirmation } from '../utils/serviceDelivery.ts';
import { PageHeader } from './PageHeader.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { SearchInput } from './SearchInput.tsx';
import { consumeOpenServiceJobRequest } from '../utils/pageActions.ts';
import { SERVICE_JOB_COLUMNS } from '../utils/serviceJobColumns.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts.ts';
import { hasActiveLoaner, isStandbyLoanerOverdue } from '../utils/standbyPool.ts';
import { evaluateDeliveryGuards, hasChargeAmount } from '../utils/serviceJobGuards.ts';
import { useAsyncAction } from '../hooks/useAsyncAction.ts';

export const ChargingServicePage: React.FC = () => {
    const { run } = useAsyncAction();
    const { serviceJobs, standbyBatteries, addServiceJob, updateServiceJob, settleStandbyReturn, deliverServiceJob } = useAppData();
    const { addToast } = useToast();
    const [activeTab, setActiveTab] = useState<'board' | 'pool'>('board');
    const [isAddModalOpen, setAddModalOpen] = useState(false);
    const [jobSearch, setJobSearch] = useState('');
    const [statusFilter, setStatusFilter] = useState<ServiceJobStatus | ''>('');
    const [activeLoanersOnly, setActiveLoanersOnly] = useState(false);
    const [jobToSetCharge, setJobToSetCharge] = useState<ServiceJob | null>(null);
    const [jobToDeliver, setJobToDeliver] = useState<{ job: ServiceJob; loanerReturned: boolean } | null>(null);
    const [jobToPrint, setJobToPrint] = useState<ServiceJob | null>(null);
    const [jobToView, setJobToView] = useState<ServiceJob | null>(null);
    const [loanerConfirmJob, setLoanerConfirmJob] = useState<ServiceJob | null>(null);
    const [standbyReturnJob, setStandbyReturnJob] = useState<ServiceJob | null>(null);

    const applyServiceJobIntent = useCallback(() => {
        if (consumeOpenServiceJobRequest()) {
            setActiveTab('board');
            setAddModalOpen(true);
        }
    }, []);

    usePageIntent(applyServiceJobIntent);

    const openNewJob = useCallback(() => setAddModalOpen(true), []);

    const isAnyModalOpen = isAddModalOpen || Boolean(jobToSetCharge) || Boolean(jobToDeliver) || Boolean(jobToPrint) || Boolean(jobToView) || Boolean(loanerConfirmJob) || Boolean(standbyReturnJob);

    useKeyboardShortcuts(useMemo(() => [
        { key: 'n', handler: openNewJob, enabled: activeTab === 'board' && !isAnyModalOpen },
    ], [activeTab, isAnyModalOpen, openNewJob]));

    const pendingCount = useMemo(() =>
        serviceJobs.filter(j => j.status !== ServiceJobStatus.DELIVERED).length,
        [serviceJobs]
    );

    const activeLoanerCount = useMemo(() =>
        serviceJobs.filter(hasActiveLoaner).length,
        [serviceJobs]
    );

    const overdueLoanerCount = useMemo(() =>
        serviceJobs.filter(j => isStandbyLoanerOverdue(j)).length,
        [serviceJobs]
    );

    const availablePoolCount = useMemo(() =>
        standbyBatteries.filter(u => u.status === 'Available').length,
        [standbyBatteries]
    );

    const filteredJobs = useMemo(() => {
        const q = jobSearch.trim().toLowerCase();
        return serviceJobs.filter(j => {
            if (statusFilter && j.status !== statusFilter) return false;
            if (activeLoanersOnly && !hasActiveLoaner(j)) return false;
            if (!q) return true;
            return (
                j.customerName.toLowerCase().includes(q) ||
                j.customerPhone.includes(q) ||
                j.id.toLowerCase().includes(q) ||
                j.vehicleDetails.toLowerCase().includes(q) ||
                j.issueDescription.toLowerCase().includes(q) ||
                (j.loanerItemDetails?.toLowerCase().includes(q) ?? false) ||
                (j.standbyLoaner?.serialNumber.toLowerCase().includes(q) ?? false) ||
                (j.standbyLoaner?.label.toLowerCase().includes(q) ?? false)
            );
        });
    }, [serviceJobs, jobSearch, statusFilter, activeLoanersOnly]);

    const handleDeliver = useCallback(async (
        job: ServiceJob,
        options?: { preserveEdits?: boolean; fallbackStatus?: ServiceJobStatus }
    ): Promise<boolean> => {
        const guard = evaluateDeliveryGuards(job);
        const persistPendingEdits = async (): Promise<ServiceJob | null> => {
            if (!options?.preserveEdits) return job;
            const preservedJob: ServiceJob = {
                ...job,
                status: options.fallbackStatus ?? ServiceJobStatus.COMPLETED,
            };
            if (!(await updateServiceJob(preservedJob))) return null;
            setJobToView(null);
            return preservedJob;
        };

        if (!guard.allowed) {
            const pendingJob = await persistPendingEdits();
            if (!pendingJob) return false;
            if (guard.reason === 'missing_charge') {
                addToast('Please set a charge amount before delivering.', 'warning');
                setJobToSetCharge(pendingJob);
                return true;
            }
            if (guard.reason === 'loaner_unreturned') {
                if (pendingJob.standbyLoaner && hasActiveLoaner(pendingJob)) {
                    setStandbyReturnJob(pendingJob);
                } else {
                    setLoanerConfirmJob(pendingJob);
                }
                return true;
            }
        }

        const targetJob = await persistPendingEdits();
        if (!targetJob) return false;
        setJobToDeliver({ job: targetJob, loanerReturned: false });
        return true;
    }, [updateServiceJob, addToast]);

    const handleUpdateStatus = (jobId: string, newStatus: ServiceJobStatus) => {
        const job = serviceJobs.find(j => j.id === jobId);
        if (!job || job.status === newStatus) {
            return;
        }
        if (newStatus === ServiceJobStatus.DELIVERED) {
            void handleDeliver(job);
            return;
        }
        if (newStatus === ServiceJobStatus.COMPLETED && !hasChargeAmount(job.chargeAmount)) {
            setJobToSetCharge(job); // Prompt for charge before marking as complete
            return;
        }
        void updateServiceJob({ ...job, status: newStatus });
    };

    const handleSetCharge = (job: ServiceJob) => {
        if (job.transactionId) {
            // Already invoiced: the charge is fixed, so only the stage moves.
            void updateServiceJob({ ...job, status: ServiceJobStatus.COMPLETED });
            return;
        }
        setJobToSetCharge(job);
    };

    const handleSetChargeAndUpdate = (updatedJob: ServiceJob) => run(async () => {
        const saved = await updateServiceJob({ ...updatedJob, status: ServiceJobStatus.COMPLETED });
        if (saved) setJobToSetCharge(null);
    });

    const handleConfirmDelivery = (confirmation: ServiceDeliveryConfirmation) => run(async () => {
        if (!jobToDeliver) return;
        const delivered = await deliverServiceJob(jobToDeliver.job.id, confirmation);
        if (!delivered) return;
        setJobToDeliver(null);
        setJobToPrint(delivered);
    });

    const handleModalUpdate = async (updatedJob: ServiceJob): Promise<boolean> => {
        const existingJob = serviceJobs.find(j => j.id === updatedJob.id) ?? jobToView;
        const isTransitioningToDelivered =
            updatedJob.status === ServiceJobStatus.DELIVERED &&
            existingJob?.status !== ServiceJobStatus.DELIVERED;

        if (isTransitioningToDelivered) {
            return handleDeliver(updatedJob, {
                preserveEdits: true,
                fallbackStatus: existingJob?.status ?? ServiceJobStatus.COMPLETED,
            });
        }

        if (!(await updateServiceJob(updatedJob))) return false;
        setJobToView(updatedJob);
        return true;
    };

    const handleStandbyReturnDeliver = (input: StandbyReturnInput) => run(async () => {
        const updatedJob = await settleStandbyReturn(input);
        if (!updatedJob) return;
        setStandbyReturnJob(null);
        setJobToDeliver({ job: updatedJob, loanerReturned: false });
    });

    const subtitleParts = [
        'Manage battery charging, service jobs, and standby loaners',
        pendingCount > 0 ? `${pendingCount} active` : null,
        activeLoanerCount > 0 ? `${activeLoanerCount} standby out` : null,
    ].filter(Boolean);

    return (
        <div className="page-shell flex-1 h-full">
            <PageHeader title="Charging & Services" subtitle={subtitleParts.join(' · ')}>
                <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
                    <div className="inline-flex rounded-lg bg-bg-tertiary p-1 border border-border-color">
                        <button
                            type="button"
                            onClick={() => setActiveTab('board')}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                                activeTab === 'board'
                                    ? 'bg-brand-red text-white shadow-sm'
                                    : 'text-text-secondary hover:text-text-primary'
                            }`}
                        >
                            Service Board
                        </button>
                        <button
                            type="button"
                            onClick={() => setActiveTab('pool')}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                                activeTab === 'pool'
                                    ? 'bg-brand-red text-white shadow-sm'
                                    : 'text-text-secondary hover:text-text-primary'
                            }`}
                        >
                            Standby Pool ({availablePoolCount}/{standbyBatteries.length})
                        </button>
                    </div>
                    {activeTab === 'board' && (
                        <>
                            <button
                                type="button"
                                onClick={() => setActiveLoanersOnly(prev => !prev)}
                                className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors flex items-center gap-1.5 ${
                                    activeLoanersOnly
                                        ? 'bg-blue-600 text-white border-blue-600'
                                        : overdueLoanerCount > 0
                                            ? 'bg-status-red-bg text-status-red-text border-negative/30 hover:opacity-90'
                                            : 'bg-bg-secondary text-text-primary border-border-color hover:bg-bg-tertiary'
                                }`}
                                title="Filter jobs with unreturned standby batteries"
                            >
                                {overdueLoanerCount > 0 && <IconAlertTriangle className="h-3.5 w-3.5" />}
                                Active Loaners ({activeLoanerCount})
                                {overdueLoanerCount > 0 && <span className="ml-0.5 font-bold">· {overdueLoanerCount} overdue</span>}
                            </button>
                            <SearchInput
                                value={jobSearch}
                                onChange={setJobSearch}
                                placeholder="Search customer, phone, job ID, standby S/N..."
                                className="md:w-64"
                            />
                            <select
                                value={statusFilter}
                                onChange={e => setStatusFilter(e.target.value as ServiceJobStatus | '')}
                                className="form-input text-sm !w-full md:!w-48"
                                aria-label="Filter by status"
                            >
                                <option value="">All Statuses</option>
                                {SERVICE_JOB_COLUMNS.map(col => (
                                    <option key={col.status} value={col.status}>{col.title}</option>
                                ))}
                            </select>
                            <button onClick={openNewJob} className="btn-primary flex-shrink-0">
                                <IconPlus className="h-4 w-4" /> New Job
                            </button>
                        </>
                    )}
                </div>
            </PageHeader>

            {activeTab === 'board' ? (
                <div className="flex-1 overflow-x-auto">
                    <KanbanBoard
                        jobs={filteredJobs}
                        statusFilter={statusFilter}
                        onStatusChange={handleUpdateStatus}
                        onSetCharge={handleSetCharge}
                        onDeliver={handleDeliver}
                        onPrintReceipt={setJobToPrint}
                        onViewDetails={setJobToView}
                    />
                </div>
            ) : (
                <div className="flex-1 overflow-y-auto">
                    <StandbyPoolPanel
                        onOpenJob={job => {
                            setJobToView(job);
                        }}
                    />
                </div>
            )}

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
            {standbyReturnJob && standbyReturnJob.standbyLoaner && (
                <StandbyReturnModal
                    job={standbyReturnJob}
                    continuesToDelivery
                    onConfirm={handleStandbyReturnDeliver}
                    onClose={() => setStandbyReturnJob(null)}
                />
            )}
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
