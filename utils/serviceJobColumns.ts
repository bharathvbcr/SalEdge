import { ServiceJob, ServiceJobStatus } from '../types.ts';

export interface ServiceJobColumn {
    title: string;
    status: ServiceJobStatus;
}

export const SERVICE_JOB_COLUMNS: readonly ServiceJobColumn[] = [
    { title: 'Pending', status: ServiceJobStatus.PENDING },
    { title: 'In Progress', status: ServiceJobStatus.IN_PROGRESS },
    { title: 'Waiting for Parts', status: ServiceJobStatus.WAITING_FOR_PARTS },
    { title: 'Sent to Company', status: ServiceJobStatus.SENT_TO_COMPANY },
    { title: 'Ready for Pickup', status: ServiceJobStatus.READY_FOR_PICKUP },
    { title: 'Completed', status: ServiceJobStatus.COMPLETED },
    { title: 'Delivered', status: ServiceJobStatus.DELIVERED },
];

export interface GroupedServiceJobs {
    byStatus: Record<ServiceJobStatus, ServiceJob[]>;
    unknown: ServiceJob[];
}

export function groupServiceJobsByStatus(jobs: readonly ServiceJob[]): GroupedServiceJobs {
    const byStatus = Object.fromEntries(
        SERVICE_JOB_COLUMNS.map(col => [col.status, [] as ServiceJob[]])
    ) as Record<ServiceJobStatus, ServiceJob[]>;
    const unknown: ServiceJob[] = [];

    for (const job of jobs) {
        if (Object.prototype.hasOwnProperty.call(byStatus, job.status)) {
            byStatus[job.status].push(job);
        } else {
            unknown.push(job);
        }
    }

    return { byStatus, unknown };
}

export function getVisibleServiceJobColumns(
    statusFilter?: ServiceJobStatus | ''
): readonly ServiceJobColumn[] {
    if (!statusFilter) {
        return SERVICE_JOB_COLUMNS;
    }
    return SERVICE_JOB_COLUMNS.filter(col => col.status === statusFilter);
}
