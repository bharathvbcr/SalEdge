// Indian State Codes for GST (Place of Supply)
export const INDIAN_STATES: { code: string; name: string; shortCode: string }[] = [
    { code: '01', name: 'Jammu & Kashmir', shortCode: 'JK' },
    { code: '02', name: 'Himachal Pradesh', shortCode: 'HP' },
    { code: '03', name: 'Punjab', shortCode: 'PB' },
    { code: '04', name: 'Chandigarh', shortCode: 'CH' },
    { code: '05', name: 'Uttarakhand', shortCode: 'UK' },
    { code: '06', name: 'Haryana', shortCode: 'HR' },
    { code: '07', name: 'Delhi', shortCode: 'DL' },
    { code: '08', name: 'Rajasthan', shortCode: 'RJ' },
    { code: '09', name: 'Uttar Pradesh', shortCode: 'UP' },
    { code: '10', name: 'Bihar', shortCode: 'BR' },
    { code: '11', name: 'Sikkim', shortCode: 'SK' },
    { code: '12', name: 'Arunachal Pradesh', shortCode: 'AR' },
    { code: '13', name: 'Nagaland', shortCode: 'NL' },
    { code: '14', name: 'Manipur', shortCode: 'MN' },
    { code: '15', name: 'Mizoram', shortCode: 'MZ' },
    { code: '16', name: 'Tripura', shortCode: 'TR' },
    { code: '17', name: 'Meghalaya', shortCode: 'ML' },
    { code: '18', name: 'Assam', shortCode: 'AS' },
    { code: '19', name: 'West Bengal', shortCode: 'WB' },
    { code: '20', name: 'Jharkhand', shortCode: 'JH' },
    { code: '21', name: 'Odisha', shortCode: 'OR' },
    { code: '22', name: 'Chhattisgarh', shortCode: 'CG' },
    { code: '23', name: 'Madhya Pradesh', shortCode: 'MP' },
    { code: '24', name: 'Gujarat', shortCode: 'GJ' },
    { code: '26', name: 'Dadra & Nagar Haveli and Daman & Diu', shortCode: 'DD' },
    { code: '27', name: 'Maharashtra', shortCode: 'MH' },
    { code: '28', name: 'Andhra Pradesh (Old)', shortCode: 'AP' },
    { code: '29', name: 'Karnataka', shortCode: 'KA' },
    { code: '30', name: 'Goa', shortCode: 'GA' },
    { code: '31', name: 'Lakshadweep', shortCode: 'LD' },
    { code: '32', name: 'Kerala', shortCode: 'KL' },
    { code: '33', name: 'Tamil Nadu', shortCode: 'TN' },
    { code: '34', name: 'Puducherry', shortCode: 'PY' },
    { code: '35', name: 'Andaman & Nicobar Islands', shortCode: 'AN' },
    { code: '36', name: 'Telangana', shortCode: 'TS' },
    { code: '37', name: 'Andhra Pradesh', shortCode: 'AP' },
    { code: '38', name: 'Ladakh', shortCode: 'LA' },
];

// Common HSN Codes for Battery Business
export const COMMON_HSN_CODES: { code: string; description: string; gstRate: number }[] = [
    { code: '8507', description: 'Electric accumulators (Lead-acid batteries)', gstRate: 28 },
    { code: '85071000', description: 'Lead-acid starter batteries', gstRate: 28 },
    { code: '85072000', description: 'Other lead-acid accumulators', gstRate: 28 },
    { code: '85073000', description: 'Nickel-cadmium accumulators', gstRate: 28 },
    { code: '85074000', description: 'Nickel-iron accumulators', gstRate: 28 },
    { code: '85076000', description: 'Lithium-ion accumulators', gstRate: 18 },
    { code: '85078000', description: 'Other accumulators', gstRate: 28 },
    { code: '8504', description: 'Electrical transformers, inverters', gstRate: 18 },
    { code: '85044090', description: 'Inverters (Other static converters)', gstRate: 18 },
    { code: '8541', description: 'Solar cells/modules', gstRate: 12 },
    { code: '9985', description: 'Repair & maintenance services', gstRate: 18 },
    { code: '9987', description: 'Other support services', gstRate: 18 },
];

/** Default HSN when a line item / product has none set (lead-acid batteries). */
export const DEFAULT_BATTERY_HSN = COMMON_HSN_CODES[0].code;

/** Look up the statutory GST rate for an HSN code (undefined when unknown). */
export function getGstRateForHsn(hsnCode?: string): number | undefined {
    if (!hsnCode) return undefined;
    const cleaned = hsnCode.replace(/\s+/g, '').trim();
    if (!cleaned) return undefined;
    const exact = COMMON_HSN_CODES.find(h => h.code === cleaned);
    if (exact) return exact.gstRate;
    if (/^\d{6,8}$/.test(cleaned)) {
        const subMatch = COMMON_HSN_CODES.find(
            h => h.code.length >= 6 && (h.code.startsWith(cleaned) || cleaned.startsWith(h.code))
        );
        if (subMatch) return subMatch.gstRate;
        const chapter = cleaned.slice(0, 4);
        const chapterMatch = COMMON_HSN_CODES.find(h => h.code === chapter);
        if (chapterMatch) return chapterMatch.gstRate;
    }
    return undefined;
}

/**
 * Round to paise, half-away-from-zero. GST figures must be paise-exact so
 * invoice components reconcile with GSTR totals.
 */
export function roundPaise(n: number): number {
    const r = Math.sign(n) * Math.round(Math.abs(n) * 100) / 100;
    return r === 0 ? 0 : r; // normalize -0 so equality checks behave
}

/**
 * Split an already-computed tax amount into CGST/SGST or IGST.
 * CGST is rounded to the paisa and SGST carries the remainder, so the halves
 * always sum EXACTLY back to the total (₹10.01 → 5.005 → CGST 5.01 + SGST 5.00).
 */
export function splitTaxAmount(
    taxAmount: number,
    isInterstate: boolean
): { cgst: number; sgst: number; igst: number; total: number } {
    const total = roundPaise(taxAmount);
    if (isInterstate) {
        return { cgst: 0, sgst: 0, igst: total, total };
    }
    const cgst = roundPaise(total / 2);
    const sgst = roundPaise(total - cgst);
    return { cgst, sgst, igst: 0, total };
}

// Utility: Convert number to Indian words (Lakhs/Crores)
export function numberToIndianWords(num: number): string {
    if (num === 0) return 'Zero Rupees Only';

    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
        'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

    const convertLessThanHundred = (n: number): string => {
        if (n < 20) return ones[n];
        return tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : '');
    };

    const convertLessThanThousand = (n: number): string => {
        if (n < 100) return convertLessThanHundred(n);
        return ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + convertLessThanHundred(n % 100) : '');
    };

    const rupees = Math.floor(num);
    const paise = Math.round((num - rupees) * 100);

    let result = '';

    if (rupees >= 10000000) {
        result += convertLessThanThousand(Math.floor(rupees / 10000000)) + ' Crore ';
        num = rupees % 10000000;
    } else {
        num = rupees;
    }

    if (num >= 100000) {
        result += convertLessThanHundred(Math.floor(num / 100000)) + ' Lakh ';
        num = num % 100000;
    }

    if (num >= 1000) {
        result += convertLessThanHundred(Math.floor(num / 1000)) + ' Thousand ';
        num = num % 1000;
    }

    if (num > 0) {
        result += convertLessThanThousand(num);
    }

    result = result.trim() + ' Rupees';

    if (paise > 0) {
        result += ' and ' + convertLessThanHundred(paise) + ' Paise';
    }

    return result + ' Only';
}

// Utility: Get state code from GSTIN
export function getStateCodeFromGSTIN(gstin: string): string | null {
    if (!gstin || gstin.length < 2) return null;
    return gstin.substring(0, 2);
}

const VALID_INDIAN_STATE_CODES = new Set(INDIAN_STATES.map(s => s.code));

export function isValidIndianStateCode(code?: string | null): code is string {
    return typeof code === 'string' && VALID_INDIAN_STATE_CODES.has(code.trim());
}

export function normalizeIndianStateCode(code?: string | null): string | undefined {
    if (typeof code !== 'string') return undefined;
    const trimmed = code.trim();
    return VALID_INDIAN_STATE_CODES.has(trimmed) ? trimmed : undefined;
}

export interface ResolveGstMetadataInput {
    placeOfSupply?: string | null;
    customerGst?: string | null;
    sellerGstin?: string | null;
}

export interface ResolvedGstMetadata {
    placeOfSupply?: string;
    sellerStateCode?: string;
    isInterstate: boolean;
}

/**
 * Shared GST metadata resolver for desktop and mobile POS flows.
 * Precedence for effective Place of Supply:
 *   1. Explicit valid `placeOfSupply` state code
 *   2. Valid 2-digit state code prefix from `customerGst`
 *   3. Valid 2-digit state code prefix from `sellerGstin`
 */
export function resolveGstMetadata({
    placeOfSupply,
    customerGst,
    sellerGstin,
}: ResolveGstMetadataInput): ResolvedGstMetadata {
    const sellerStateCode = normalizeIndianStateCode(
        sellerGstin ? getStateCodeFromGSTIN(sellerGstin.trim()) : null
    );
    const explicitPos = normalizeIndianStateCode(placeOfSupply);
    const buyerGstState = normalizeIndianStateCode(
        customerGst ? getStateCodeFromGSTIN(customerGst.trim()) : null
    );
    const effectivePlaceOfSupply = explicitPos ?? buyerGstState ?? sellerStateCode;
    const isInterstate = Boolean(
        sellerStateCode &&
        effectivePlaceOfSupply &&
        isInterstateTransaction(sellerStateCode, effectivePlaceOfSupply)
    );

    return {
        placeOfSupply: effectivePlaceOfSupply,
        sellerStateCode,
        isInterstate,
    };
}

/** Convenience accessor for the Place of Supply part of `resolveGstMetadata`. */
export function resolvePlaceOfSupply(
    placeOfSupply?: string,
    customerGst?: string,
    sellerGstinOrState?: string,
): string | undefined {
    return resolveGstMetadata({ placeOfSupply, customerGst, sellerGstin: sellerGstinOrState }).placeOfSupply;
}

/**
 * Return the GST-compliant document heading for a transaction receipt.
 */
export function getReceiptDocumentTitle(tx: {
    status?: string;
    type?: string;
    taxRegime?: 'Regular' | 'Composition';
}): 'Quotation' | 'Credit Note' | 'Bill of Supply' | 'Tax Invoice' {
    if (tx.status === 'Quotation' || tx.status === 'Converted' || tx.status === 'Expired') return 'Quotation';
    if (tx.type === 'Return') return 'Credit Note';
    if (tx.taxRegime === 'Composition') return 'Bill of Supply';
    return 'Tax Invoice';
}

// Utility: Check if transaction is interstate
export function isInterstateTransaction(sellerStateCode: string, buyerStateCode: string): boolean {
    return sellerStateCode !== buyerStateCode;
}

// Utility: Calculate GST split
export function calculateGSTSplit(
    amount: number,
    gstRate: number,
    isInterstate: boolean
): { cgst: number; sgst: number; igst: number; total: number } {
    const totalTax = roundPaise(amount * (gstRate / 100));
    return splitTaxAmount(totalTax, isInterstate);
}
