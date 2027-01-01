import {
    Firm,
    InvoiceBankDetails,
    InvoiceCopyType,
    InvoiceFieldVisibility,
    InvoicePaperSize,
    InvoiceTemplateConfig,
    InvoiceTheme,
    LoyaltySettings,
    ProductType,
    ServiceJob,
    SingleInvoiceCopyType,
    Transaction,
} from '../types.ts';
import { INDIAN_STATES, getGstRateForHsn, numberToIndianWords, resolveGstMetadata } from '../indianGST.ts';
import { buildReceiptGstRows, ReceiptGstRow } from './salePricing.ts';
import {
    COMPOSITION_RULE_49_DECLARATION,
    getReceiptDocumentTitle,
    isBillOfSupply,
} from './gstCompliance.ts';
import { buildUpiPayLink } from './upiQr.ts';
import { computeTransactionBalanceDue, isQuotationTransaction } from './transactionStatus.ts';

export const DEFAULT_BANK_DETAILS: InvoiceBankDetails = {
    bankName: '',
    accountHolderName: '',
    accountNumber: '',
    ifscCode: '',
    branchName: '',
};

export const DEFAULT_INVOICE_FIELDS: InvoiceFieldVisibility = {
    showLogo: true,
    showHsnSac: true,
    showItemDiscount: true,
    showSerialNumbers: true,
    showVehicleDetails: true,
    showShippingDetails: true,
    showTransportDetails: true,
    showCopyLabel: true,
    showUpiQr: true,
    showBankDetails: true,
    showSignature: true,
    showAmountInWords: true,
    showTerms: true,
};

export const INVOICE_COPY_LABELS: Record<SingleInvoiceCopyType, string> = {
    original: 'ORIGINAL FOR RECIPIENT',
    duplicate: 'DUPLICATE FOR TRANSPORTER',
    triplicate: 'TRIPLICATE FOR SUPPLIER',
};

export const INVOICE_COPY_OPTIONS: Array<{ id: InvoiceCopyType; label: string; shortLabel: string }> = [
    { id: 'original', label: 'Original for Recipient', shortLabel: 'Original' },
    { id: 'duplicate', label: 'Duplicate for Transporter', shortLabel: 'Duplicate' },
    { id: 'triplicate', label: 'Triplicate for Supplier', shortLabel: 'Triplicate' },
    { id: 'all', label: 'All 3 Copies (Original, Duplicate & Triplicate)', shortLabel: 'All 3 Copies' },
];

export function getInvoiceCopyLabel(copyType?: SingleInvoiceCopyType): string | undefined {
    return copyType ? INVOICE_COPY_LABELS[copyType] : undefined;
}

export function resolveCopyTypes(copyType?: InvoiceCopyType): SingleInvoiceCopyType[] {
    if (copyType === 'all') return ['original', 'duplicate', 'triplicate'];
    if (copyType === 'duplicate' || copyType === 'triplicate') return [copyType];
    return ['original'];
}

export function hasDistinctShippingAddress(billingAddress?: string, shippingAddress?: string): boolean {
    const normalizedShipping = (shippingAddress || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!normalizedShipping) return false;
    const normalizedBilling = (billingAddress || '').trim().replace(/\s+/g, ' ').toLowerCase();
    return normalizedShipping !== normalizedBilling;
}

export function hasTransportDetails(
    doc: Pick<InvoiceDocumentData, 'transporterName' | 'lrNumber' | 'dispatchVehicleNumber'>
): boolean {
    return Boolean(
        doc.transporterName?.trim() ||
        doc.lrNumber?.trim() ||
        doc.dispatchVehicleNumber?.trim()
    );
}

/** CGST Rule 48(1) copy labels apply only to Regular GST tax invoices on sheet formats (A4/A5). */
export function supportsGstCopyLabels(
    doc: Pick<InvoiceDocumentData, 'kind' | 'taxRegime' | 'isMandatoryGstInvoice'>,
    paperSize?: InvoicePaperSize
): boolean {
    if (paperSize && PAPER_SIZE_META[paperSize]?.isThermal) return false;
    return doc.kind === 'sale' && doc.taxRegime === 'Regular' && doc.isMandatoryGstInvoice;
}

export const DEFAULT_INVOICE_TEMPLATE: InvoiceTemplateConfig = {
    theme: 'classic-gst',
    paperSize: 'a4',
    accentColor: '#1e293b',
    bankDetails: { ...DEFAULT_BANK_DETAILS },
    signatoryImage: undefined,
    signatoryLabel: 'Authorized Signatory',
    fields: { ...DEFAULT_INVOICE_FIELDS },
};

export interface PaperSizeMeta {
    id: InvoicePaperSize;
    label: string;
    shortLabel: string;
    widthMm: number;
    heightMm: number | null; // null = continuous thermal roll
    marginMm: number;
    isThermal: boolean;
    previewMaxWidthPx: number;
    cssPageSize: string;
    cssPageMargin: string;
}

export const PAPER_SIZE_META: Record<InvoicePaperSize, PaperSizeMeta> = {
    a4: {
        id: 'a4',
        label: 'A4 (210 × 297 mm)',
        shortLabel: 'A4',
        widthMm: 210,
        heightMm: 297,
        marginMm: 10,
        isThermal: false,
        previewMaxWidthPx: 794,
        cssPageSize: 'A4 portrait',
        cssPageMargin: '10mm',
    },
    a5: {
        id: 'a5',
        label: 'A5 (148 × 210 mm)',
        shortLabel: 'A5',
        widthMm: 148,
        heightMm: 210,
        marginMm: 8,
        isThermal: false,
        previewMaxWidthPx: 560,
        cssPageSize: 'A5 portrait',
        cssPageMargin: '8mm',
    },
    'thermal-80mm': {
        id: 'thermal-80mm',
        label: 'Thermal 80mm (3-inch)',
        shortLabel: '80mm',
        widthMm: 80,
        heightMm: null,
        marginMm: 3,
        isThermal: true,
        previewMaxWidthPx: 302,
        cssPageSize: '80mm auto',
        cssPageMargin: '2mm',
    },
    'thermal-58mm': {
        id: 'thermal-58mm',
        label: 'Thermal 58mm (2-inch)',
        shortLabel: '58mm',
        widthMm: 58,
        heightMm: null,
        marginMm: 2.5,
        isThermal: true,
        previewMaxWidthPx: 220,
        cssPageSize: '58mm auto',
        cssPageMargin: '2mm',
    },
};

export const PAPER_SIZE_ORDER: InvoicePaperSize[] = ['thermal-58mm', 'thermal-80mm', 'a5', 'a4'];

export interface ThemeMeta {
    id: InvoiceTheme;
    label: string;
    description: string;
    recommendedPaperSize: InvoicePaperSize;
}

export const THEME_META: Record<InvoiceTheme, ThemeMeta> = {
    'classic-gst': {
        id: 'classic-gst',
        label: 'Classic GST',
        description: 'Structured B2B tax invoice with bordered table, GST split, bank block, and signature.',
        recommendedPaperSize: 'a4',
    },
    'compact-modern': {
        id: 'compact-modern',
        label: 'Compact Modern',
        description: 'Clean high-density layout with accent header bar, ideal for A4 and A5 sheets.',
        recommendedPaperSize: 'a5',
    },
    'thermal-80mm': {
        id: 'thermal-80mm',
        label: 'Thermal 80mm',
        description: '3-inch retail counter receipt with centered header, dashed separators, and UPI QR.',
        recommendedPaperSize: 'thermal-80mm',
    },
    'thermal-58mm': {
        id: 'thermal-58mm',
        label: 'Thermal 58mm',
        description: '2-inch compact counter receipt optimized for narrow thermal rolls.',
        recommendedPaperSize: 'thermal-58mm',
    },
};

export const ACCENT_COLOR_PRESETS = [
    { label: 'Slate', value: '#1e293b' },
    { label: 'Crimson', value: '#b91c1c' },
    { label: 'Royal Blue', value: '#1d4ed8' },
    { label: 'Emerald', value: '#047857' },
    { label: 'Indigo', value: '#4338ca' },
    { label: 'Charcoal', value: '#111827' },
];

export function resolveInvoiceTemplate(
    template?: Partial<InvoiceTemplateConfig> | null
): InvoiceTemplateConfig {
    return {
        theme: template?.theme ?? DEFAULT_INVOICE_TEMPLATE.theme,
        paperSize: template?.paperSize ?? DEFAULT_INVOICE_TEMPLATE.paperSize,
        accentColor: template?.accentColor || DEFAULT_INVOICE_TEMPLATE.accentColor,
        bankDetails: {
            ...DEFAULT_BANK_DETAILS,
            ...(template?.bankDetails || {}),
        },
        signatoryImage: template?.signatoryImage,
        signatoryLabel: template?.signatoryLabel?.trim()
            ? template.signatoryLabel
            : DEFAULT_INVOICE_TEMPLATE.signatoryLabel,
        fields: {
            ...DEFAULT_INVOICE_FIELDS,
            ...(template?.fields || {}),
        },
    };
}

export function resolveEffectiveTheme(
    templateTheme: InvoiceTheme,
    paperSize: InvoicePaperSize
): InvoiceTheme {
    if (paperSize === 'thermal-58mm') return 'thermal-58mm';
    if (paperSize === 'thermal-80mm') return 'thermal-80mm';
    if (templateTheme === 'compact-modern') return 'compact-modern';
    return 'classic-gst';
}

export function hasBankDetails(bank?: InvoiceBankDetails | null): boolean {
    if (!bank) return false;
    return Boolean(
        bank.bankName?.trim() ||
        bank.accountHolderName?.trim() ||
        bank.accountNumber?.trim() ||
        bank.ifscCode?.trim() ||
        bank.branchName?.trim()
    );
}

export interface InvoiceLineItem {
    id: string;
    name: string;
    specs?: string;
    hsnCode?: string;
    quantity: number;
    unitPrice: number;
    discountAmount: number;
    discountPercent?: number;
    netAmount: number;
    isBuyback?: boolean;
    serialNumbers?: string;
    buybackDetails?: string;
    notes?: string;
    internalProfit?: number | null;
}

export interface InvoiceDocumentData {
    kind: 'sale' | 'return' | 'quotation' | 'service';
    documentTitle: string;
    documentNumber: string;
    date: string;
    customerName: string;
    customerPhone?: string;
    customerGst?: string;
    billingAddress?: string;
    shippingAddress?: string;
    transporterName?: string;
    lrNumber?: string;
    dispatchVehicleNumber?: string;
    copyLabel?: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    saleCategory?: string;
    vehicleSummary?: string;
    items: InvoiceLineItem[];
    itemsTotal: number;
    totalItemDiscount: number;
    netSubtotal: number;
    buybackTotal: number;
    clubBuybackDiscount?: boolean;
    additionalCharges?: { description: string; amount: number };
    overallDiscountAmount: number;
    redeemedPoints?: number;
    pointsValue: number;
    priceIncludesTax: boolean;
    taxRegime: 'Regular' | 'Composition';
    /** Per-rate CGST/SGST/IGST lines; the only source for the printed GST breakup. */
    gstRows: ReceiptGstRow[];
    taxAmount: number;
    taxableValue: number;
    isInterstate: boolean;
    placeOfSupplyLabel?: string;
    total: number;
    amountInWords: string;
    payments: { method: string; amount: number; referenceNumber?: string }[];
    balanceDue: number;
    /** Amount a UPI QR / pay link may ask for; 0 when nothing is collectable. */
    amountPayable: number;
    status: string;
    paymentDueDate?: string;
    notes?: string;
    estimatedProfit?: number;
    isMandatoryGstInvoice: boolean;
    isBillOfSupply?: boolean;
    compositionDeclaration?: string;
    /** Set only on cancelled bills, which print with a void stamp. */
    cancellation?: { date?: string; reason?: string; by?: string };
}

export function normalizeInvoiceDocumentFromTransaction(
    tx: Transaction,
    firm: Firm,
    productTypes: ProductType[] = [],
    loyaltySettings?: LoyaltySettings,
    copyType?: SingleInvoiceCopyType
): InvoiceDocumentData {
    const isQuotation = isQuotationTransaction(tx);
    const isReturn = tx.type === 'Return';

    let runningItemDiscount = 0;
    let runningTotalCost = 0;
    let runningRegularItemsGross = 0;
    let runningBuybackTotal = 0;

    const getHsn = (item: Transaction['items'][number]) => {
        if (item.hsnCode) return item.hsnCode;
        const match = productTypes.find(pt => `${pt.brandName} ${pt.name}` === item.name || pt.name === item.name);
        return match?.hsnCode || '';
    };

    const items: InvoiceLineItem[] = tx.items.map((item, idx) => {
        const gross = item.price * item.quantity;
        let discountAmount = 0;
        if (item.discount) {
            if (item.discount.type === 'percentage') {
                discountAmount = gross * (item.discount.value / 100);
            } else {
                discountAmount = item.discount.value * item.quantity;
            }
        }
        const net = gross - discountAmount;

        let itemProfit: number | null = null;
        if (!item.isBuyback && !item.isCustom && item.purchasePrice !== undefined) {
            const cost = item.purchasePrice * item.quantity;
            const lineRate = tx.taxRegime === 'Regular' && tx.priceIncludesTax
                ? item.gstRate ?? getGstRateForHsn(item.hsnCode) ?? firm.financials.gstRate
                : 0;
            const exTaxNet = item.taxableValue ?? net / (1 + lineRate / 100);
            itemProfit = exTaxNet - cost;
        }

        if (item.isBuyback) {
            runningBuybackTotal += gross;
        } else {
            runningRegularItemsGross += gross;
            runningItemDiscount += discountAmount;
            if (item.purchasePrice !== undefined) {
                runningTotalCost += item.purchasePrice * item.quantity;
            }
        }

        const specs = [
            item.specifications?.capacity,
            item.specifications?.technology,
            item.specifications?.cRating,
        ].filter(Boolean).join(' / ');

        const buybackDetails = item.isBuyback
            ? [item.buybackBrand, item.buybackCapacity, item.buybackSerialNumber].filter(Boolean).join(' / ')
            : undefined;

        return {
            id: `${item.id}-${idx}`,
            name: item.name,
            specs: specs || undefined,
            hsnCode: getHsn(item) || undefined,
            quantity: item.quantity,
            unitPrice: Math.abs(item.price),
            discountAmount,
            discountPercent: item.discount?.type === 'percentage' && discountAmount > 0 ? item.discount.value : undefined,
            netAmount: net,
            isBuyback: item.isBuyback,
            serialNumbers: item.serialNumbers || undefined,
            buybackDetails: buybackDetails || undefined,
            notes: item.notes || undefined,
            internalProfit: itemProfit,
        };
    });

    // Buybacks are printed as their own credit line, so the printed subtotal excludes them.
    const netSubtotal = runningRegularItemsGross - runningItemDiscount;
    const additionalChargesAmount = tx.additionalCharges?.amount || 0;
    const baseForOverallDiscount = netSubtotal + runningBuybackTotal + additionalChargesAmount;
    const overallDiscountAmount = tx.discount.type === 'percentage'
        ? baseForOverallDiscount * (tx.discount.value / 100)
        : tx.discount.value;

    const pointsValue = (tx.redeemedPoints || 0) * (loyaltySettings?.redemptionValue || 1);

    const revenueForProfit = tx.priceIncludesTax
        ? tx.total - tx.taxAmount
        : (runningRegularItemsGross - runningItemDiscount) + additionalChargesAmount - overallDiscountAmount - pointsValue;
    const estimatedProfit = revenueForProfit - runningTotalCost;

    const { placeOfSupply, isInterstate: derivedInterstate } = resolveGstMetadata({
        placeOfSupply: tx.placeOfSupply,
        customerGst: tx.customerGst,
        sellerGstin: firm.shopDetails.gstin,
    });
    // The split saved with the bill wins, so a later firm GSTIN edit cannot relabel its tax.
    const isInterstate = tx.isInterstate ?? derivedInterstate;
    const placeOfSupplyName = INDIAN_STATES.find(s => s.code === placeOfSupply)?.name;
    const placeOfSupplyLabel = placeOfSupplyName ? `${placeOfSupply} - ${placeOfSupplyName}` : undefined;

    const gstRows = buildReceiptGstRows({
        items: tx.items.map(item => ({
            price: item.price,
            quantity: item.quantity,
            discount: item.discount,
            hsnCode: getHsn(item) || undefined,
            gstRate: item.gstRate,
        })),
        additionalChargesAmount: tx.additionalCharges?.amount || 0,
        total: tx.total,
        taxAmount: tx.taxAmount,
        taxRegime: tx.taxRegime,
        fallbackGstRate: firm.financials.gstRate,
        isInterstate,
        totalCgst: tx.totalCgst,
        totalSgst: tx.totalSgst,
        totalIgst: tx.totalIgst,
        taxBuckets: tx.taxBuckets,
    });

    const paidTotal = tx.payments.reduce((sum, p) => sum + p.amount, 0);
    const balanceDue = isReturn ? Math.max(0, tx.total - paidTotal) : computeTransactionBalanceDue(tx);

    const compositionBill = isBillOfSupply(tx);
    const documentTitle = getReceiptDocumentTitle(tx);
    const isMandatoryGstInvoice = !isQuotation && !isReturn && tx.taxRegime === 'Regular';
    const shippingAddress = tx.shippingAddress?.trim() || undefined;
    const transporterName = tx.transporterName?.trim() || undefined;
    const lrNumber = tx.lrNumber?.trim() || undefined;
    const dispatchVehicleNumber = tx.dispatchVehicleNumber?.trim() || undefined;

    return {
        kind: isQuotation ? 'quotation' : isReturn ? 'return' : 'sale',
        documentTitle,
        documentNumber: tx.invoiceNumber || tx.id,
        date: tx.date,
        customerName: tx.customerName,
        customerPhone: tx.customerPhone,
        customerGst: tx.customerGst,
        billingAddress: tx.billingAddress,
        shippingAddress,
        transporterName,
        lrNumber,
        dispatchVehicleNumber,
        copyLabel: isMandatoryGstInvoice && copyType ? INVOICE_COPY_LABELS[copyType] : undefined,
        vehicleNumber: tx.vehicleNumber,
        vehicleModel: tx.vehicleModel,
        saleCategory: tx.saleCategory,
        items,
        itemsTotal: runningRegularItemsGross,
        totalItemDiscount: runningItemDiscount,
        netSubtotal,
        buybackTotal: runningBuybackTotal,
        clubBuybackDiscount: tx.clubBuybackDiscount,
        additionalCharges: tx.additionalCharges && tx.additionalCharges.amount > 0
            ? { description: tx.additionalCharges.description, amount: tx.additionalCharges.amount }
            : undefined,
        overallDiscountAmount,
        redeemedPoints: tx.redeemedPoints,
        pointsValue,
        priceIncludesTax: Boolean(tx.priceIncludesTax),
        taxRegime: tx.taxRegime,
        gstRows,
        cancellation: tx.status === 'Cancelled'
            ? { date: tx.cancelledAt, reason: tx.cancelReason, by: tx.cancelledBy }
            : undefined,
        taxAmount: tx.taxAmount,
        taxableValue: tx.total - tx.taxAmount,
        isInterstate,
        placeOfSupplyLabel,
        total: tx.total,
        amountInWords: numberToIndianWords(Math.max(0, tx.total)),
        payments: tx.payments.map(p => ({ method: p.method, amount: p.amount, referenceNumber: p.referenceNumber })),
        balanceDue,
        amountPayable: computeTransactionBalanceDue(tx),
        status: tx.status,
        paymentDueDate: tx.paymentDueDate,
        notes: tx.notes,
        estimatedProfit,
        isMandatoryGstInvoice,
        isBillOfSupply: compositionBill,
        compositionDeclaration: compositionBill ? COMPOSITION_RULE_49_DECLARATION : undefined,
    };
}

/** Payment and standby-deposit lines printed in the notes of a service receipt. */
function buildServiceReceiptNotes(job: ServiceJob, currency: string, invoiceRef?: string): string | undefined {
    const money = (value: number) => `${currency}${value.toFixed(2)}`;
    const charge = Number(job.chargeAmount || 0);
    const loaner = job.standbyLoaner;
    const applied = loaner?.depositAppliedToService ?? 0;
    const lines: string[] = [];
    if (invoiceRef) lines.push(`Invoice Ref: ${invoiceRef}`);
    if (job.deliveredDate) {
        const payment = charge <= 0 ? 'No Charge'
            : applied >= charge ? 'Paid from deposit'
                : job.paymentStatus === 'Due' ? 'Due (Udhaar)'
                    : [job.paymentMethod, job.paymentStatus && `(${job.paymentStatus})`].filter(Boolean).join(' ') || 'N/A';
        lines.push(`Payment: ${payment}`);
    }
    if (loaner) {
        lines.push(`Standby Battery: ${loaner.label} (SN: ${loaner.serialNumber}) - ${job.loanerStatus || 'Given'}${loaner.returnCondition ? `, ${loaner.returnCondition}` : ''}`);
        lines.push(`Deposit Collected (${loaner.depositPaymentMethod}): ${money(loaner.depositAmount)}`);
        if (loaner.rentalFeeCharged) lines.push(`Standby Rental Fee: ${money(loaner.rentalFeeCharged)}`);
        if (loaner.damageDeduction) lines.push(`Standby Damage Deduction: ${money(loaner.damageDeduction)}`);
        if (loaner.chargesTransactionId) lines.push(`Standby Charges Invoice: ${loaner.chargesTransactionId}`);
        if (applied > 0) lines.push(`${loaner.depositAppliedTransactionId ? 'Deposit Applied to Service' : 'Deposit Held for Service'}: ${money(applied)}`);
        if (loaner.depositStatus === 'Forfeited') {
            lines.push(`Deposit Forfeited${loaner.forfeitureReason ? ` (${loaner.forfeitureReason})` : ''}`);
        } else if (loaner.returnedDate) {
            lines.push(`Deposit Refunded${loaner.refundPaymentMethod ? ` (${loaner.refundPaymentMethod})` : ''}: ${money(loaner.depositRefundedAmount ?? 0)}`);
        }
    } else if (job.loanerItemDetails) {
        lines.push(`Standby Battery: ${job.loanerItemDetails}${job.loanerStatus ? ` (${job.loanerStatus})` : ''}`);
    }
    return lines.length > 0 ? lines.join('\n') : undefined;
}

export function normalizeInvoiceDocumentFromServiceJob(
    job: ServiceJob,
    firm: Firm,
    invoiceRef?: string
): InvoiceDocumentData {
    const amount = Number(job.chargeAmount || 0);
    // A paid job asks for nothing more; a deposit already set against the charge reduces the ask.
    const amountPayable = job.paymentStatus === 'Paid'
        ? 0
        : Math.max(0, amount - (job.standbyLoaner?.depositAppliedToService ?? 0));
    return {
        kind: 'service',
        documentTitle: 'Service Receipt',
        documentNumber: job.id,
        date: job.deliveredDate || job.receivedDate || new Date().toISOString(),
        customerName: job.customerName,
        customerPhone: job.customerPhone,
        vehicleSummary: job.vehicleDetails,
        items: [
            {
                id: job.id,
                name: job.issueDescription || 'Battery Charging / Service',
                hsnCode: '9985',
                quantity: 1,
                unitPrice: amount,
                discountAmount: 0,
                netAmount: amount,
                notes: job.notes,
            },
        ],
        itemsTotal: amount,
        totalItemDiscount: 0,
        netSubtotal: amount,
        buybackTotal: 0,
        overallDiscountAmount: 0,
        pointsValue: 0,
        priceIncludesTax: false,
        taxRegime: firm.financials.taxRegime,
        gstRows: [],
        taxAmount: 0,
        taxableValue: amount,
        isInterstate: false,
        total: amount,
        amountInWords: numberToIndianWords(Math.max(0, amount)),
        payments: [],
        balanceDue: 0,
        amountPayable,
        status: job.status,
        notes: buildServiceReceiptNotes(job, firm.financials.currencySymbol || '₹', invoiceRef),
        isMandatoryGstInvoice: false,
    };
}

export function buildSampleInvoiceDocument(firm: Firm): InvoiceDocumentData {
    const isRegular = firm.financials.taxRegime === 'Regular';
    const gstRate = isRegular ? (firm.financials.gstRate || 18) : 0;
    const sampleTx: Transaction = {
        id: 'INV-2026-0142',
        invoiceNumber: 'INV-2026-0142',
        firmId: firm.id,
        type: 'Sale',
        date: new Date().toISOString(),
        customerName: 'Sharma Auto Electricals',
        customerPhone: '+91 98111 22334',
        customerGst: '07AABCS1429B1Z5',
        billingAddress: 'Plot 14, Industrial Area Phase 2, New Delhi',
        shippingAddress: 'Warehouse 8, Sector 63, Noida, Uttar Pradesh',
        transporterName: 'VRL Logistics',
        lrNumber: 'LR-2026-0412',
        dispatchVehicleNumber: 'DL 01 GC 8842',
        vehicleNumber: 'DL 01 CA 4821',
        vehicleModel: 'Maruti Swift Dzire',
        saleCategory: '4-Wheeler',
        placeOfSupply: firm.shopDetails.gstin?.substring(0, 2) || '07',
        items: [
            {
                id: 'SAMPLE-1',
                name: 'Exide Mileage MRED35L',
                quantity: 2,
                price: 4500,
                serialNumbers: 'EXM-2604-8821, EXM-2604-8822',
                hsnCode: '85071000',
                discount: { type: 'percentage', value: 5 },
                specifications: { capacity: '35Ah', voltage: '12V', technology: 'Flat Plate' },
            },
            {
                id: 'SAMPLE-2',
                name: 'Distilled Water & Terminal Service',
                quantity: 1,
                price: 450,
                hsnCode: '9985',
                discount: { type: 'fixed', value: 0 },
            },
        ],
        subtotal: 9000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: firm.financials.taxRegime,
        priceIncludesTax: false,
        taxAmount: isRegular ? Number(((9000 * gstRate) / 100).toFixed(2)) : 0,
        total: isRegular ? Number((9000 + (9000 * gstRate) / 100).toFixed(2)) : 9000,
        // Part-paid so the preview also shows the balance and UPI QR blocks.
        payments: [{ method: 'Cash', amount: 5000 }],
        status: 'Due',
        notes: 'Warranty card handed over at delivery.',
    };
    return normalizeInvoiceDocumentFromTransaction(sampleTx, firm, [], undefined, isRegular ? 'original' : undefined);
}

export function buildSampleServiceReceiptDocument(firm: Firm): InvoiceDocumentData {
    const sampleJob: ServiceJob = {
        id: 'SRV-2026-089',
        customerName: 'Rajesh Kumar',
        customerPhone: '+91 98765 00123',
        vehicleDetails: 'Honda Activa 6G • DL 04 SB 7731',
        issueDescription: 'Deep Discharge Battery Charging & Specific Gravity Test',
        receivedDate: new Date().toISOString(),
        status: 'Completed' as ServiceJob['status'],
        chargeAmount: 350,
        notes: 'Gravity restored to 1.260 across all cells.',
        priority: 'Medium',
    };
    return normalizeInvoiceDocumentFromServiceJob(sampleJob, firm);
}

/** UPI pay link for what is still owed on a document (`''` when nothing is). */
export function buildInvoiceUpiLink(doc: InvoiceDocumentData, firm: Firm): string {
    return buildUpiPayLink({
        upiId: firm.financials.upiId,
        payeeName: firm.shopDetails.name,
        amount: doc.amountPayable,
        note: `${doc.kind === 'service' ? 'Service' : 'Invoice'} ${doc.documentNumber}`,
    });
}

/**
 * Formats currency values safely for built-in jsPDF WinAnsi fonts (Helvetica).
 * The standard Helvetica font lacks the Unicode Rupee glyph (₹ / U+20B9),
 * so we cleanly fall back to "Rs. " for INR while preserving ASCII symbols.
 */
export function formatPdfCurrency(amount: number, currencySymbol = '₹'): string {
    const safePrefix = currencySymbol === '₹' || /[^\x20-\x7E]/.test(currencySymbol)
        ? 'Rs. '
        : currencySymbol;
    const abs = Math.abs(amount);
    const formatted = abs.toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
    return amount < 0 ? `-${safePrefix}${formatted}` : `${safePrefix}${formatted}`;
}

/**
 * Replaces characters unsupported by standard PDF WinAnsi encoding
 * so jsPDF never emits garbled symbols.
 */
export function sanitizePdfText(text: string): string {
    return text
        .replace(/₹/g, 'Rs. ')
        .replace(/[–—]/g, '-')
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/•/g, '-')
        .replace(/×/g, 'x')
        .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, '');
}

/** One-line cancellation note shared by the on-screen, printed and PDF bill. */
export function formatCancellationNote(c: NonNullable<InvoiceDocumentData['cancellation']>): string {
    return [
        c.date ? `Cancelled on ${new Date(c.date).toLocaleDateString('en-IN')}` : 'Cancelled',
        c.by ? ` by ${c.by}` : '',
        c.reason ? `. Reason: ${c.reason}` : '',
    ].join('');
}

/** True when any text in `value` would be dropped by `sanitizePdfText` (e.g. Devanagari names). */
export function hasUnsupportedPdfText(value: unknown): boolean {
    return /[^\x00-\xFF₹–—‘’“”•×]/.test(JSON.stringify(value) ?? '');
}

const DYNAMIC_PRINT_STYLE_ID = 'saledge-dynamic-print-page';

export function applyDynamicPrintPageStyle(paperSize: InvoicePaperSize): void {
    if (typeof document === 'undefined') return;
    const meta = PAPER_SIZE_META[paperSize];
    let styleEl = document.getElementById(DYNAMIC_PRINT_STYLE_ID) as HTMLStyleElement | null;
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = DYNAMIC_PRINT_STYLE_ID;
        document.head.appendChild(styleEl);
    }
    styleEl.textContent = `@media print {
  @page {
    size: ${meta.cssPageSize};
    margin: ${meta.cssPageMargin};
  }
  #receipt-content {
    width: ${meta.isThermal ? `${meta.widthMm}mm` : '100%'} !important;
    max-width: ${meta.isThermal ? `${meta.widthMm}mm` : '100%'} !important;
    margin: 0 auto !important;
  }
}`;
}

export function removeDynamicPrintPageStyle(): void {
    if (typeof document === 'undefined') return;
    const styleEl = document.getElementById(DYNAMIC_PRINT_STYLE_ID);
    if (styleEl) {
        styleEl.remove();
    }
}
