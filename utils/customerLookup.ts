import { CustomerMaster, Transaction } from '../types.ts';
import { legacyCustomerKey, normalizeCustomerPhone } from './customerMigration.ts';
import { isNonSaleTransaction } from './transactionStatus.ts';

export interface CustomerRecord {
    id?: string;
    name: string;
    phone: string;
    gst?: string;
    placeOfSupply?: string;
    address?: string;
    vehicleNo?: string;
    vehicleModel?: string;
    saleCategory?: string;
    lastSeen?: string;
}

export function buildCustomerIndex(transactions: Transaction[], masterCustomers: CustomerMaster[] = []): CustomerRecord[] {
    const customerMap = new Map<string, CustomerRecord & { lastSeenDate: number }>();

    // Track last seen date per customerId from non-quotation transactions
    const lastSeenById = new Map<string, { date: string; ms: number }>();
    transactions.forEach(t => {
        if (isNonSaleTransaction(t) || !t.customerId) return;
        const ms = new Date(t.date).getTime();
        const prev = lastSeenById.get(t.customerId);
        if (!prev || ms > prev.ms) {
            lastSeenById.set(t.customerId, { date: t.date, ms });
        }
    });

    // 1. Master customers are the primary source of truth (including new & phone-less customers)
    masterCustomers.forEach(c => {
        const seen = lastSeenById.get(c.id);
        const lastSeenDate = seen?.ms ?? new Date(c.updatedAt || c.createdAt || 0).getTime();
        customerMap.set(c.id, {
            id: c.id,
            name: c.name,
            phone: c.phone || '',
            gst: c.gstin,
            address: c.address,
            vehicleNo: c.vehicleNumber,
            vehicleModel: c.vehicleModel,
            saleCategory: c.saleCategory,
            lastSeen: seen?.date ?? c.createdAt,
            lastSeenDate,
        });
    });

    const masterKeys = new Set(masterCustomers.map(c => legacyCustomerKey(c.name, c.phone)));
    const masterPhones = new Set(masterCustomers.map(c => normalizeCustomerPhone(c.phone)).filter(Boolean));

    // 2. Fallback for any unmigrated transactions without a matching master customer
    transactions.forEach(t => {
        if (t.customerName === 'Walk-in' || isNonSaleTransaction(t)) return;
        if (t.customerId && customerMap.has(t.customerId)) return;
        // Unlinked rows for a customer already listed above would show up twice.
        if (masterKeys.has(legacyCustomerKey(t.customerName, t.customerPhone))) return;
        if (masterPhones.has(normalizeCustomerPhone(t.customerPhone))) return;
        const key = t.customerId || `${t.customerName.toLowerCase()}|${t.customerPhone || ''}`;
        const dateMs = new Date(t.date).getTime();
        const existing = customerMap.get(key);
        if (!existing || dateMs >= existing.lastSeenDate) {
            customerMap.set(key, {
                id: t.customerId,
                name: t.customerName,
                phone: t.customerPhone || existing?.phone || '',
                gst: t.customerGst || existing?.gst,
                placeOfSupply: t.placeOfSupply || existing?.placeOfSupply,
                address: t.billingAddress || existing?.address,
                vehicleNo: t.vehicleNumber || existing?.vehicleNo,
                vehicleModel: t.vehicleModel || existing?.vehicleModel,
                saleCategory: t.saleCategory || existing?.saleCategory,
                lastSeen: t.date,
                lastSeenDate: dateMs,
            });
        }
    });

    return Array.from(customerMap.values())
        .sort((a, b) => (b.lastSeenDate ?? 0) - (a.lastSeenDate ?? 0))
        .map(({ lastSeenDate: _, ...rest }) => rest);
}

export function searchCustomers(customers: CustomerRecord[], query: string): CustomerRecord[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const lower = trimmed.toLowerCase();
    const digits = trimmed.replace(/\D/g, '');

    return customers.filter(c => {
        if (c.name.toLowerCase().includes(lower)) return true;
        if (digits.length >= 3 && c.phone.includes(digits)) return true;
        if (digits.length === 10 && c.phone === digits) return true;
        return false;
    }).slice(0, 8);
}

export function findCustomerByPhone(customers: CustomerRecord[], phone: string): CustomerRecord | undefined {
    const digits = phone.replace(/\D/g, '');
    if (digits.length !== 10) return undefined;
    return customers.find(c => c.phone === digits);
}
