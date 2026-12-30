import { WhatsAppTemplateKey, WhatsAppTemplatePreset, WhatsAppTemplatesConfig } from '../types.ts';

export const DEFAULT_WHATSAPP_TEMPLATES: Record<WhatsAppTemplatePreset, WhatsAppTemplatesConfig> = {
    english: {
        preset: 'english',
        invoice:
            'Hello {customerName},\nThank you for shopping at {shopName}.\nInvoice: #{invoiceNumber} | Date: {date}\nItems: {itemsSummary}\nTotal: {totalAmount}\nBalance Due: {amountDue}\nPay via UPI: {upiLink}\n\nThank you for your business!',
        quotation:
            'Hello {customerName},\nHere is your quotation #{invoiceNumber} from {shopName} ({date}).\nItems: {itemsSummary}\nEstimated Total: {totalAmount}\n\nPlease reply to confirm your order. Thank you!',
        paymentReminder:
            'Hello {customerName},\nThis is a friendly payment reminder from {shopName}.\nInvoice: #{invoiceNumber} | Overdue: {overdueDays}\nAmount Due: {amountDue}\nPay via UPI: {upiLink}\n\nPlease ignore if already paid. Thank you!',
        ledgerStatement:
            'Hello {customerName},\nHere is your account statement summary from {shopName} as of {date}.\n{ledgerSummary}\nClosing Balance Due: {amountDue}\nPay via UPI: {upiLink}\n\nThank you!',
        serviceReceipt:
            'Hello {customerName},\nHere is your service receipt from {shopName}.\nJob ID: {jobId} | Date: {date}\nVehicle: {vehicleDetails}\nService: {serviceDescription}\nTotal: {totalAmount}\nPay via UPI: {upiLink}\n\nThank you for visiting {shopName}!',
    },
    hinglish: {
        preset: 'hinglish',
        invoice:
            'Namaste {customerName} ji,\n{shopName} par aane ke liye dhanyavaad.\nBill No: #{invoiceNumber} | Date: {date}\nItems: {itemsSummary}\nTotal: {totalAmount}\nBaki Amount: {amountDue}\nUPI se pay karein: {upiLink}\n\nDhanyavaad!',
        quotation:
            'Namaste {customerName} ji,\n{shopName} ki taraf se aapka Quotation #{invoiceNumber} ({date}).\nItems: {itemsSummary}\nEstimate Total: {totalAmount}\n\nOrder confirm karne ke liye reply karein. Dhanyavaad!',
        paymentReminder:
            'Namaste {customerName} ji,\n{shopName} ki taraf se vinamra payment reminder.\nBill: #{invoiceNumber} | Pending: {overdueDays}\nBaki Rashi: {amountDue}\nUPI Link: {upiLink}\n\nAgar payment ho chuka hai to kripya ignore karein. Dhanyavaad!',
        ledgerStatement:
            'Namaste {customerName} ji,\n{shopName} ka aapka khata statement ({date} tak):\n{ledgerSummary}\nKul Baki Rashi: {amountDue}\nUPI se pay karein: {upiLink}\n\nDhanyavaad!',
        serviceReceipt:
            'Namaste {customerName} ji,\n{shopName} ki service receipt:\nJob ID: {jobId} | Date: {date}\nGaadi: {vehicleDetails}\nService: {serviceDescription}\nTotal: {totalAmount}\nUPI Link: {upiLink}\n\nDhanyavaad!',
    },
};

export interface TemplatePlaceholderMeta {
    token: string;
    label: string;
    templates: WhatsAppTemplateKey[];
}

export const TEMPLATE_PLACEHOLDERS: TemplatePlaceholderMeta[] = [
    { token: '{customerName}', label: 'Customer Name', templates: ['invoice', 'quotation', 'paymentReminder', 'ledgerStatement', 'serviceReceipt'] },
    { token: '{shopName}', label: 'Shop Name', templates: ['invoice', 'quotation', 'paymentReminder', 'ledgerStatement', 'serviceReceipt'] },
    { token: '{shopPhone}', label: 'Shop Phone', templates: ['invoice', 'quotation', 'paymentReminder', 'ledgerStatement', 'serviceReceipt'] },
    { token: '{invoiceNumber}', label: 'Invoice / Quote #', templates: ['invoice', 'quotation', 'paymentReminder'] },
    { token: '{date}', label: 'Date', templates: ['invoice', 'quotation', 'paymentReminder', 'ledgerStatement', 'serviceReceipt'] },
    { token: '{dueDate}', label: 'Due Date', templates: ['invoice', 'paymentReminder'] },
    { token: '{totalAmount}', label: 'Total Amount', templates: ['invoice', 'quotation', 'serviceReceipt'] },
    { token: '{amountDue}', label: 'Amount Due', templates: ['invoice', 'paymentReminder', 'ledgerStatement'] },
    { token: '{overdueDays}', label: 'Overdue Aging', templates: ['paymentReminder'] },
    { token: '{itemsSummary}', label: 'Items Summary', templates: ['invoice', 'quotation'] },
    { token: '{ledgerSummary}', label: 'Ledger Summary', templates: ['ledgerStatement'] },
    { token: '{jobId}', label: 'Service Job ID', templates: ['serviceReceipt'] },
    { token: '{vehicleDetails}', label: 'Vehicle Details', templates: ['serviceReceipt'] },
    { token: '{serviceDescription}', label: 'Service Description', templates: ['serviceReceipt'] },
    { token: '{upiLink}', label: 'UPI Pay Link', templates: ['invoice', 'paymentReminder', 'ledgerStatement', 'serviceReceipt'] },
];

export function mergeWhatsAppTemplates(
    saved?: Partial<WhatsAppTemplatesConfig> | null
): WhatsAppTemplatesConfig {
    const preset: WhatsAppTemplatePreset =
        saved?.preset === 'hinglish' ? 'hinglish' : 'english';
    const fallback = DEFAULT_WHATSAPP_TEMPLATES[preset];
    return {
        preset,
        invoice: saved?.invoice !== undefined ? saved.invoice : fallback.invoice,
        quotation: saved?.quotation !== undefined ? saved.quotation : fallback.quotation,
        paymentReminder: saved?.paymentReminder !== undefined ? saved.paymentReminder : fallback.paymentReminder,
        ledgerStatement: saved?.ledgerStatement !== undefined ? saved.ledgerStatement : fallback.ledgerStatement,
        serviceReceipt: saved?.serviceReceipt !== undefined ? saved.serviceReceipt : fallback.serviceReceipt,
    };
}

/**
 * Normalizes an Indian (or international) phone number for `wa.me/<digits>`
 * without duplicating the `91` country code.
 */
export function normalizeIndianPhone(rawPhone?: string | null): string {
    if (!rawPhone) return '';
    let digits = rawPhone.replace(/\D/g, '');
    if (!digits) return '';

    // Strip international exit prefix `00` (e.g. 00919876543210 -> 919876543210)
    if (digits.startsWith('00') && digits.length > 10) {
        digits = digits.slice(2);
    }

    // 10-digit local Indian mobile/landline -> prepend 91
    if (digits.length === 10) {
        return `91${digits}`;
    }

    // 11-digit starting with trunk prefix `0` (e.g. 09876543210) -> replace leading 0 with 91
    if (digits.length === 11 && digits.startsWith('0')) {
        return `91${digits.slice(1)}`;
    }

    // Already 12-digit Indian number with 91 prefix -> keep as-is (do NOT duplicate 91)
    if (digits.length === 12 && digits.startsWith('91')) {
        return digits;
    }

    // Guard against accidentally double-prefixed 9191 + 10 digits
    if (digits.length === 14 && digits.startsWith('9191')) {
        return digits.slice(2);
    }

    // Too short to be a valid phone number
    if (digits.length < 10) {
        return '';
    }

    // Other international numbers: return cleaned digits untouched
    return digits;
}

export interface UpiPayLinkOptions {
    upiId?: string | null;
    payeeName: string;
    amount: number;
    note?: string;
    isQuotation?: boolean;
}

/**
 * Builds a `upi://pay` deep link for balance-due payments.
 * Always returns `''` for quotations, missing UPI IDs, or non-positive amounts.
 */
export function buildUpiPayLink(options: UpiPayLinkOptions): string {
    if (options.isQuotation) return '';
    const upiId = options.upiId?.trim();
    if (!upiId) return '';
    if (!Number.isFinite(options.amount) || options.amount <= 0) return '';

    const pn = encodeURIComponent((options.payeeName || 'Merchant').trim());
    const am = options.amount.toFixed(2);
    const tn = encodeURIComponent((options.note || 'Payment').trim());
    return `upi://pay?pa=${upiId}&pn=${pn}&am=${am}&cu=INR&tn=${tn}`;
}

export type TemplateVariables = Record<string, string | number | undefined | null>;

/**
 * Renders a WhatsApp message template by substituting `{placeholder}` tokens.
 * Lines whose only dynamic placeholder resolves to empty (such as `Pay via UPI: {upiLink}`
 * when UPI is not configured or for quotations) are cleanly omitted.
 */
export function renderWhatsAppTemplate(
    template: string,
    variables: TemplateVariables
): string {
    const lines = template.split('\n');
    const renderedLines: string[] = [];

    for (const line of lines) {
        const tokens = line.match(/\{[a-zA-Z0-9_]+\}/g);
        let nextLine = line.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
            const val = variables[key];
            if (val === undefined || val === null) return '';
            return String(val);
        });

        // If this line had a single placeholder (e.g. "Pay via UPI: {upiLink}") and it resolved to empty,
        // drop the dangling label line instead of sending "Pay via UPI: ".
        if (tokens && tokens.length === 1) {
            const tokenKey = tokens[0].slice(1, -1);
            const rawVal = variables[tokenKey];
            const isEmpty = rawVal === undefined || rawVal === null || String(rawVal).trim() === '';
            if (isEmpty && /[:\-|]\s*$/.test(nextLine.trim())) {
                continue;
            }
        }

        // Clean trailing whitespace on each line
        nextLine = nextLine.replace(/[ \t]+$/g, '');
        renderedLines.push(nextLine);
    }

    return renderedLines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function buildWhatsAppUrl(phone: string | undefined | null, message: string): string {
    const normalized = normalizeIndianPhone(phone);
    const encoded = encodeURIComponent(message);
    return `https://wa.me/${normalized}?text=${encoded}`;
}

/**
 * Launches WhatsApp synchronously inside a user click event so browsers and
 * Tauri webviews do not block the popup.
 */
export function openWhatsApp(phone: string | undefined | null, message: string): string {
    const url = buildWhatsAppUrl(phone, message);
    window.open(url, '_blank', 'noopener,noreferrer');
    return url;
}

export async function shareFileOrDownload(
    file: File,
    title: string,
    text: string,
    fallbackDownload: () => void
): Promise<'shared' | 'downloaded' | 'cancelled'> {
    try {
        if (
            typeof navigator !== 'undefined' &&
            typeof navigator.share === 'function' &&
            typeof navigator.canShare === 'function' &&
            navigator.canShare({ files: [file] })
        ) {
            await navigator.share({ files: [file], title, text });
            return 'shared';
        }
    } catch (err) {
        // User cancelling the native share sheet should not trigger a surprise download.
        if (err instanceof Error && err.name === 'AbortError') {
            return 'cancelled';
        }
    }
    fallbackDownload();
    return 'downloaded';
}
