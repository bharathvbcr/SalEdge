/** Collections readable by staff accounts (config is projected to exclude admin-only fields). */
export const STAFF_READABLE_KEYS = new Set([
    'inventory',
    'scrapInventory',
    'serviceJobs',
    'transactions',
    'warrantyLogs',
    'inventoryLogs',
    'heldBills',
    'customers',
    'customerProfiles',
    'standbyBatteries',
    'warrantyClaims',
    'reminderLogs',
    'productTypes',
    'appNotifications',
    'notificationSyncKey',
    'config',
]);

/**
 * Strip admin-only configuration fields (such as aiSettings) from config
 * before returning it to non-admin accounts. Keeps firm display details,
 * GST rates, loyalty rules, and sale categories intact.
 */
export function sanitizeConfigForStaff(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return value;
    }
    const raw = value as Record<string, unknown>;
    const result: Record<string, unknown> = { ...raw };
    if (raw.preferences && typeof raw.preferences === 'object' && !Array.isArray(raw.preferences)) {
        const { aiSettings: _omitAi, ...safePrefs } = raw.preferences as Record<string, unknown>;
        result.preferences = safePrefs;
    }
    return result;
}
