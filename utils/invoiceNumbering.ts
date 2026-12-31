import type {
    FinancialYearFormat,
    Firm,
    InvoiceDocumentType,
    InvoiceNumberingSettings,
    InvoiceSeparator,
    InvoiceSeriesRule,
    Transaction,
} from '../types.js';
import { isNonSaleStatus } from './transactionStatus.js';

/**
 * GST Rule 46(b) limits invoice numbers to 16 characters containing only
 * alphanumeric characters, hyphens (-), and forward slashes (/).
 */
export const GST_INVOICE_MAX_LENGTH = 16;
export const GST_INVOICE_PATTERN = /^[A-Za-z0-9/-]+$/;

export const INVOICE_DOCUMENT_TYPES: readonly InvoiceDocumentType[] = [
    'taxInvoice',
    'billOfSupply',
    'creditNote',
    'quotation',
] as const;

export const INVOICE_DOCUMENT_LABELS: Record<InvoiceDocumentType, string> = {
    taxInvoice: 'Tax Invoice',
    billOfSupply: 'Bill of Supply',
    creditNote: 'Credit Note',
    quotation: 'Quotation',
};

export interface IndianFinancialYear {
    /** Canonical FY key, e.g. "2026-27" (April 1, 2026 – March 31, 2027). */
    key: string;
    startYear: number;
    endYear: number;
}

/**
 * Compute the Indian Financial Year (April 1 to March 31) for a transaction date.
 * Parses leading YYYY-MM-DD directly when present so UTC-midnight local-calendar
 * ISO strings (e.g. "2026-04-01T00:00:00.000Z") are never shifted by timezone.
 */
export function getIndianFinancialYear(dateInput: string | Date): IndianFinancialYear {
    let year: number;
    let month: number; // 1-12

    if (typeof dateInput === 'string') {
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateInput.trim());
        if (match) {
            year = Number(match[1]);
            month = Number(match[2]);
        } else {
            const parsed = new Date(dateInput);
            if (Number.isNaN(parsed.getTime())) {
                throw new Error(`Invalid transaction date: ${dateInput}`);
            }
            year = parsed.getUTCFullYear();
            month = parsed.getUTCMonth() + 1;
        }
    } else {
        if (Number.isNaN(dateInput.getTime())) {
            throw new Error('Invalid transaction date');
        }
        year = dateInput.getUTCFullYear();
        month = dateInput.getUTCMonth() + 1;
    }

    const startYear = month >= 4 ? year : year - 1;
    const endYear = startYear + 1;
    const endShort = String(endYear % 100).padStart(2, '0');
    return {
        key: `${startYear}-${endShort}`,
        startYear,
        endYear,
    };
}

export function formatFinancialYearToken(
    fy: IndianFinancialYear,
    format: FinancialYearFormat,
): string {
    const startShort = String(fy.startYear % 100).padStart(2, '0');
    const endShort = String(fy.endYear % 100).padStart(2, '0');
    switch (format) {
        case 'YY-YY':
            return `${startShort}-${endShort}`;
        case 'YYYY-YY':
            return `${fy.startYear}-${endShort}`;
        case 'YY':
            return startShort;
        case 'NONE':
            return '';
    }
}

export function resolveDocumentType(
    tx: Pick<Transaction, 'type' | 'status' | 'taxRegime'>,
): InvoiceDocumentType {
    if (isNonSaleStatus(tx.status)) return 'quotation';
    if (tx.type === 'Return') return 'creditNote';
    if (tx.taxRegime === 'Composition') return 'billOfSupply';
    return 'taxInvoice';
}

export function getDefaultInvoiceNumbering(firmId?: string): InvoiceNumberingSettings {
    const isFirm2 = firmId === 'FIRM002';
    return {
        fyFormat: 'YY-YY',
        separator: '/',
        series: {
            taxInvoice: {
                prefix: isFirm2 ? 'BB' : 'INV',
                paddingWidth: 4,
                startingNumber: 1,
            },
            billOfSupply: {
                prefix: isFirm2 ? 'BBS' : 'BOS',
                paddingWidth: 4,
                startingNumber: 1,
            },
            creditNote: {
                prefix: isFirm2 ? 'BCN' : 'CN',
                paddingWidth: 4,
                startingNumber: 1,
            },
            quotation: {
                prefix: isFirm2 ? 'BQT' : 'QT',
                paddingWidth: 4,
                startingNumber: 1,
            },
        },
    };
}

export function mergeInvoiceNumbering(
    settings: Partial<InvoiceNumberingSettings> | undefined,
    firmId?: string,
): InvoiceNumberingSettings {
    const defaults = getDefaultInvoiceNumbering(firmId);
    const fyFormat: FinancialYearFormat =
        settings?.fyFormat && ['YY-YY', 'YYYY-YY', 'YY', 'NONE'].includes(settings.fyFormat)
            ? settings.fyFormat
            : defaults.fyFormat;
    const separator: InvoiceSeparator =
        settings?.separator === '-' || settings?.separator === '/'
            ? settings.separator
            : defaults.separator;

    const mergedSeries = {} as Record<InvoiceDocumentType, InvoiceSeriesRule>;
    for (const docType of INVOICE_DOCUMENT_TYPES) {
        const raw = settings?.series?.[docType];
        const fallback = defaults.series[docType];
        mergedSeries[docType] = {
            prefix: typeof raw?.prefix === 'string' ? raw.prefix.trim() : fallback.prefix,
            paddingWidth:
                typeof raw?.paddingWidth === 'number' && Number.isFinite(raw.paddingWidth)
                    ? Math.trunc(raw.paddingWidth)
                    : fallback.paddingWidth,
            startingNumber:
                typeof raw?.startingNumber === 'number' && Number.isFinite(raw.startingNumber)
                    ? Math.trunc(raw.startingNumber)
                    : fallback.startingNumber,
        };
    }

    return {
        fyFormat,
        separator,
        series: mergedSeries,
    };
}

/** Longest prefix that still fits a "PREFIX/26-27/0001" number into 16 characters. */
const MAX_DEFAULT_PREFIX_LENGTH = 5;

/**
 * A firm's numbering rules. Until an admin configures a series, tax invoices use
 * the invoice prefix chosen during company setup.
 */
export function resolveFirmNumbering(firm: Firm | undefined, firmId = firm?.id): InvoiceNumberingSettings {
    const numbering = mergeInvoiceNumbering(firm?.financials?.invoiceNumbering, firmId);
    if (firm?.financials?.invoiceNumbering) return numbering;
    const prefix = (firm?.shopDetails?.invoicePrefix ?? '')
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, MAX_DEFAULT_PREFIX_LENGTH);
    if (prefix) numbering.series.taxInvoice.prefix = prefix;
    return numbering;
}

export function formatInvoiceNumber(
    rule: InvoiceSeriesRule,
    fyFormat: FinancialYearFormat,
    separator: InvoiceSeparator,
    fy: IndianFinancialYear,
    sequenceNumber: number,
): string {
    const seqStr = String(sequenceNumber).padStart(Math.max(1, rule.paddingWidth), '0');
    const fyToken = formatFinancialYearToken(fy, fyFormat);
    const parts = [rule.prefix.trim()];
    if (fyToken) parts.push(fyToken);
    parts.push(seqStr);
    return parts.join(separator);
}

/**
 * Validates a single GST invoice / credit note / quotation number against
 * GST Rule 46 (<= 16 chars, alphanumeric, hyphens, and slashes only).
 * Returns an error message string if invalid, or null if valid.
 */
export function validateInvoiceNumber(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) {
        return 'Invoice number cannot be empty.';
    }
    if (trimmed.length > GST_INVOICE_MAX_LENGTH) {
        return `Invoice number "${trimmed}" exceeds GST Rule 46 limit of ${GST_INVOICE_MAX_LENGTH} characters (${trimmed.length} chars).`;
    }
    if (!GST_INVOICE_PATTERN.test(trimmed)) {
        return `Invoice number "${trimmed}" may only contain letters, digits, hyphens (-), and slashes (/).`;
    }
    return null;
}

export interface InvoiceSeriesValidationResult {
    valid: boolean;
    errors: string[];
    previews: Record<InvoiceDocumentType, string>;
}

/**
 * Validates a firm's full InvoiceNumberingSettings configuration and generates
 * formatted preview strings for each document type.
 */
export function validateInvoiceNumberingSettings(
    settings: InvoiceNumberingSettings,
    sampleDate: string | Date = new Date(),
): InvoiceSeriesValidationResult {
    const errors: string[] = [];
    const fy = getIndianFinancialYear(sampleDate);
    const previews = {} as Record<InvoiceDocumentType, string>;

    if (!['YY-YY', 'YYYY-YY', 'YY', 'NONE'].includes(settings.fyFormat)) {
        errors.push(`Unsupported financial year format: ${String(settings.fyFormat)}.`);
    }
    if (settings.separator !== '/' && settings.separator !== '-') {
        errors.push(`Separator must be "/" or "-".`);
    }

    for (const docType of INVOICE_DOCUMENT_TYPES) {
        const label = INVOICE_DOCUMENT_LABELS[docType];
        const rule = settings.series?.[docType];
        if (!rule) {
            errors.push(`${label}: series configuration is missing.`);
            previews[docType] = '';
            continue;
        }

        const prefix = (rule.prefix ?? '').trim();
        if (!prefix) {
            errors.push(`${label}: prefix is required.`);
        } else if (!GST_INVOICE_PATTERN.test(prefix)) {
            errors.push(`${label}: prefix "${prefix}" may only contain letters, digits, hyphens (-), and slashes (/).`);
        }

        if (!Number.isInteger(rule.paddingWidth) || rule.paddingWidth < 1 || rule.paddingWidth > 10) {
            errors.push(`${label}: padding width must be a whole number between 1 and 10.`);
        }

        if (!Number.isInteger(rule.startingNumber) || rule.startingNumber < 1) {
            errors.push(`${label}: starting number must be a whole number of at least 1.`);
        }

        const preview = prefix
            ? formatInvoiceNumber(
                {
                    prefix,
                    paddingWidth: Math.max(1, Math.trunc(rule.paddingWidth || 1)),
                    startingNumber: Math.max(1, Math.trunc(rule.startingNumber || 1)),
                },
                settings.fyFormat,
                settings.separator,
                fy,
                Math.max(1, Math.trunc(rule.startingNumber || 1)),
            )
            : '';
        previews[docType] = preview;

        if (preview) {
            const numErr = validateInvoiceNumber(preview);
            if (numErr) {
                errors.push(`${label}: ${numErr}`);
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        previews,
    };
}
