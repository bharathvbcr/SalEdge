import { WarrantyLog, WarrantyProRataDetails } from '../types.ts';
import { isOnOrBeforeDay } from './warrantyDates.ts';

export interface ProRataSlab {
    /** Inclusive maximum elapsed month for this slab (e.g. 24 means up to 24 months). */
    maxElapsedMonths: number;
    /** Discount percentage off basis price (MRP or sale price). */
    discountPercent: number;
    label: string;
}

export interface BrandProRataRule {
    id: string;
    label: string;
    brandKeywords: string[];
    slabs: ProRataSlab[];
}

export const DEFAULT_PRO_RATA_RULES: BrandProRataRule[] = [
    {
        id: 'standard',
        label: 'Standard Industry Slabs',
        brandKeywords: [],
        slabs: [
            { maxElapsedMonths: 24, discountPercent: 50, label: 'Up to 24 mo (50% off)' },
            { maxElapsedMonths: 36, discountPercent: 35, label: '25–36 mo (35% off)' },
            { maxElapsedMonths: 48, discountPercent: 25, label: '37–48 mo (25% off)' },
            { maxElapsedMonths: 60, discountPercent: 15, label: '49–60 mo (15% off)' },
        ],
    },
    {
        id: 'exide',
        label: 'Exide Slabs',
        brandKeywords: ['exide'],
        slabs: [
            { maxElapsedMonths: 24, discountPercent: 55, label: 'Exide ≤24 mo (55% off)' },
            { maxElapsedMonths: 36, discountPercent: 40, label: 'Exide 25–36 mo (40% off)' },
            { maxElapsedMonths: 48, discountPercent: 25, label: 'Exide 37–48 mo (25% off)' },
            { maxElapsedMonths: 60, discountPercent: 15, label: 'Exide 49–60 mo (15% off)' },
        ],
    },
    {
        id: 'amaron',
        label: 'Amaron Slabs',
        brandKeywords: ['amaron', 'amara raja'],
        slabs: [
            { maxElapsedMonths: 24, discountPercent: 50, label: 'Amaron ≤24 mo (50% off)' },
            { maxElapsedMonths: 36, discountPercent: 35, label: 'Amaron 25–36 mo (35% off)' },
            { maxElapsedMonths: 48, discountPercent: 20, label: 'Amaron 37–48 mo (20% off)' },
            { maxElapsedMonths: 60, discountPercent: 10, label: 'Amaron 49–60 mo (10% off)' },
        ],
    },
    {
        id: 'luminous',
        label: 'Luminous Slabs',
        brandKeywords: ['luminous'],
        slabs: [
            { maxElapsedMonths: 30, discountPercent: 45, label: 'Luminous ≤30 mo (45% off)' },
            { maxElapsedMonths: 42, discountPercent: 30, label: 'Luminous 31–42 mo (30% off)' },
            { maxElapsedMonths: 54, discountPercent: 20, label: 'Luminous 43–54 mo (20% off)' },
            { maxElapsedMonths: 66, discountPercent: 10, label: 'Luminous 55–66 mo (10% off)' },
        ],
    },
];

/**
 * Computes elapsed whole/ceiling calendar months from saleDate to asOfDate.
 * Any partial month beyond the exact anniversary day counts as the next started month,
 * matching standard Indian battery OEM pro-rata slab schedules.
 */
export function computeElapsedMonths(saleDate: string | Date, asOfDate: string | Date = new Date()): number {
    const start = typeof saleDate === 'string' ? new Date(saleDate) : saleDate;
    const end = typeof asOfDate === 'string' ? new Date(asOfDate) : asOfDate;
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0;
    if (end.getTime() <= start.getTime()) return 0;

    let months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    if (end.getDate() > start.getDate()) {
        months += 1;
    }
    return Math.max(0, months);
}

export function detectBrandRule(productName: string | undefined, rules: BrandProRataRule[] = DEFAULT_PRO_RATA_RULES): BrandProRataRule {
    const lower = (productName || '').toLowerCase();
    const matched = rules.find(rule =>
        rule.brandKeywords.length > 0 && rule.brandKeywords.some(kw => lower.includes(kw.toLowerCase()))
    );
    return matched ?? rules[0] ?? DEFAULT_PRO_RATA_RULES[0];
}

export interface ProRataCalculationInput {
    warrantyLog: WarrantyLog;
    basisPrice: number;
    mode: 'slab' | 'linear' | 'manual';
    asOfDate?: string | Date;
    brandRuleId?: string;
    customRules?: BrandProRataRule[];
    /** Used when mode === 'manual'. Either discountPercent or customerPayable may be supplied. */
    manualDiscountPercent?: number;
    manualCustomerPayable?: number;
    overrideReason?: string;
}

export interface ProRataCalculationResult extends WarrantyProRataDetails {
    guaranteeMonths: number;
    warrantyMonths: number;
    discountAmount: number;
    isWithinGuarantee: boolean;
    isWithinProRata: boolean;
    isExpired: boolean;
}

const roundRupee = (n: number) => Math.max(0, Math.round(n));
const clampPercent = (n: number) => Math.max(0, Math.min(100, Math.round(n * 100) / 100));

export function calculateProRataQuote(input: ProRataCalculationInput): ProRataCalculationResult {
    const { warrantyLog, mode, asOfDate = new Date(), customRules } = input;
    const basisPrice = Math.max(0, Number(input.basisPrice) || 0);
    const guaranteeMonths = Math.max(
        0,
        warrantyLog.guaranteePeriodMonths || computeElapsedMonths(warrantyLog.saleDate, warrantyLog.guaranteeEndDate)
    );
    const totalFromDates = computeElapsedMonths(warrantyLog.saleDate, warrantyLog.warrantyEndDate);
    const warrantyMonths = Math.max(
        0,
        warrantyLog.warrantyPeriodMonths || Math.max(0, totalFromDates - guaranteeMonths)
    );
    const totalMonths = guaranteeMonths + warrantyMonths;
    const elapsedMonths = computeElapsedMonths(warrantyLog.saleDate, asOfDate);

    const now = typeof asOfDate === 'string' ? new Date(asOfDate) : asOfDate;
    const guaranteeEnd = new Date(warrantyLog.guaranteeEndDate);
    const warrantyEnd = new Date(warrantyLog.warrantyEndDate);

    // Calendar days, matching getWarrantyStatus: cover holds through the expiry day.
    const isWithinGuarantee = isOnOrBeforeDay(now, guaranteeEnd);
    const isWithinProRata = !isWithinGuarantee && isOnOrBeforeDay(now, warrantyEnd);
    const isExpired = !isWithinGuarantee && !isWithinProRata;

    const rules = customRules && customRules.length > 0 ? customRules : DEFAULT_PRO_RATA_RULES;
    const selectedRule =
        (input.brandRuleId ? rules.find(r => r.id === input.brandRuleId) : undefined) ??
        detectBrandRule(warrantyLog.productName, rules);

    let discountPercent = 0;
    let customerPayable = basisPrice;
    let slabLabel: string | undefined;

    if (mode === 'manual') {
        if (input.manualCustomerPayable !== undefined && !Number.isNaN(input.manualCustomerPayable)) {
            customerPayable = Math.min(basisPrice, roundRupee(input.manualCustomerPayable));
            discountPercent = basisPrice > 0 ? clampPercent(((basisPrice - customerPayable) / basisPrice) * 100) : 0;
        } else {
            discountPercent = clampPercent(Number(input.manualDiscountPercent) || 0);
            customerPayable = roundRupee(basisPrice * (1 - discountPercent / 100));
        }
        slabLabel = 'Manual OEM Quote';
    } else if (isWithinGuarantee) {
        discountPercent = 100;
        customerPayable = 0;
        slabLabel = 'Free Replacement Period';
    } else if (isExpired || totalMonths <= 0) {
        discountPercent = 0;
        customerPayable = basisPrice;
        slabLabel = 'Warranty Expired';
    } else if (mode === 'linear') {
        const remainingRatio = Math.max(0, Math.min(1, (totalMonths - elapsedMonths) / totalMonths));
        discountPercent = clampPercent(remainingRatio * 100);
        customerPayable = roundRupee(basisPrice * (1 - discountPercent / 100));
        slabLabel = `Linear (${elapsedMonths}/${totalMonths} mo used)`;
    } else {
        // Slab mode
        const matchedSlab = selectedRule.slabs.find(s => elapsedMonths <= s.maxElapsedMonths)
            ?? selectedRule.slabs[selectedRule.slabs.length - 1];
        discountPercent = matchedSlab ? clampPercent(matchedSlab.discountPercent) : 0;
        customerPayable = roundRupee(basisPrice * (1 - discountPercent / 100));
        slabLabel = matchedSlab?.label;
    }

    const discountAmount = Math.max(0, roundRupee(basisPrice - customerPayable));

    return {
        elapsedMonths,
        guaranteeMonths,
        warrantyMonths,
        totalMonths,
        basisPrice,
        discountPercent,
        discountAmount,
        customerPayable,
        mode,
        brandRule: selectedRule.id,
        slabLabel,
        overrideReason: mode === 'manual' ? input.overrideReason : undefined,
        isWithinGuarantee,
        isWithinProRata,
        isExpired,
    };
}
