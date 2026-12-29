import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceJob, ServiceJobStatus } from '../types.ts';
import {
    SERVICE_JOB_COLUMNS,
    getVisibleServiceJobColumns,
    groupServiceJobsByStatus,
} from '../utils/serviceJobColumns.ts';

function makeJob(overrides: Partial<ServiceJob> & { id: string; status: ServiceJobStatus }): ServiceJob {
    return {
        customerName: 'Test Customer',
        customerPhone: '9876543210',
        vehicleDetails: 'Honda City',
        issueDescription: 'Battery charging',
        receivedDate: '2026-01-01T10:00:00.000Z',
        priority: 'Medium',
        ...overrides,
    };
}

describe('SERVICE_JOB_COLUMNS', () => {
    it('covers every ServiceJobStatus enum value in workflow order without duplicates', () => {
        const allEnumStatuses = Object.values(ServiceJobStatus);
        const columnStatuses = SERVICE_JOB_COLUMNS.map(c => c.status);

        assert.equal(columnStatuses.length, 7);
        assert.equal(new Set(columnStatuses).size, allEnumStatuses.length);
        assert.deepEqual(columnStatuses, [
            ServiceJobStatus.PENDING,
            ServiceJobStatus.IN_PROGRESS,
            ServiceJobStatus.WAITING_FOR_PARTS,
            ServiceJobStatus.SENT_TO_COMPANY,
            ServiceJobStatus.READY_FOR_PICKUP,
            ServiceJobStatus.COMPLETED,
            ServiceJobStatus.DELIVERED,
        ]);

        for (const status of allEnumStatuses) {
            assert.ok(columnStatuses.includes(status), `Missing column for status: ${status}`);
        }
    });
});

describe('groupServiceJobsByStatus', () => {
    it('preserves all jobs across all seven ServiceJobStatus values', () => {
        const jobs: ServiceJob[] = Object.values(ServiceJobStatus).map((status, idx) =>
            makeJob({ id: `JOB-${idx + 1}`, status })
        );

        const grouped = groupServiceJobsByStatus(jobs);

        assert.equal(grouped.unknown.length, 0);
        let totalGrouped = 0;
        for (const status of Object.values(ServiceJobStatus)) {
            assert.equal(grouped.byStatus[status].length, 1);
            assert.equal(grouped.byStatus[status][0].status, status);
            totalGrouped += grouped.byStatus[status].length;
        }
        assert.equal(totalGrouped, jobs.length);
    });

    it('initializes empty arrays for all seven statuses when given no jobs', () => {
        const grouped = groupServiceJobsByStatus([]);

        assert.equal(grouped.unknown.length, 0);
        for (const col of SERVICE_JOB_COLUMNS) {
            assert.deepEqual(grouped.byStatus[col.status], []);
        }
    });

    it('places jobs with unknown or legacy status strings into the fallback list', () => {
        const legacyJob = makeJob({
            id: 'JOB-LEGACY',
            status: 'Legacy RMA' as ServiceJobStatus,
        });
        const protoKeyJob = makeJob({
            id: 'JOB-PROTO',
            status: 'toString' as ServiceJobStatus,
        });
        const validJob = makeJob({
            id: 'JOB-VALID',
            status: ServiceJobStatus.SENT_TO_COMPANY,
        });

        const grouped = groupServiceJobsByStatus([legacyJob, validJob, protoKeyJob]);

        assert.deepEqual(grouped.byStatus[ServiceJobStatus.SENT_TO_COMPANY], [validJob]);
        assert.deepEqual(grouped.unknown, [legacyJob, protoKeyJob]);
    });
});

describe('getVisibleServiceJobColumns', () => {
    it('returns all seven columns when no status filter is active', () => {
        assert.equal(getVisibleServiceJobColumns().length, 7);
        assert.equal(getVisibleServiceJobColumns('').length, 7);
    });

    it('narrows columns to the selected status when filtered', () => {
        const visible = getVisibleServiceJobColumns(ServiceJobStatus.SENT_TO_COMPANY);
        assert.deepEqual(visible, [
            { title: 'Sent to Company', status: ServiceJobStatus.SENT_TO_COMPANY },
        ]);
    });
});
