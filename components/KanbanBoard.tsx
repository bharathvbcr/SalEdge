
import React, { useMemo, useState } from 'react';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import { ServiceCard } from './ServiceCard.tsx';
import {
    getVisibleServiceJobColumns,
    groupServiceJobsByStatus,
} from '../utils/serviceJobColumns.ts';

interface KanbanBoardProps {
    jobs: ServiceJob[];
    statusFilter?: ServiceJobStatus | '';
    onStatusChange: (jobId: string, newStatus: ServiceJobStatus) => void;
    onSetCharge: (job: ServiceJob) => void;
    onDeliver: (job: ServiceJob) => void;
    onPrintReceipt: (job: ServiceJob) => void;
    onViewDetails: (job: ServiceJob) => void;
}

const KanbanColumn: React.FC<{
    title: string;
    status?: ServiceJobStatus;
    jobs: ServiceJob[];
    onStatusChange: (jobId: string, newStatus: ServiceJobStatus) => void;
    onSetCharge: (job: ServiceJob) => void;
    onDeliver: (job: ServiceJob) => void;
    onPrintReceipt: (job: ServiceJob) => void;
    onViewDetails: (job: ServiceJob) => void;
    onDrop?: (e: React.DragEvent, status: ServiceJobStatus) => void;
}> = ({ title, status, jobs, onStatusChange, onSetCharge, onDeliver, onPrintReceipt, onViewDetails, onDrop }) => {
    const [isDragOver, setIsDragOver] = useState(false);
    const canDrop = Boolean(status && onDrop);

    const handleDragOver = (e: React.DragEvent) => {
        if (!canDrop) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setIsDragOver(true);
    };

    const handleDragLeave = () => {
        if (!canDrop) return;
        setIsDragOver(false);
    };

    const handleDrop = (e: React.DragEvent) => {
        if (!status || !onDrop) return;
        setIsDragOver(false);
        onDrop(e, status);
    };

    return (
        <div 
            className={`kanban-column ${isDragOver ? 'drag-over' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <h3 className="font-bold text-text-primary mb-3 px-1 flex justify-between items-center">
                <span>{title}</span>
                <span className="bg-bg-tertiary text-xs py-1 px-2.5 rounded-full font-semibold text-text-muted">{jobs.length}</span>
            </h3>
            <div className="flex-1 overflow-y-auto space-y-3 pr-1 min-h-[120px]">
                {jobs.length > 0 ? jobs.map(job => (
                    <ServiceCard 
                        key={job.id} 
                        job={job} 
                        onStatusChange={onStatusChange}
                        onSetCharge={onSetCharge}
                        onDeliver={onDeliver}
                        onPrintReceipt={onPrintReceipt}
                        onViewDetails={onViewDetails}
                    />
                )) : (
                    <div className="flex items-center justify-center h-24 border-2 border-dashed border-border-color rounded-lg opacity-60">
                        <p className="text-sm text-text-muted">Drop items here</p>
                    </div>
                )}
            </div>
        </div>
    );
};

export const KanbanBoard: React.FC<KanbanBoardProps> = ({ jobs, statusFilter = '', onStatusChange, onSetCharge, onDeliver, onPrintReceipt, onViewDetails }) => {
    
    const handleDrop = (e: React.DragEvent, status: ServiceJobStatus) => {
        const jobId = e.dataTransfer.getData('jobId');
        if (jobId) {
            onStatusChange(jobId, status);
        }
    };

    const columns = useMemo(() => getVisibleServiceJobColumns(statusFilter), [statusFilter]);
    const grouped = useMemo(() => groupServiceJobsByStatus(jobs), [jobs]);

    return (
        <div className="flex gap-4 h-full pb-4 overflow-x-auto">
            {columns.map(col => (
                <KanbanColumn
                    key={col.status}
                    title={col.title}
                    status={col.status}
                    jobs={grouped.byStatus[col.status]}
                    onStatusChange={onStatusChange}
                    onSetCharge={onSetCharge}
                    onDeliver={onDeliver}
                    onPrintReceipt={onPrintReceipt}
                    onViewDetails={onViewDetails}
                    onDrop={handleDrop}
                />
            ))}
            {!statusFilter && grouped.unknown.length > 0 && (
                <KanbanColumn
                    key="__unknown__"
                    title="Other Status"
                    jobs={grouped.unknown}
                    onStatusChange={onStatusChange}
                    onSetCharge={onSetCharge}
                    onDeliver={onDeliver}
                    onPrintReceipt={onPrintReceipt}
                    onViewDetails={onViewDetails}
                />
            )}
        </div>
    );
};
