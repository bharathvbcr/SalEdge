import { Page, UserRole } from '../types.ts';

/** Pages staff can access — focused on day-to-day shop operations. */
export const STAFF_PAGES: readonly Page[] = [
    'Dashboard',
    'Sales',
    'Mobile',
    'Products',
    'Charging Services',
    'Customers',
    'Warranty',
    'Support',
];

export const ADMIN_ONLY_PAGES: readonly Page[] = [
    'Purchases',
    'Banking',
    'Expenses',
    'Reports',
    'Settings',
];

export function isPageAllowed(role: UserRole | null | undefined, page: Page): boolean {
    if (role === 'admin') return true;
    if (role === 'staff') return STAFF_PAGES.includes(page);
    return false;
}

export interface DefaultPageOptions {
    mobile?: boolean;
    requestedPage?: Page | null;
}

export function getDefaultPage(role: UserRole | null, options?: DefaultPageOptions): Page {
    if (options?.requestedPage && isPageAllowed(role, options.requestedPage)) {
        return options.requestedPage;
    }
    if (options?.mobile && isPageAllowed(role, 'Mobile')) {
        return 'Mobile';
    }
    return role === 'staff' ? 'Sales' : 'Dashboard';
}
