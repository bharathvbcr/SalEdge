



import React, { useId } from 'react';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import { needsLoanerReturn } from '../utils/serviceJobGuards.ts';

interface ServiceCardProps {
    job: ServiceJob;
    onStatusChange: (jobId: string, newStatus: ServiceJobStatus) => void;
    onSetCharge: (job: ServiceJob) => void;
    onDeliver: (job: ServiceJob) => void;
    onPrintReceipt: (job: ServiceJob) => void;
    onViewDetails: (job: ServiceJob) => void;
}

const STAGE_OPTIONS: { label: string; value: ServiceJobStatus }[] = [
    { label: 'Pending', value: ServiceJobStatus.PENDING },
    { label: 'In Progress', value: ServiceJobStatus.IN_PROGRESS },
    { label: 'Completed', value: ServiceJobStatus.COMPLETED },
    { label: 'Delivered', value: ServiceJobStatus.DELIVERED },
];

export const ServiceCard: React.FC<ServiceCardProps> = ({ job, onStatusChange, onSetCharge, onDeliver, onPrintReceipt, onViewDetails }) => {
    const stageSelectId = useId();
    const timeSince = (dateString: string) => {
        const date = new Date(dateString);
        const seconds = Math.floor((new Date().getTime() - date.getTime()) / 1000);
        let interval = seconds / 86400;
        if (interval > 1) return Math.floor(interval) + "d ago";
        interval = seconds / 3600;
        if (interval > 1) return Math.floor(interval) + "h ago";
        return "Recent";
    }
    
    const handleDragStart = (e: React.DragEvent) => {
        e.dataTransfer.setData('jobId', job.id);
        e.dataTransfer.effectAllowed = "move";
    };

    const handleStageChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
        e.stopPropagation();
        const nextStatus = e.target.value as ServiceJobStatus;
        if (nextStatus === job.status) return;
        if (nextStatus === ServiceJobStatus.DELIVERED) {
            onDeliver(job);
        } else {
            onStatusChange(job.id, nextStatus);
        }
    };

    const priorityColors = {
        Low: 'bg-status-blue-bg text-status-blue-text border-status-blue-text/20',
        Medium: 'bg-status-yellow-bg text-status-yellow-text border-status-yellow-text/20',
        High: 'bg-status-red-bg text-status-red-text border-status-red-text/20'
    };

    return (
        <div 
            draggable
            onDragStart={handleDragStart}
            className="card p-3 cursor-grab active:cursor-grabbing hover:border-brand-red/40 hover:shadow-md transition-all select-none group bg-bg-tertiary"
        >
            <button
                type="button"
                onClick={() => onViewDetails(job)}
                className="w-full text-left bg-transparent border-0 p-0 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-red"
                aria-label={`View details for ${job.customerName} (${job.id})`}
            >
                <div className="flex justify-between items-start mb-2">
                    <span className={`text-xs px-2 py-0.5 rounded-full border ${priorityColors[job.priority || 'Medium']}`}>
                        {job.priority || 'Medium'}
                    </span>
                    <p className="text-xs font-mono text-text-muted group-hover:text-text-primary transition-colors">{job.id}</p>
                </div>
                <p className="font-bold text-text-primary text-sm mb-1">{job.customerName}</p>
                <p className="text-xs text-text-secondary mb-2">{job.vehicleDetails || 'N/A'}</p>
                <p className="text-sm text-text-primary mb-3 line-clamp-2 bg-bg-secondary p-2 rounded border border-border-color/50">{job.issueDescription}</p>
                
                {job.warrantyClaim && (
                     <div className="mb-2 p-1.5 bg-orange-50 border border-orange-100 rounded text-xs text-orange-800 font-medium">
                        CLAIM: {job.warrantyClaim.companyName}
                    </div>
                )}

                {job.loanerItemDetails && (
                    <div className="mb-2 p-1.5 bg-blue-50 border border-blue-100 rounded text-xs">
                        <span className="font-semibold text-blue-800">Standby:</span> <span className="text-blue-700">{job.loanerItemDetails}</span>
                        {job.status === ServiceJobStatus.COMPLETED && needsLoanerReturn(job) && (
                            <div className="mt-1 text-red-600 font-bold animate-pulse">Ensure Return!</div>
                        )}
                    </div>
                )}

                <div className="flex justify-between items-center text-xs text-text-muted">
                    <span>{timeSince(job.receivedDate)}</span>
                    {job.assignedTo && <span>To: {job.assignedTo}</span>}
                </div>
            </button>

            <div
                className="mt-3 pt-2 border-t border-border-color/60 flex items-center gap-2"
                onClick={(e) => e.stopPropagation()}
            >
                <label
                    htmlFor={stageSelectId}
                    className="text-xs font-medium text-text-muted whitespace-nowrap"
                >
                    Stage
                </label>
                <select
                    id={stageSelectId}
                    value={job.status}
                    onChange={handleStageChange}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={`Change stage for ${job.customerName} (${job.id})`}
                    className="form-input py-1 px-2 text-xs flex-1"
                >
                    {STAGE_OPTIONS.map(option => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            </div>

            {job.status === ServiceJobStatus.COMPLETED && (
                 <button 
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onDeliver(job); }} 
                    className="mt-2.5 w-full btn-success py-1.5 text-sm font-bold"
                >
                    Deliver &amp; Settle
                </button>
            )}
            {job.status === ServiceJobStatus.DELIVERED && (
                <div className="mt-3 space-y-1.5">
                    {(job.paymentStatus || job.chargeAmount !== undefined) && (
                        <div className="flex items-center justify-between text-xs">
                            <span className={`px-2 py-0.5 rounded-full font-semibold ${
                                job.paymentStatus === 'Due'
                                    ? 'bg-status-yellow-bg text-status-yellow-text'
                                    : 'bg-status-green-bg text-status-green-text'
                            }`}>
                                {(job.chargeAmount ?? 0) <= 0
                                    ? 'No Charge'
                                    : job.paymentStatus === 'Due'
                                        ? 'Due'
                                        : job.paymentMethod || 'Paid'}
                            </span>
                            {job.chargeAmount !== undefined && (
                                <span className="font-semibold text-text-primary">₹{job.chargeAmount.toFixed(2)}</span>
                            )}
                        </div>
                    )}
                    <button
                        onClick={(e) => { e.stopPropagation(); onPrintReceipt(job); }}
                        className="w-full btn-secondary py-1.5 text-xs font-semibold"
                    >
                        Reprint Receipt
                    </button>
                </div>
            )}
            {job.status !== ServiceJobStatus.COMPLETED && job.status !== ServiceJobStatus.DELIVERED && (
                 <button 
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onSetCharge(job); }} 
                    className="mt-2.5 w-full text-center btn-primary py-1.5 text-sm"
                >
                    Mark Complete
                </button>
            )}
        </div>
    );
};
