import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Page, UserRole } from '../types.ts';
import {
    ADMIN_ONLY_PAGES,
    STAFF_PAGES,
    getDefaultPage,
    isPageAllowed,
} from '../utils/roleAccess.ts';

const ALL_PAGES: readonly Page[] = [...STAFF_PAGES, ...ADMIN_ONLY_PAGES];

describe('roleAccess: isPageAllowed fail-closed behavior', () => {
    it('returns false for null role on every page', () => {
        for (const page of ALL_PAGES) {
            assert.equal(
                isPageAllowed(null, page),
                false,
                `Expected isPageAllowed(null, '${page}') to be false`,
            );
        }
    });

    it('returns false for undefined role on every page', () => {
        for (const page of ALL_PAGES) {
            assert.equal(
                isPageAllowed(undefined, page),
                false,
                `Expected isPageAllowed(undefined, '${page}') to be false`,
            );
        }
    });

    it('returns false for unrecognized roles on every page', () => {
        const bogusRoles = ['superadmin', 'guest', '', 'ADMIN', 'Staff'] as unknown as UserRole[];
        for (const bogus of bogusRoles) {
            for (const page of ALL_PAGES) {
                assert.equal(
                    isPageAllowed(bogus, page),
                    false,
                    `Expected isPageAllowed('${String(bogus)}', '${page}') to be false`,
                );
            }
        }
    });

    it('allows admin on every page', () => {
        for (const page of ALL_PAGES) {
            assert.equal(isPageAllowed('admin', page), true);
        }
    });

    it('allows staff only on STAFF_PAGES and denies ADMIN_ONLY_PAGES', () => {
        for (const page of STAFF_PAGES) {
            assert.equal(isPageAllowed('staff', page), true);
        }
        for (const page of ADMIN_ONLY_PAGES) {
            assert.equal(isPageAllowed('staff', page), false);
        }
    });

    it('getDefaultPage respects requestedPage only when allowed for role', () => {
        assert.equal(getDefaultPage('staff', { requestedPage: 'Expenses' }), 'Sales');
        assert.equal(getDefaultPage('staff', { requestedPage: 'Products' }), 'Products');
        assert.equal(getDefaultPage('admin', { requestedPage: 'Expenses' }), 'Expenses');
        assert.equal(getDefaultPage(null, { requestedPage: 'Settings' }), 'Dashboard');
    });
});
