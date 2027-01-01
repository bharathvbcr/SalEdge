
export type PaymentMethod = 'Cash' | 'Card' | 'UPI' | 'Bank Transfer';

export interface ProductType {
    id: string;
    brandName: string;
    name: string;
    category: string;
    hsnCode?: string; // New: HSN Code for GST Compliance
    specifications: {
        capacity: string; // e.g., 150Ah
        voltage: string;  // e.g., 12V
        technology?: 'Tubular' | 'Flat Plate' | 'SMF' | 'Gel' | 'Lithium'; // New: Battery Tech
        cRating?: 'C10' | 'C20' | 'C5' | 'N/A'; // New: Solar vs Normal
    };
    defaultGuaranteeMonths?: number; // Free Replacement
    defaultWarrantyMonths?: number; // Pro-rata
    lowStockThreshold?: number;
    barcode?: string; // Product-level barcode/SKU for scanning
}

export interface Supplier {
    id: string;
    name: string;
    contactPerson: string;
    phone: string;
    email?: string;
    gstin?: string;
    address?: string;
    openingBalance?: number;
    openingBalanceDate?: string;
}

export interface ScrapItem {
    id: string;
    date: string;
    sourceTransactionId?: string; // If from buyback
    productName: string; // e.g., "Old Exide 150Ah"
    category: string;
    quantity: number;
    purchasePrice: number; // Cost (buyback price)
    status: 'In Stock' | 'Sold' | 'Disposed';
    notes?: string;
}

export interface InventoryItem {
    id: string;
    firmId: string; // Legacy field — inventory is shared across billing firms (see sharedInventory.ts)
    productTypeId: string; // Replaces 'name' for data consistency
    supplierId?: string; // New: Link to Supplier
    type: 'New' | 'Refurbished';
    serialNumber: string;
    batchNumber?: string;
    purchaseDate: string;
    purchasePrice: number; // This is the Dealer Price (Cost) for this batch
    mrp: number; // This is the MRP for this batch
    stock: number;
}

export enum ServiceJobStatus {
    PENDING = 'Pending',
    IN_PROGRESS = 'In Progress',
    WAITING_FOR_PARTS = 'Waiting for Parts',
    SENT_TO_COMPANY = 'Sent to Company', // RMA
    READY_FOR_PICKUP = 'Ready for Pickup',
    COMPLETED = 'Completed',
    DELIVERED = 'Delivered',
}

export type StandbyBatteryStatus = 'Available' | 'Checked Out' | 'Maintenance' | 'Retired';
export type StandbyBatteryCondition = 'Good' | 'Fair' | 'Weak' | 'Damaged';
export type StandbyDepositStatus = 'Held' | 'Refunded' | 'Forfeited';

export interface StandbyBattery {
    id: string;
    serialNumber: string;
    label: string;
    capacity: string;
    status: StandbyBatteryStatus;
    condition: StandbyBatteryCondition;
    defaultDeposit: number;
    defaultDailyRentalRate: number;
    currentJobId?: string;
    addedDate: string;
    retiredDate?: string;
    notes?: string;
}

export interface StandbyLoanerAssignment {
    standbyBatteryId: string;
    serialNumber: string;
    label: string;
    capacity?: string;
    checkoutDate: string;
    expectedReturnDate: string;
    returnedDate?: string;
    returnCondition?: StandbyBatteryCondition;
    depositAmount: number;
    depositPaymentMethod: PaymentMethod;
    dailyRentalRate: number;
    depositStatus: StandbyDepositStatus;
    depositReceiptVoucherId?: string;
    depositRefundVoucherId?: string;
    rentalFeeCharged?: number;
    damageDeduction?: number;
    depositRefundedAmount?: number;
    depositAppliedToService?: number;
    /** Invoice that consumed depositAppliedToService; until set, that amount is still held. */
    depositAppliedTransactionId?: string;
    /** Invoice recording rental, damage or forfeiture as income. */
    chargesTransactionId?: string;
    refundPaymentMethod?: PaymentMethod;
    forfeitureReason?: string;
}

export interface ServiceJob {
    id: string;
    customerId?: string;
    customerName: string;
    customerPhone: string;
    vehicleDetails: string;
    issueDescription: string;
    receivedDate: string;
    estimatedCompletionDate?: string;
    status: ServiceJobStatus;
    assignedTo?: string;
    chargeAmount?: number;
    notes?: string;
    priority: 'Low' | 'Medium' | 'High';
    loanerItemDetails?: string; // Legacy free-text or formatted label for standby battery
    loanerStatus?: 'Given' | 'Returned'; // Track loaner return
    standbyLoaner?: StandbyLoanerAssignment; // Pool-backed standby assignment & deposit tracking

    // Delivery & POS Billing Fields (optional for backward compatibility with legacy jobs)
    firmId?: string;
    deliveredDate?: string;
    paymentMethod?: 'Cash' | 'Card' | 'UPI' | 'Bank Transfer' | 'Cheque';
    paymentStatus?: 'Paid' | 'Due';
    transactionId?: string;
    sacCode?: string;

    // RMA / Warranty Claim Fields
    warrantyClaim?: {
        isClaim: boolean;
        claimId?: string; // Link to dedicated WarrantyClaim
        warrantyLogId?: string; // Link to WarrantyLog
        claimType?: WarrantyClaimType;
        companyName?: string;
        supplierId?: string;
        ticketNumber?: string;
        sentDate?: string;
        receivedDate?: string;
        oemApprovalStatus?: OemApprovalOutcome;
        replacementSerialNumber?: string;
        creditNoteReference?: string;
        proRataAmount?: number;
        companyRemarks?: string; // e.g., "Rejected - Physical Damage" or "Approved - Replacement"
        claimDocumentGeneratedAt?: string;
    };
}

export interface LineTaxBreakdown {
    hsnCode?: string;
    gstRate: number;
    cgstRate: number;
    sgstRate: number;
    igstRate: number;
    taxableValue: number;
    cgstAmount: number;
    sgstAmount: number;
    igstAmount: number;
    lineTotal: number;
}

export interface TransactionTaxBucket {
    rate: number;
    taxableValue: number;
    cgstAmount: number;
    sgstAmount: number;
    igstAmount: number;
    taxAmount: number;
    lineTotal: number;
}

export interface Transaction {
    id: string;
    invoiceNumber?: string; // Server-assigned sequential GST invoice number (or validated manual override)
    originalInvoiceNumber?: string; // Original invoice number for credit notes / returns
    quotationNumber?: string; // Preserved quotation number when converted to a sale
    firmId: string; // ID of the firm that made the sale
    type: 'Sale' | 'Return'; // New: Support for Credit Notes
    originalTransactionId?: string; // New: Link for returns
    date: string;
    customerId?: string;
    customerName: string;
    customerPhone?: string;
    customerGst?: string; // New: For B2B
    billingAddress?: string; // New: For Invoice
    vehicleNumber?: string; // New: Critical for Warranty
    vehicleModel?: string; // New: Separate Model field
    saleCategory?: string; // e.g. 2-Wheeler, Truck, Inverter, Generator

    // GST Compliance Fields
    placeOfSupply?: string; // State code (e.g., "07" for Delhi)
    isInterstate?: boolean; // Auto-computed from state codes
    eInvoiceIrn?: string; // E-invoice IRN (for B2B > 5 Cr)
    eInvoiceAckNo?: string; // E-invoice acknowledgement number
    eInvoiceAckDate?: string; // E-invoice acknowledgement date (ISO)
    eInvoiceStatus?: 'Not Generated' | 'Pending' | 'Generated' | 'MockGenerated' | 'Cancelled' | 'Failed';
    eInvoiceCancelReason?: string;
    eInvoiceCancelRemarks?: string;
    eInvoiceCancelledAt?: string;
    eWayBillNo?: string; // E-way bill number (goods > 50k)
    eWayBillDate?: string; // E-way bill valid-from date (ISO)
    eWayBillStatus?: 'Not Generated' | 'Pending' | 'Generated' | 'MockGenerated' | 'Cancelled' | 'Failed';
    eWayBillCancelReason?: string;
    eWayBillCancelRemarks?: string;
    eWayBillCancelledAt?: string;

    items: {
        id: string; // This will be the inventoryId for stock items
        name: string; // The denormalized name at time of sale
        quantity: number;
        price: number;
        purchasePrice?: number; // Added for profit calculation
        serialNumbers?: string;
        isBuyback?: boolean;
        buybackBrand?: string;
        buybackCapacity?: string;
        buybackSerialNumber?: string;
        isCustom?: boolean;
        guaranteePeriodMonths?: number;
        warrantyPeriodMonths?: number;
        discount: {
            type: 'percentage' | 'fixed';
            value: number;
        };
        specifications?: {
            capacity?: string;
            voltage?: string;
            technology?: string;
            cRating?: string;
        };
        notes?: string;
        // GST Item Fields
        hsnCode?: string; // HSN/SAC code
        gstRate?: number; // Total GST rate (e.g., 18)
        cgstRate?: number; // CGST rate (e.g., 9)
        sgstRate?: number; // SGST rate (e.g., 9)
        igstRate?: number; // IGST rate (e.g., 18 for interstate)
        taxableValue?: number; // Reconciled ex-tax taxable value after pro-rata adjustments
        cgstAmount?: number;
        sgstAmount?: number;
        igstAmount?: number;
        lineTotal?: number; // Reconciled tax-inclusive line total
    }[];
    additionalCharges?: { // New: Installation, Service, etc.
        description: string;
        amount: number;
        hsnCode?: string; // SAC for services
        gstRate?: number;
        taxableValue?: number;
        cgstAmount?: number;
        sgstAmount?: number;
        igstAmount?: number;
        lineTotal?: number;
    };
    subtotal: number;
    discount: {
        type: 'percentage' | 'fixed';
        value: number;
    };
    redeemedPoints?: number; // New: Points used in this transaction
    taxRegime: 'Regular' | 'Composition';
    priceIncludesTax?: boolean;
    clubBuybackDiscount?: boolean;
    taxAmount: number;
    // GST Split Totals
    totalCgst?: number;
    totalSgst?: number;
    totalIgst?: number;
    taxBuckets?: TransactionTaxBucket[];
    total: number;
    payments: {
        method: 'Cash' | 'Card' | 'UPI' | 'Bank Transfer' | 'Cheque';
        amount: number;
        referenceNumber?: string;
    }[];
    status: 'Paid' | 'Due' | 'Quotation' | 'Converted' | 'Expired' | 'Cancelled';
    cancelledAt?: string;
    cancelReason?: string;
    cancelledBy?: string;
    validUntil?: string; // Quotation validity date (YYYY-MM-DD or ISO)
    convertedToTransactionId?: string; // Invoice ID created when a quotation is converted
    revisedFromTransactionId?: string; // Original quotation ID when a quote is revised
    paymentDueDate?: string; // New: Track when udhaar is promised
    notes?: string;
}

export interface HeldBill {
    id: string;
    label?: string;
    savedAt: string;
    expiresAt: string;
    heldBy?: string;
    selectedFirmId: string;
    saleDate: string;
    validUntil?: string;
    customerId?: string;
    customerName: string;
    customerPhone: string;
    customerGst: string;
    billingAddress: string;
    vehicleNumber: string;
    vehicleModel: string;
    saleCategory: string;
    placeOfSupply: string;
    cart: unknown[];
    payments: unknown[];
    notes: string;
    wizardStep: number;
    overallDiscount?: { type: 'percentage' | 'fixed'; value: number };
    finalPriceOverride?: number | null;
    finalPriceLocked?: boolean;
    pricingMode?: 'final-drives' | 'discount-drives';
    clubBuybackWithDiscount?: boolean;
}

export interface PurchaseItem {
    productTypeId: string;
    type: 'New' | 'Refurbished';
    quantity: number;
    unitPrice: number; // Purchase Price (Excl Tax)
    mrp: number;
    taxRate: number;
    taxAmount: number;
    total: number;
    batchNumber?: string;
    serialNumbers?: string[]; // Optional at time of purchase entry, can be added later
    // GST Item Fields
    hsnCode?: string;
    cgstAmount?: number;
    sgstAmount?: number;
    igstAmount?: number;
}

export interface Purchase {
    id: string;
    firmId: string;
    supplierId: string;
    supplierInvoiceNumber: string;
    date: string; // Invoice Date
    entryDate: string; // System Date
    items: PurchaseItem[];
    subtotal: number;
    totalTax: number;
    // GST Compliance & Split Totals
    isInterstate?: boolean;
    placeOfSupply?: string; // State code (e.g., "27" for Maharashtra)
    totalCgst?: number;
    totalSgst?: number;
    totalIgst?: number;
    totalAmount: number;
    status: 'Received' | 'Ordered';
    paymentStatus: 'Paid' | 'Due' | 'Partial';
    paidAmount: number;
    paymentMethod?: PaymentMethod;
    paymentDueDate?: string;
    notes?: string;
    invoiceImage?: string; // Base64 data URL from upload or mobile companion
}

/** Pending vendor invoice photo captured on mobile companion (synced via API). */
export interface PurchaseInvoiceUpload {
    id: string;
    firmId: string;
    image: string;
    capturedAt: string;
    supplierInvoiceNumber?: string;
    notes?: string;
    /** Battery serial numbers scanned on mobile while capturing the invoice */
    scannedSerials?: string[];
}

export interface StockTakeAdjustment {
    inventoryItemId: string;
    countedQty: number;
    /** Stock on hand when this row was counted; the count is refused if it has changed since. */
    stockAtCount?: number;
}

export interface PaymentVoucher {
    id: string;
    date: string;
    type: 'Receipt' | 'Payment' | 'Contra'; // Receipt = From Customer, Payment = To Supplier/Expense
    firmId: string;
    partyType?: 'Customer' | 'Supplier';
    partyId?: string; // Stable Supplier ID or Customer ID (legacy "Name|Phone" migrated automatically)
    partyName: string; // Display Name
    amount: number;
    method: 'Cash' | 'Card' | 'UPI' | 'Bank Transfer' | 'Cheque';
    referenceNumber?: string; // Cheque No / UPI Ref
    notes?: string;
    serviceJobId?: string; // Linked service job for standby security deposit / refund
    /** 'StandbyDepositApplied' releases a held deposit into an invoice payment of the same method, so cash nets to zero. */
    voucherCategory?: 'General' | 'StandbyDeposit' | 'StandbyDepositRefund' | 'StandbyDepositApplied';
    appliedToTransactionId?: string; // Invoice settled by a 'StandbyDepositApplied' voucher
}

export type WarrantyLogClaimStatus = 'None' | 'Active' | 'Replaced' | 'Voided';

export type WarrantyClaimType = 'Free Replacement' | 'Pro-Rata';

export type WarrantyClaimStatus =
    | 'Open'
    | 'Testing'
    | 'Swapped'
    | 'Dispatched to OEM'
    | 'OEM Approved'
    | 'OEM Rejected'
    | 'Settled'
    | 'Closed';

export type OemApprovalOutcome =
    | 'Pending'
    | 'Approved - Replacement'
    | 'Approved - Credit Note'
    | 'Rejected';

export interface WarrantyProRataDetails {
    elapsedMonths: number;
    totalMonths: number;
    basisPrice: number;
    discountPercent: number;
    customerPayable: number;
    mode: 'slab' | 'linear' | 'manual';
    brandRule?: string;
    slabLabel?: string;
    overrideReason?: string;
    transactionId?: string;
}

export interface WarrantySettlementDetails {
    type: 'OEM Stock Replacement' | 'Supplier Credit Note';
    date: string;
    referenceNumber?: string;
    amount?: number;
    restockedSerialNumber?: string;
    restockedInventoryId?: string;
    voucherId?: string;
    notes?: string;
}

export interface WarrantyClaim {
    id: string;
    createdAt: string;
    updatedAt: string;
    status: WarrantyClaimStatus;
    claimType: WarrantyClaimType;
    warrantyLogId: string;
    originalSerialNumber: string;
    productName: string;
    productTypeId?: string;
    customerName: string;
    customerPhone: string;
    originalTransactionId: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    saleCategory?: string;
    linkedServiceJobId?: string;
    supplierId?: string;
    companyName?: string;
    oemTicketNumber?: string;
    sentDate?: string;
    receivedDate?: string;
    approvalOutcome?: OemApprovalOutcome;
    oemRemarks?: string;
    replacementInventoryId?: string;
    replacementSerialNumber?: string;
    replacementWarrantyLogId?: string;
    proRata?: WarrantyProRataDetails;
    settlement?: WarrantySettlementDetails;
    settlementReference?: string;
    claimDocumentGeneratedAt?: string;
    notes?: string;
}

export interface WarrantyLog {
    id: string;
    transactionId: string;
    inventoryId: string;
    productName: string;
    serialNumber: string;
    customerId?: string;
    customerName: string;
    customerPhone: string;
    saleDate: string;
    saleCategory?: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    guaranteePeriodMonths: number;
    guaranteeEndDate: string; // ISO string
    warrantyPeriodMonths: number;
    warrantyEndDate: string; // ISO string
    claimStatus?: WarrantyLogClaimStatus;
    activeClaimId?: string;
    replacedBySerialNumber?: string;
    parentWarrantyLogId?: string;
}


export type CustomerTier = 'Silver' | 'Gold' | 'Platinum';

export interface CustomerCustomPrice {
    productTypeId: string;
    price: number;
}

/** Legacy profile keyed by name|phone; migrated into CustomerMaster on load. */
export interface CustomerProfile {
    id: string; // legacy name|phone key or customerId
    name: string;
    phone: string;
    creditLimit?: number;
    customPrices?: CustomerCustomPrice[];
    notes?: string;
}

/** First-class customer master entity stored in MasterDataContext under stable customerId. */
export interface CustomerMaster {
    id: string;
    name: string;
    phone: string;
    address?: string;
    gstin?: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    saleCategory?: string;
    creditLimit?: number;
    /** Balance carried over from earlier books: positive = customer owes, negative = advance held. */
    openingBalance?: number;
    openingBalanceDate?: string;
    customPrices?: CustomerCustomPrice[];
    notes?: string;
    createdAt: string;
    updatedAt: string;
    /** Set when removed from the directory; kept so the backfill never recreates the customer. */
    deletedAt?: string;
}

/** Enriched customer view combining CustomerMaster with derived ledger totals. */
export interface Customer extends CustomerMaster {
    totalSpent: number;
    totalDue: number;
    loyaltyPoints: number;
    tier?: CustomerTier;
    tierDiscountPercent?: number;
    firstSeen: string;
    lastSeen: string;
    transactionIds: string[];
    serviceJobIds: string[];
}

export type ExpenseReceiptMimeType = 'image/jpeg' | 'image/png' | 'application/pdf';

export interface ExpenseCategoryMaster {
    id: string;
    name: string;
    defaultGstRate?: number;
    defaultHsnSac?: string;
    defaultItcEligible?: boolean;
    isArchived?: boolean;
    isSystem?: boolean;
    createdAt?: string;
    updatedAt?: string;
}

export interface ExpenseLineItem {
    id: string;
    categoryId?: string;
    category: string;
    description: string;
    hsnSac?: string;
    taxableValue: number;
    gstRate: number;
    cgstAmount: number;
    sgstAmount: number;
    igstAmount: number;
    taxAmount: number;
    lineTotal: number;
    itcEligible: boolean;
}

export interface ExpenseReceiptAttachment {
    id: string;
    filename: string;
    mimeType: ExpenseReceiptMimeType;
    sizeBytes: number;
    uploadedAt: string;
    sha256?: string;
}

export interface Expense {
    id: string;
    date: string;
    /** Primary category label (first line item's category or legacy flat category). */
    category: string;
    /** Voucher summary description. */
    description: string;
    /** Grand total paid across all lines (taxable + GST); equals flat amount for legacy expenses. */
    amount: number;
    method?: PaymentMethod;
    /** Firm this expense voucher belongs to (used for Regular vs Composition ITC & firm filtering). */
    firmId?: string;
    vendorName?: string;
    vendorGstin?: string;
    supplierId?: string;
    invoiceNumber?: string;
    isGst?: boolean;
    placeOfSupply?: string;
    isInterstate?: boolean;
    items?: ExpenseLineItem[];
    subtotal?: number;
    taxAmount?: number;
    totalCgst?: number;
    totalSgst?: number;
    totalIgst?: number;
    receipt?: ExpenseReceiptAttachment;
    notes?: string;
}

export interface PeriodSummarySnapshot {
    revenue: number;
    expenses: number;
    grossProfit: number;
    netProfit: number;
    transactionCount: number;
    cashIn?: number;
    upiIn?: number;
    cardIn?: number;
    cashExpenses?: number;
}

export interface DailyClose {
    id: string;
    date: string;
    firmId?: string;
    expectedCash: number;
    countedCash: number;
    countedUpi?: number;
    countedCard?: number;
    variance: number;
    notes?: string;
    snapshot: PeriodSummarySnapshot;
    closedAt: string;
}

export interface MonthlyClose {
    id: string;
    year: number;
    month: number;
    firmId?: string;
    snapshot: PeriodSummarySnapshot;
    notes?: string;
    closedAt: string;
}

export interface MonthlyBreakdownRow {
    month: number;
    label: string;
    revenue: number;
    expenses: number;
    profit: number;
    transactionCount: number;
}

export interface YearlyClose {
    id: string;
    year: number;
    firmId?: string;
    snapshot: PeriodSummarySnapshot;
    monthlyBreakdown: MonthlyBreakdownRow[];
    notes?: string;
    closedAt: string;
}

export type ReportPeriodPreference =
    | 'today'
    | 'last7'
    | 'last30'
    | 'this_week'
    | 'prev_week'
    | 'month'
    | 'prev_month'
    | 'this_year'
    | 'prev_year';

export interface ShopDetails {
    name: string;
    address: string;
    phone: string;
    email: string;
    gstin: string;
    stateCode?: string;
    invoicePrefix?: string;
    logo?: string;
    invoiceTerms?: string; // New: Custom terms for invoice footer
}

export type InvoiceDocumentType = 'taxInvoice' | 'billOfSupply' | 'creditNote' | 'quotation';

export type FinancialYearFormat = 'YY-YY' | 'YYYY-YY' | 'YY' | 'NONE';

export type InvoiceSeparator = '/' | '-';

export interface InvoiceSeriesRule {
    prefix: string;
    paddingWidth: number;
    startingNumber: number;
}

export interface InvoiceNumberingSettings {
    fyFormat: FinancialYearFormat;
    separator: InvoiceSeparator;
    series: Record<InvoiceDocumentType, InvoiceSeriesRule>;
}

export interface FinancialSettings {
    taxRegime: 'Regular' | 'Composition';
    gstRate: number;
    currencySymbol: string;
    financialYearStart?: string;
    upiId?: string; // New: For QR Code generation
    bankName?: string;
    bankAccountNumber?: string;
    bankIfsc?: string;
    bankBranch?: string;
    invoiceNumbering?: InvoiceNumberingSettings;
}

export type WorkspaceId = 'live' | 'demo';

export interface WorkspaceStatus {
    provisioned: boolean;
    activeMode: WorkspaceId;
    provisionedAt?: string;
    financialYearStart?: string;
    setupChecklistDismissed?: boolean;
    demoSeededAt?: string;
}

export interface WorkspaceProvisionInput {
    legalName: string;
    gstin?: string;
    stateCode: string;
    address?: string;
    phone?: string;
    email?: string;
    taxRegime?: 'Regular' | 'Composition';
    gstRate?: number;
    financialYearStart?: string;
    invoicePrefix?: string;
    invoiceTerms?: string;
    upiId?: string;
    bankName?: string;
    bankAccountNumber?: string;
    bankIfsc?: string;
    bankBranch?: string;
}

export type InvoiceTheme = 'classic-gst' | 'compact-modern' | 'thermal-80mm' | 'thermal-58mm';

export type InvoicePaperSize = 'a4' | 'a5' | 'thermal-80mm' | 'thermal-58mm';

export interface InvoiceBankDetails {
    bankName: string;
    accountHolderName: string;
    accountNumber: string;
    ifscCode: string;
    branchName: string;
}

export interface InvoiceFieldVisibility {
    showLogo: boolean;
    showHsnSac: boolean;
    showItemDiscount: boolean;
    showSerialNumbers: boolean;
    showVehicleDetails: boolean;
    showUpiQr: boolean;
    showBankDetails: boolean;
    showSignature: boolean;
    showAmountInWords: boolean;
    showTerms: boolean;
}

export interface InvoiceTemplateConfig {
    theme: InvoiceTheme;
    paperSize: InvoicePaperSize;
    accentColor: string;
    bankDetails: InvoiceBankDetails;
    signatoryImage?: string;
    signatoryLabel: string;
    fields: InvoiceFieldVisibility;
}

export interface LoyaltySettings {
    enabled: boolean;
    earnRate: number; // Amount spent to earn 1 point
    redemptionValue: number; // Value of 1 point
    tiers: {
        silver: number; // Spend amount for Silver
        gold: number;   // Spend amount for Gold
        platinum: number; // Spend amount for Platinum
    };
    tierDiscounts?: {
        silver: number; // % discount for Silver tier
        gold: number;
        platinum: number;
    };
}

export interface AiSettings {
    enabled: boolean;
    provider: 'gemini' | 'ollama';
    geminiApiKey?: string;
    geminiModel?: string;
    ollamaBaseUrl?: string;
    /** Invoice OCR model. Use "auto" or leave empty to pick from installed models. */
    ollamaVisionModel?: string;
    /** Chat/insights direct Ollama fallback. Use "auto" or leave empty to pick from installed models. */
    ollamaTextModel?: string;
    /** Route text AI (chat, insights) through the local semantic layer middleware. */
    semanticLayerEnabled?: boolean;
    semanticLayerUrl?: string;
    /** Explicit opt-in to fail over from local Ollama to Gemini when a server-side Gemini API key is configured. */
    allowCloudFallback?: boolean;
}

export type AiEffectiveProvider = 'semantic' | 'ollama' | 'gemini' | 'cache';

export interface AiResponseMeta {
    provider: AiEffectiveProvider;
    model?: string;
    fallback: boolean;
    fallbackReason?: string;
    cacheHit?: boolean;
    attemptedProviders?: string[];
}

export interface PurchaseExtractionResult {
    supplierName?: string;
    supplierGstin?: string;
    supplierInvoiceNumber?: string;
    date?: string;
    priceIncludesTax?: boolean;
    items: Array<{
        description: string;
        quantity: number;
        unitPrice: number;
        mrp?: number;
        taxRate?: number;
        /** True when no rate or HSN was printed and `taxRate` came from the matched product or the default. */
        taxRateEstimated?: boolean;
        cgstRate?: number;
        sgstRate?: number;
        igstRate?: number;
        hsnCode?: string;
        batchNumber?: string;
        matchedProductTypeId?: string;
    }>;
    subtotal?: number;
    totalTax?: number;
    totalAmount?: number;
    confidence: 'high' | 'medium' | 'low';
    warnings: string[];
    matchedSupplierId?: string;
    taxNormalized?: boolean;
    passesUsed?: 1 | 2;
    meta?: AiResponseMeta;
}

/**
 * Aggregated, PII-free business context handed to the AI assistant.
 *
 * Conventions (kept explicit so an LLM never has to guess):
 * - All monetary values are integers in INR (`currency`).
 * - P&L figures (`sales.*`) are scoped to [periodStartDate, periodEndDate] and
 *   are tax-EXCLUSIVE unless the field name says otherwise.
 * - Balances and aging (`receivables.*`, `payables.*`) are point-in-time as of
 *   `asOfDate` and are NOT scoped to the reporting period.
 * A human-readable data dictionary for these fields is embedded in the AI system
 * prompts (see SNAPSHOT_GLOSSARY in server/services/ai/prompts.ts).
 */
export interface AiBusinessSnapshot {
    period: string;             // Human label, e.g. "Last 30 Days"
    periodStartDate: string;    // ISO YYYY-MM-DD, inclusive — scope of sales.*
    periodEndDate: string;      // ISO YYYY-MM-DD, inclusive
    asOfDate: string;           // ISO YYYY-MM-DD — as-of date for balances/aging
    currency: 'INR';
    sales: {
        revenueExTax: number;         // ex-tax sales revenue (matches P&L report)
        returnsValue: number;         // value of returns / credit notes in period
        cogs: number;                 // cost of goods sold (net of returned stock)
        grossProfit: number;          // revenueExTax - cogs
        operatingExpenses: number;    // period operating expenses (rent, salaries...)
        netProfit: number;            // grossProfit - operatingExpenses
        grossMarginPct: number | null;// 100 * grossProfit / revenueExTax
        netMarginPct: number | null;  // 100 * netProfit / revenueExTax
        transactionCount: number;     // completed sales (excludes returns & quotations)
    };
    momGrowth: { month: string; growthPercent: number | null } | null; // latest month-over-month %
    salesTrend: { month: string; grossRevenue: number; transactionCount: number }[]; // trailing months, gross incl GST
    topProducts: { name: string; quantitySold: number; lineRevenueExTax: number }[]; // ranking only; not comparable to sales totals
    inventory: {
        lowStockProductCount: number;     // product types at/below their low-stock threshold
        slowMovingProductCount: number;   // products with no sale in >= 90 days
    };
    receivables: {
        overdueInvoiceCount: number;      // customer invoices past due date, as of asOfDate
        upcomingDueInvoiceCount: number;  // customer invoices due within 7 days
        agingAmountInr: { current: number; days31_60: number; days61_90: number; over90: number; total: number };
    };
    payables: {
        overdueBillCount: number;         // supplier bills past due date, as of asOfDate
        upcomingDueBillCount: number;     // supplier bills due within 7 days
        agingAmountInr: { current: number; days31_60: number; days61_90: number; over90: number; total: number };
    };
}

export interface AiResolvedPeriod {
    period: string;
    periodKey?: ReportPeriodPreference;
    periodStartDate: string;
    periodEndDate: string;
}

export interface AiInsightsResult {
    highlights: string[];
    risks: string[];
    suggestedActions: string[];
    meta?: AiResponseMeta;
}

export interface RejectedAiAction {
    type: string;
    reason: string;
}

export interface AiChatMessage {
    role: 'user' | 'assistant';
    content: string;
    actions?: AiChatAction[];
    resolvedPeriod?: AiResolvedPeriod;
    rejectedActions?: RejectedAiAction[];
}

export type ExpenseCategory = Expense['category'];

export type AiChatAction =
    | { type: 'navigate'; page: Page }
    | {
          type: 'add_expense';
          date?: string;
          category: ExpenseCategory;
          description: string;
          amount: number;
          method?: PaymentMethod;
      }
    | {
          type: 'add_payment_voucher';
          voucherType: 'Receipt' | 'Payment';
          partyType: 'Customer' | 'Supplier';
          partyName: string;
          partyId?: string;
          amount: number;
          method?: PaymentVoucher['method'];
          date?: string;
          referenceNumber?: string;
          notes?: string;
      }
    | {
          type: 'open_expense_form';
          date?: string;
          category?: ExpenseCategory;
          description?: string;
          amount?: number;
          method?: PaymentMethod;
      }
    | {
          type: 'open_voucher_form';
          voucherType: 'Receipt' | 'Payment';
          partyType?: 'Customer' | 'Supplier';
          partyName?: string;
          partyId?: string;
          amount?: number;
          method?: PaymentVoucher['method'];
          date?: string;
          referenceNumber?: string;
          notes?: string;
      }
    | {
          type: 'open_sale';
          customerName?: string;
          customerPhone?: string;
          vehicleNumber?: string;
          vehicleModel?: string;
          saleCategory?: string;
      }
    | { type: 'open_service_job' }
    | { type: 'inventory_search'; query?: string; lowStockOnly?: boolean }
    | { type: 'warranty_search'; query: string }
    | { type: 'reports_filter'; period?: ReportPeriodPreference; firmId?: string }
    | { type: 'view_receipt'; transactionId: string };

export interface AiActionContext {
    allowedPages: Page[];
    expenseCategories: ExpenseCategory[];
    paymentMethods: PaymentMethod[];
    voucherMethods: PaymentVoucher['method'][];
    parties: Array<{ type: 'Customer' | 'Supplier'; id: string; name: string }>;
    cashBalance: number;
    bankBalance: number;
    defaultFirmId: string;
    exampleUtterances: string[];
}

export interface AiChatResult {
    reply: string;
    actions?: AiChatAction[];
    period?: string;
    periodKey?: ReportPeriodPreference;
    periodStartDate?: string;
    periodEndDate?: string;
    rejectedActions?: RejectedAiAction[];
    meta?: AiResponseMeta;
}

export type WhatsAppTemplatePreset = 'english' | 'hinglish';

export type WhatsAppTemplateKey =
    | 'invoice'
    | 'quotation'
    | 'paymentReminder'
    | 'ledgerStatement'
    | 'serviceReceipt';

export interface WhatsAppTemplatesConfig {
    preset: WhatsAppTemplatePreset;
    invoice: string;
    quotation: string;
    paymentReminder: string;
    ledgerStatement: string;
    serviceReceipt: string;
}

export interface ReminderLog {
    id: string;
    customerId: string;
    transactionId?: string;
    sentAt: string; // ISO string
    amountDue: number;
    channel: 'whatsapp' | 'web_share';
    sentByRole: UserRole;
}

export type GspProviderId = 'generic' | 'nic-direct' | 'cleartax';

export interface EInvoiceErrorDetail {
    code: string;
    message: string;
    httpStatus?: number;
    provider?: string;
    operation?: string;
    details?: Array<{ code: string; message: string }>;
    timestamp: string;
}

export interface EInvoiceComplianceRecord {
    transactionId: string;
    irn: string | null;
    ackNo: string | null;
    ackDate: string | null;
    eInvoiceStatus: 'Not Generated' | 'Pending' | 'Generated' | 'MockGenerated' | 'Cancelled' | 'Failed';
    eWayBillNo: string | null;
    eWayBillDate: string | null;
    eWayBillStatus: 'Not Generated' | 'Pending' | 'Generated' | 'MockGenerated' | 'Cancelled' | 'Failed';
    cancelReasonCode: string | null;
    cancelRemarks: string | null;
    cancelledAt: string | null;
    eWayCancelReasonCode: string | null;
    eWayCancelRemarks: string | null;
    eWayCancelledAt: string | null;
    gspProvider: string | null;
    lastError: EInvoiceErrorDetail | null;
    errorHistory: EInvoiceErrorDetail[];
    createdAt: string;
    updatedAt: string;
}

export interface AppPreferences {
    defaultDashboardView: ReportPeriodPreference;
    defaultLowStockAlert: number;
    defaultFirmId: string;
    loyaltyProgram: LoyaltySettings;
    saleCategories?: string[];
    browserNotificationsEnabled?: boolean;
    /**
     * E-invoice GSP credentials are stored SERVER-SIDE via /api/secrets
     * (never in the shared config blob readable by every staff account).
     */
    eInvoiceMode?: 'mock' | 'live';
    /** Selected GSP provider adapter profile for live filing. */
    eInvoiceGspProvider?: GspProviderId;
    /** True when the firm's aggregate turnover crosses the e-invoicing mandate threshold. */
    eInvoiceMandateApplied?: boolean;
    aiSettings?: AiSettings;
    whatsappTemplates?: WhatsAppTemplatesConfig;
}

export interface Firm {
    id: string;
    shopDetails: ShopDetails;
    financials: FinancialSettings;
    invoiceTemplate?: InvoiceTemplateConfig;
}

export interface AppConfig {
    firms: Firm[];
    preferences: AppPreferences;
}

export interface InventoryLog {
    id: string;
    date: string; // ISO string
    inventoryItemId: string;
    productName: string;
    change: number; // e.g., -1 for a sale, +10 for new stock
    newQuantity: number;
    reason: string; // e.g., "Sale", "Stock Adjustment", "Initial Stock"
    referenceId?: string; // e.g., transactionId
}

/** An audit row as the API returns it; older rows can miss fields. */
export interface AuditLogEntry {
    id: string;
    seq?: number;
    date: string;
    action: string;
    source?: 'server' | 'client';
    entityType?: string;
    entityId?: string;
    userRole: string;
    username?: string;
    details?: string;
    snapshot?: string | null;
    hasSnapshot?: boolean;
    prevHash?: string | null;
    entryHash?: string | null;
}

export interface AuditLog {
    id: string;
    date: string;
    action: string;
    source?: 'server' | 'client';
    entityType: string;
    entityId: string;
    userRole: UserRole | string;
    username?: string;
    details: string;
    snapshot?: string; // JSON snapshot of deleted entity
    hasSnapshot?: boolean;
    prevHash?: string | null;
    entryHash?: string | null;
}

export interface AppNotification {
    id: string;
    date: string;
    type: 'due_reminder' | 'overdue' | 'low_stock' | 'system';
    title: string;
    message: string;
    read: boolean;
    linkPage?: Page;
    referenceId?: string;
}

export type Page = 'Dashboard' | 'Sales' | 'Purchases' | 'Banking' | 'Customers' | 'Products' | 'Expenses' | 'Charging Services' | 'Warranty' | 'Reports' | 'Settings' | 'Mobile' | 'Support';

export type UserRole = 'admin' | 'staff';
