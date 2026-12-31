import type { AppConfig, Firm, ProductType } from '../types.js';

/**
 * Placeholder firms that builds before workspaces showed until an admin saved
 * Settings. They were never written to SQLite, although saved invoices refer to
 * them by id, so the upgrade has to store them.
 */
const LEGACY_PLACEHOLDER_FIRMS: Firm[] = [
    {
        id: 'FIRM001',
        shopDetails: {
            name: 'Usha Traders',
            address: '123 Battery Lane, Charge City, 110011',
            phone: '+91 12345 67890',
            email: 'contact@ushatraders.com',
            gstin: 'YOUR_GSTIN_FOR_USHA',
            invoiceTerms: '1. Goods once sold will not be taken back.\n2. Warranty as per company policy only.\n3. Interest @18% pa will be charged if not paid by due date.'
        },
        financials: {
            taxRegime: 'Regular',
            gstRate: 18,
            currencySymbol: '₹',
            upiId: '',
        }
    },
    {
        id: 'FIRM002',
        shopDetails: {
            name: 'Bharath Battery Care',
            address: '456 Power Street, Charge City, 110011',
            phone: '+91 98765 43210',
            email: 'support@bharathbattery.com',
            gstin: 'YOUR_GSTIN_FOR_BHARATH',
            invoiceTerms: '1. No guarantee on electronics items.\n2. Subject to local jurisdiction.'
        },
        financials: {
            taxRegime: 'Composition',
            gstRate: 1,
            currencySymbol: '₹',
            upiId: '',
        }
    }
];

/** Product types the same builds showed until the list was first edited. */
const LEGACY_PRODUCT_TYPES: ProductType[] = [
    { id: 'PROD001', brandName: 'Amaron', name: '150Ah Tubular Battery', category: 'Inverter', specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' }, defaultGuaranteeMonths: 24, defaultWarrantyMonths: 12, lowStockThreshold: 10 },
    { id: 'PROD002', brandName: 'Exide', name: '100Ah Flat Plate Battery', category: 'Inverter', specifications: { capacity: '100Ah', voltage: '12V', technology: 'Flat Plate', cRating: 'C20' }, defaultGuaranteeMonths: 18, defaultWarrantyMonths: 18, lowStockThreshold: 20 },
    { id: 'PROD003', brandName: 'Luminous', name: '200Ah Solar Battery', category: 'Solar', specifications: { capacity: '200Ah', voltage: '12V', technology: 'Tubular', cRating: 'C10' }, defaultGuaranteeMonths: 36, defaultWarrantyMonths: 24, lowStockThreshold: 15 },
    { id: 'PROD004', brandName: 'Exide', name: '120Ah Battery (Refurbished)', category: 'Inverter', specifications: { capacity: '120Ah', voltage: '12V', technology: 'Flat Plate' }, defaultGuaranteeMonths: 6, defaultWarrantyMonths: 0, lowStockThreshold: 5 },
    { id: 'PROD005', brandName: 'SF Sonic', name: 'Car Battery (DIN60)', category: '4-Wheeler', specifications: { capacity: '60Ah', voltage: '12V', technology: 'SMF' }, defaultGuaranteeMonths: 24, defaultWarrantyMonths: 24, lowStockThreshold: 10 },
    { id: 'PROD006', brandName: 'Exide', name: 'Xplore (2.5Ah 2-Wheeler)', category: '2-Wheeler', specifications: { capacity: '2.5Ah', voltage: '12V', technology: 'SMF' }, defaultGuaranteeMonths: 12, defaultWarrantyMonths: 12, lowStockThreshold: 25 },
    { id: 'PROD007', brandName: 'Amaron', name: 'Rik (100Ah 3-Wheeler)', category: '3-Wheeler', specifications: { capacity: '100Ah', voltage: '12V', technology: 'Flat Plate' }, defaultGuaranteeMonths: 12, defaultWarrantyMonths: 6, lowStockThreshold: 10 },
    { id: 'PROD008', brandName: 'Tata', name: 'Green DIN60 (4-Wheeler)', category: '4-Wheeler', specifications: { capacity: '60Ah', voltage: '12V', technology: 'SMF' }, defaultGuaranteeMonths: 18, defaultWarrantyMonths: 18, lowStockThreshold: 10 },
    { id: 'PROD009', brandName: 'Luminous', name: 'Genus (120Ah Generator)', category: 'Generator', specifications: { capacity: '120Ah', voltage: '12V', technology: 'Flat Plate' }, defaultGuaranteeMonths: 12, defaultWarrantyMonths: 0 },
    { id: 'PROD010', brandName: 'Amaron', name: 'Harvest (90Ah Tractor)', category: 'Other', specifications: { capacity: '90Ah', voltage: '12V', technology: 'Flat Plate' }, defaultGuaranteeMonths: 18, defaultWarrantyMonths: 6 },
    { id: 'PROD011', brandName: 'Luminous', name: 'Inverlast (220Ah Inverter)', category: 'Inverter', specifications: { capacity: '220Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' }, defaultGuaranteeMonths: 30, defaultWarrantyMonths: 18, lowStockThreshold: 8 },
    { id: 'PROD012', brandName: 'Microtek', name: 'Solar 150Ah (C10)', category: 'Solar', specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C10' }, defaultGuaranteeMonths: 60, defaultWarrantyMonths: 0, lowStockThreshold: 5 },
];

/** Restores the client-side defaults that existing books rely on. */
export function backfillLegacyDefaults(live: Record<string, unknown>): Record<string, unknown> {
    const missing: Record<string, unknown> = {};
    const config = live.config as Partial<AppConfig> | undefined;
    if (!Array.isArray(config?.firms) || config.firms.length === 0) {
        missing.config = {
            ...config,
            firms: LEGACY_PLACEHOLDER_FIRMS,
            preferences: { defaultFirmId: LEGACY_PLACEHOLDER_FIRMS[0].id, ...config?.preferences },
        };
    }
    if (!live.productTypes) missing.productTypes = LEGACY_PRODUCT_TYPES;
    return missing;
}
