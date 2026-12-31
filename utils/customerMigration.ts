import {
    CustomerMaster,
    CustomerProfile,
    PaymentVoucher,
    ServiceJob,
    Transaction,
    WarrantyLog,
} from '../types.js';

let idCounter = 0;

export function generateCustomerId(): string {
    idCounter = (idCounter + 1) % 10000;
    const rand = Math.random().toString(36).slice(2, 7);
    return `CUST-${Date.now()}-${idCounter.toString(36)}${rand}`;
}

function fnv1a(text: string, seed: number): string {
    let hash = seed >>> 0;
    for (let i = 0; i < text.length; i += 1) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

/** Same legacy party, same id: devices that run the backfill at the same time must agree. */
function backfillCustomerId(key: string): string {
    return `CUST-${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x1234567)}`;
}

export function normalizeCustomerPhone(phone?: string): string {
    if (!phone) return '';
    const trimmed = phone.trim();
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length === 10) return digits;
    if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
    return trimmed;
}

export function isWalkInName(name?: string): boolean {
    if (!name) return true;
    const lower = name.trim().toLowerCase();
    return lower === '' || lower === 'walk-in' || lower === 'walk in' || lower === 'walk-in customer';
}

export function legacyCustomerKey(name: string, phone?: string): string {
    return `${name.trim().toLowerCase()}|${normalizeCustomerPhone(phone)}`;
}

export interface CustomerMigrationInput {
    customers: CustomerMaster[];
    customerProfiles: CustomerProfile[];
    transactions: Transaction[];
    serviceJobs: ServiceJob[];
    warrantyLogs: WarrantyLog[];
    paymentVouchers: PaymentVoucher[];
}

export interface CustomerMigrationResult {
    changed: boolean;
    customersChanged: boolean;
    transactionsChanged: boolean;
    serviceJobsChanged: boolean;
    warrantyLogsChanged: boolean;
    paymentVouchersChanged: boolean;
    customers: CustomerMaster[];
    transactions: Transaction[];
    serviceJobs: ServiceJob[];
    warrantyLogs: WarrantyLog[];
    paymentVouchers: PaymentVoucher[];
}

/** Active master matching a typed name/phone: the phone decides, else an exact phone-less name. */
export function findMatchingCustomer(
    customers: CustomerMaster[],
    name: string,
    phone?: string
): CustomerMaster | undefined {
    const active = customers.filter(c => !c.deletedAt);
    const normPhone = normalizeCustomerPhone(phone);
    const key = legacyCustomerKey(name, normPhone);
    return active.find(c => legacyCustomerKey(c.name, c.phone) === key)
        ?? (normPhone ? active.find(c => normalizeCustomerPhone(c.phone) === normPhone) : undefined);
}

/**
 * Idempotent backfill migration that promotes legacy name|phone customer data
 * into first-class CustomerMaster records with stable `customerId` references
 * across transactions, service jobs, warranty logs, and payment vouchers.
 *
 * Historical invoice snapshots (`customerName`, `customerPhone`, `customerGst`,
 * `billingAddress`) are never overwritten.
 */
export function migrateCustomerData(input: CustomerMigrationInput): CustomerMigrationResult {
    const nowIso = new Date().toISOString();
    const workingCustomers: CustomerMaster[] = input.customers.map(c => ({ ...c }));
    let customersChanged = false;

    const byId = new Map<string, CustomerMaster>();
    const byLegacyKey = new Map<string, CustomerMaster>();
    const byPhone = new Map<string, CustomerMaster>();
    const byNameOnly = new Map<string, CustomerMaster>();
    const deletedKeys = new Set<string>();

    const indexCustomer = (c: CustomerMaster) => {
        byId.set(c.id, c);
        const normPhone = normalizeCustomerPhone(c.phone);
        if (c.deletedAt) {
            deletedKeys.add(legacyCustomerKey(c.name, normPhone));
            return;
        }
        byLegacyKey.set(legacyCustomerKey(c.name, normPhone), c);
        if (normPhone) {
            if (!byPhone.has(normPhone)) byPhone.set(normPhone, c);
        } else {
            const normName = c.name.trim().toLowerCase();
            if (normName && !byNameOnly.has(normName)) byNameOnly.set(normName, c);
        }
    };

    workingCustomers.forEach(indexCustomer);

    const findOrCreateCustomer = (params: {
        existingId?: string;
        name?: string;
        phone?: string;
        address?: string;
        gstin?: string;
        vehicleNumber?: string;
        vehicleModel?: string;
        saleCategory?: string;
        creditLimit?: number;
        customPrices?: CustomerProfile['customPrices'];
        notes?: string;
        createdAt?: string;
    }): CustomerMaster | null => {
        if (params.existingId && byId.has(params.existingId)) {
            return byId.get(params.existingId)!;
        }
        const trimmedName = (params.name || '').trim();
        if (isWalkInName(trimmedName)) return null;

        const normPhone = normalizeCustomerPhone(params.phone);
        const key = legacyCustomerKey(trimmedName, normPhone);

        let match = byLegacyKey.get(key);
        if (!match && normPhone) {
            match = byPhone.get(normPhone);
        }
        if (!match && !normPhone) {
            match = byNameOnly.get(trimmedName.toLowerCase());
        }

        if (match) {
            let updated = false;
            if (!match.phone && normPhone) { match.phone = normPhone; updated = true; }
            if (!match.address && params.address) { match.address = params.address; updated = true; }
            if (!match.gstin && params.gstin) { match.gstin = params.gstin; updated = true; }
            if (!match.vehicleNumber && params.vehicleNumber) { match.vehicleNumber = params.vehicleNumber; updated = true; }
            if (!match.vehicleModel && params.vehicleModel) { match.vehicleModel = params.vehicleModel; updated = true; }
            if (!match.saleCategory && params.saleCategory) { match.saleCategory = params.saleCategory; updated = true; }
            if (match.creditLimit === undefined && params.creditLimit !== undefined) { match.creditLimit = params.creditLimit; updated = true; }
            if ((!match.customPrices || match.customPrices.length === 0) && params.customPrices && params.customPrices.length > 0) {
                match.customPrices = params.customPrices;
                updated = true;
            }
            if (!match.notes && params.notes) { match.notes = params.notes; updated = true; }
            if (updated) {
                match.updatedAt = nowIso;
                customersChanged = true;
                indexCustomer(match);
            }
            return match;
        }

        const created: CustomerMaster = {
            id: byId.has(backfillCustomerId(key)) ? generateCustomerId() : backfillCustomerId(key),
            name: trimmedName,
            phone: normPhone,
            address: params.address || undefined,
            gstin: params.gstin || undefined,
            vehicleNumber: params.vehicleNumber || undefined,
            vehicleModel: params.vehicleModel || undefined,
            saleCategory: params.saleCategory || undefined,
            creditLimit: params.creditLimit,
            customPrices: params.customPrices && params.customPrices.length > 0 ? params.customPrices : undefined,
            notes: params.notes || undefined,
            createdAt: params.createdAt || nowIso,
            updatedAt: nowIso,
        };
        workingCustomers.push(created);
        indexCustomer(created);
        customersChanged = true;
        return created;
    };

    // 1. Merge legacy CustomerProfiles first so credit limits & custom prices carry over
    input.customerProfiles.forEach(profile => {
        if (deletedKeys.has(legacyCustomerKey(profile.name, profile.phone))) return;
        findOrCreateCustomer({
            existingId: byId.has(profile.id) ? profile.id : undefined,
            name: profile.name,
            phone: profile.phone,
            creditLimit: profile.creditLimit,
            customPrices: profile.customPrices,
            notes: profile.notes,
        });
    });

    // 2. Backfill transactions (preserve historical invoice display snapshots!)
    let transactionsChanged = false;
    const migratedTransactions = input.transactions.map(t => {
        if (t.customerId && byId.has(t.customerId)) return t;
        const customer = findOrCreateCustomer({
            existingId: t.customerId,
            name: t.customerName,
            phone: t.customerPhone,
            address: t.billingAddress,
            gstin: t.customerGst,
            vehicleNumber: t.vehicleNumber,
            vehicleModel: t.vehicleModel,
            saleCategory: t.saleCategory,
            createdAt: t.date,
        });
        if (!customer || t.customerId === customer.id) return t;
        transactionsChanged = true;
        return { ...t, customerId: customer.id };
    });

    // 3. Backfill service jobs
    let serviceJobsChanged = false;
    const migratedServiceJobs = input.serviceJobs.map(j => {
        if (j.customerId && byId.has(j.customerId)) return j;
        const customer = findOrCreateCustomer({
            existingId: j.customerId,
            name: j.customerName,
            phone: j.customerPhone,
            createdAt: j.receivedDate,
        });
        if (!customer || j.customerId === customer.id) return j;
        serviceJobsChanged = true;
        return { ...j, customerId: customer.id };
    });

    // 4. Backfill warranty logs (prefer linked transaction's customerId when available)
    const txCustomerById = new Map<string, string>();
    migratedTransactions.forEach(t => {
        if (t.customerId) txCustomerById.set(t.id, t.customerId);
    });

    let warrantyLogsChanged = false;
    const migratedWarrantyLogs = input.warrantyLogs.map(w => {
        if (w.customerId && byId.has(w.customerId)) return w;
        const fromTx = txCustomerById.get(w.transactionId);
        const customer = findOrCreateCustomer({
            existingId: w.customerId || fromTx,
            name: w.customerName,
            phone: w.customerPhone,
            vehicleNumber: w.vehicleNumber,
            vehicleModel: w.vehicleModel,
            saleCategory: w.saleCategory,
            createdAt: w.saleDate,
        });
        if (!customer || w.customerId === customer.id) return w;
        warrantyLogsChanged = true;
        return { ...w, customerId: customer.id };
    });

    // 5. Backfill payment vouchers (partyType === 'Customer')
    let paymentVouchersChanged = false;
    const migratedVouchers = input.paymentVouchers.map(v => {
        if (v.partyType !== 'Customer') return v;
        if (v.partyId && byId.has(v.partyId)) return v;

        let parsedName = v.partyName || '';
        let parsedPhone = '';
        if (v.partyId && v.partyId.includes('|')) {
            const [rawName, rawPhone] = v.partyId.split('|');
            if (!parsedName) parsedName = rawName || '';
            parsedPhone = rawPhone || '';
        }

        const customer = findOrCreateCustomer({
            name: parsedName,
            phone: parsedPhone,
            createdAt: v.date,
        });
        if (!customer || v.partyId === customer.id) return v;
        paymentVouchersChanged = true;
        return { ...v, partyId: customer.id };
    });

    const changed =
        customersChanged ||
        transactionsChanged ||
        serviceJobsChanged ||
        warrantyLogsChanged ||
        paymentVouchersChanged;

    return {
        changed,
        customersChanged,
        transactionsChanged,
        serviceJobsChanged,
        warrantyLogsChanged,
        paymentVouchersChanged,
        customers: customersChanged ? workingCustomers : input.customers,
        transactions: transactionsChanged ? migratedTransactions : input.transactions,
        serviceJobs: serviceJobsChanged ? migratedServiceJobs : input.serviceJobs,
        warrantyLogs: warrantyLogsChanged ? migratedWarrantyLogs : input.warrantyLogs,
        paymentVouchers: paymentVouchersChanged ? migratedVouchers : input.paymentVouchers,
    };
}
