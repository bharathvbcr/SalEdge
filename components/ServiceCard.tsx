



import React from 'react';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import { hasActiveLoaner, isStandbyLoanerOverdue } from '../utils/standbyPool.ts';

interface ServiceCardProps {
    job: ServiceJob;
    onSetCharge: (job: ServiceJob) => void;
    onDeliver: (job: ServiceJob) => void;
    onViewDetails: (job: ServiceJob) => void;
}

export const ServiceCard: React.FC<ServiceCardProps> = ({ job, onSetCharge, onDeliver, onViewDetails }) => {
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
            onClick={() => onViewDetails(job)}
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

            {(job.standbyLoaner || job.loanerItemDetails) && (
                <div className={`mb-2 p-2 rounded text-xs border ${
                    isStandbyLoanerOverdue(job)
                        ? 'bg-status-red-bg border-negative/30 text-status-red-text'
                        : 'bg-status-blue-bg border-status-blue-text/20 text-text-primary'
                }`}>
                    <div className="flex items-center justify-between gap-1">
                        <span className="font-semibold text-status-blue-text">Standby:</span>
                        {isStandbyLoanerOverdue(job) && (
                            <span className="font-bold text-[10px] uppercase px-1.5 py-0.5 rounded bg-red-600 text-white">Overdue</span>
                        )}
                        {!hasActiveLoaner(job) && (
                            <span className="font-semibold text-[10px] uppercase px-1.5 py-0.5 rounded bg-status-green-bg text-status-green-text">Returned</span>
                        )}
                    </div>
                    <div className="text-text-primary font-medium truncate">
                        {job.standbyLoaner ? `${job.standbyLoaner.label} (${job.standbyLoaner.serialNumber})` : job.loanerItemDetails}
                    </div>
                    {job.standbyLoaner && job.standbyLoaner.depositAmount > 0 && (
                        <div className="mt-0.5 text-[11px] text-text-secondary">
                            Deposit: ₹{job.standbyLoaner.depositAmount.toLocaleString('en-IN')} · {job.standbyLoaner.depositStatus}
                        </div>
                    )}
                    {job.status === ServiceJobStatus.COMPLETED && hasActiveLoaner(job) && (
                        <div className="mt-1 text-negative font-bold animate-pulse">Ensure Return & Deposit Settlement!</div>
                    )}
                </div>
            )}

            <div className="flex justify-between items-center text-xs text-text-muted">
                <span>{timeSince(job.receivedDate)}</span>
                {job.assignedTo && <span>To: {job.assignedTo}</span>}
            </div>
            {job.status === ServiceJobStatus.COMPLETED && (
                 <button 
                    onClick={(e) => { e.stopPropagation(); onDeliver(job); }} 
                    className="mt-3 w-full btn-success py-1.5 text-sm font-bold"
                >
                    Mark Delivered & Print
                </button>
            )}
            {job.status !== ServiceJobStatus.COMPLETED && job.status !== ServiceJobStatus.DELIVERED && (
                 <button 
                    onClick={(e) => { e.stopPropagation(); onSetCharge(job); }} 
                    className="mt-3 w-full text-center btn-primary py-1.5 text-sm opacity-0 group-hover:opacity-100 transition-opacity"
                >
                    Mark Complete
                </button>
            )}
        </div>
    );
};
