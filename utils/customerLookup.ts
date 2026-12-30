import { CustomerProfile, Transaction } from '../types.ts';
import { isNonSaleTransaction } from './transactionStatus.ts';

export interface CustomerRecord {
    name: string;
    phone: string;
    gst?: string;
    address?: string;
    vehicleNo?: string;
    vehicleModel?: string;
    saleCategory?: string;
    lastSeen?: string;
}

export function buildCustomerIndex(
    transactions: Transaction[],
    customerProfiles: CustomerProfile[] = []
): CustomerRecord[] {
    const customerMap = new Map<string, CustomerRecord & { lastSeenDate: number }>();

    customerProfiles.forEach(p => {
        if (!p.name || p.name === 'Walk-in') return;
        const key = `${p.name.toLowerCase().trim()}|${(p.phone || '').trim()}`;
        const dateMs = p.openingBalanceDate ? new Date(p.openingBalanceDate).getTime() : 0;
        customerMap.set(key, {
            name: p.name,
            phone: p.phone || '',
            gst: p.gstin,
            address: p.address,
            lastSeen: p.openingBalanceDate,
            lastSeenDate: Number.isFinite(dateMs) ? dateMs : 0,
        });
    });

    transactions.forEach(t => {
        if (t.customerName === 'Walk-in' || isNonSaleTransaction(t)) return;
        const key = `${t.customerName.toLowerCase().trim()}|${(t.customerPhone || '').trim()}`;
        const dateMs = new Date(t.date).getTime();
        const existing = customerMap.get(key);
        if (!existing || dateMs >= existing.lastSeenDate) {
            customerMap.set(key, {
                name: t.customerName,
                phone: t.customerPhone || existing?.phone || '',
                gst: t.customerGst || existing?.gst,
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
