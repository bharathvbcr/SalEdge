export type TerminologyMode = 'simple' | 'accounting';

export const DEFAULT_TERMINOLOGY_MODE: TerminologyMode = 'simple';

export interface TerminologyEntry {
    simple: string;
    accounting: string;
    subtitle?: string;
}

export const TERMINOLOGY_DICTIONARY = {
    // --- App Header & Settings Mode Switcher ---
    terminologyModeLabel: {
        simple: 'Terminology Mode',
        accounting: 'Terminology Mode',
        subtitle: 'Simple uses everyday shop words; Accounting uses standard Indian GST and Tally terms.',
    },
    terminologySimple: {
        simple: 'Simple',
        accounting: 'Simple',
        subtitle: 'Everyday shop language for counter staff.',
    },
    terminologyAccounting: {
        simple: 'Accounting',
        accounting: 'Accounting',
        subtitle: 'Standard GST, Tally, and technical terms for owners and accountants.',
    },

    // --- SettingsPage: Firm & Tax ---
    upiIdLabel: {
        simple: 'UPI ID for QR Code',
        accounting: 'UPI ID (VPA) for QR Code',
        subtitle: 'Payment address customers scan on the bill to pay directly to your bank.',
    },
    taxRegimeComposition: {
        simple: 'Flat-Rate Scheme (No GST Split)',
        accounting: 'Composition',
        subtitle: 'Small-shop tax scheme with no GST breakup shown on customer bills.',
    },
    taxCompositionLine: {
        simple: 'Tax (Flat-Rate Scheme):',
        accounting: 'Tax (Composition):',
        subtitle: 'Composition scheme bills do not charge separate GST to customers.',
    },

    // --- SettingsPage: AI Assistant ---
    aiSectionDesc: {
        simple: 'Use AI to read supplier bills, summarize shop trends, and answer business questions (admin-only).',
        accounting: 'Configure Gemini or local Ollama for invoice OCR, dashboard insights, and business Q&A (admin-only).',
    },
    aiProviderOllamaOption: {
        simple: 'Local AI (this computer)',
        accounting: 'Ollama (local)',
    },
    geminiApiKeyLabel: {
        simple: 'AI Access Key',
        accounting: 'Gemini API Key',
        subtitle: 'Secret key used to connect to Google Gemini AI.',
    },
    geminiApiKeyPlaceholder: {
        simple: 'Or ask your administrator to configure the server key',
        accounting: 'Or set GEMINI_API_KEY on server',
    },
    ollamaBaseUrlLabel: {
        simple: 'Local AI Server Address',
        accounting: 'Ollama Base URL',
        subtitle: 'Web address where the local AI service is running on this computer or network.',
    },
    semanticLayerLabel: {
        simple: 'Smart Answer Cache',
        accounting: 'Semantic Layer',
        subtitle: 'Speeds up AI answers by reusing recent shop summaries and lookups.',
    },
    smartCacheRagLabel: {
        simple: 'Enable smart answer caching',
        accounting: 'Enable smart cache / RAG',
        subtitle: 'Reuses relevant shop context so AI replies are faster and more accurate.',
    },

    // --- SettingsPage: E-Invoice / GSP ---
    eInvoiceSectionTitle: {
        simple: 'Government E-Invoice Setup',
        accounting: 'E-Invoice / GSP Integration',
        subtitle: 'Connect to an approved e-invoicing provider to register business-to-business bills.',
    },
    eInvoiceSectionDesc: {
        simple: 'Test mode creates clearly-marked sample invoices. Live mode registers official e-invoices — login details are stored safely on the server.',
        accounting: 'Sandbox mode produces clearly-marked MOCK documents. Live mode files real IRNs through your GSP — credentials are stored server-side only.',
    },
    eInvoiceLiveOption: {
        simple: 'Live Government Portal',
        accounting: 'Live GSP (files with IRP)',
    },
    eInvoiceMandateText: {
        simple: 'Annual turnover crosses ₹5 Cr — business-to-business bills require an official e-invoice number',
        accounting: 'Aggregate turnover crosses ₹5 Cr — B2B invoices require an IRN',
    },
    gspEndpointUrlLabel: {
        simple: 'E-Invoice Provider URL',
        accounting: 'GSP Endpoint URL',
        subtitle: 'Server address provided by your approved e-invoicing partner.',
    },
    gspApiKeyLabel: {
        simple: 'E-Invoice Provider Key',
        accounting: 'GSP API Key',
        subtitle: 'Secret key provided by your e-invoicing partner for live filing.',
    },

    // --- SettingsPage: Backups & Data Management ---
    backupSectionDesc: {
        simple: 'Verified automatic and manual backups of your shop data with optional off-host copy and safe restore. API keys and e-invoicing credentials are intentionally excluded from backups and must be re-entered when restoring on a new machine.',
        accounting: 'Integrity-verified SQLite backups with separate retention tiers (manual, scheduled, shutdown), optional off-host export, staged cold restore, and in-place pre-reset snapshots. API keys and GSP credentials are intentionally excluded from backups and must be re-entered when restoring on a new machine.',
    },
    backupTechnicalDetails: {
        simple: 'Server database backups are verified automatically and saved on schedule, before imports or resets, and on shutdown.',
        accounting: 'Integrity-verified SQLite backups are stored in data/backups with per-tier retention caps, optional off-host export, and pre-reset snapshots.',
    },
    legacyBrowserStorageName: {
        simple: 'older browser data',
        accounting: "this browser's old localStorage",
        subtitle: 'Data saved in an earlier browser-only version of the app before server sync.',
    },

    // --- ReportsPage ---
    gstr1Button: {
        simple: 'Sales Tax Report',
        accounting: 'GSTR-1',
        subtitle: 'Outward sales summary for GST return filing.',
    },
    gstr3bButton: {
        simple: 'Monthly Tax Summary',
        accounting: 'GSTR-3B',
        subtitle: 'Summary of tax collected on sales minus tax paid on purchases.',
    },
    cogs: {
        simple: 'Purchase Cost',
        accounting: 'COGS',
        subtitle: 'Total amount paid to suppliers for the items sold.',
    },
    grossProfitSubvalue: {
        simple: '(Net Sales - Purchase Cost)',
        accounting: '(Net Revenue - COGS)',
    },
    costOfGoodsSold: {
        simple: 'Purchase Cost of Items Sold',
        accounting: 'Cost of Goods Sold',
        subtitle: 'Total supplier cost for the goods sold in this period.',
    },
    gstr3bHeading: {
        simple: 'Monthly Tax Summary',
        accounting: 'GSTR-3B Summary',
        subtitle: 'GST collected on sales compared against GST credit from supplier purchases.',
    },
    inputTaxCredit: {
        simple: 'Purchase Tax Credit',
        accounting: 'Input Tax Credit',
        subtitle: 'GST already paid on supplier bills that reduces your tax payable.',
    },
    gstr1HsnHeading: {
        simple: 'Sales by Product Tax Code',
        accounting: 'GSTR-1 HSN-wise Summary',
        subtitle: 'Taxable sales grouped by government product tax category.',
    },
    hsnColumn: {
        simple: 'Tax Code',
        accounting: 'HSN',
        subtitle: 'Government product tax classification code.',
    },
    momTrendAvailable: {
        simple: 'Month-by-month trend available',
        accounting: 'MoM trend available',
    },
    monthlyRevenueMom: {
        simple: 'Monthly Sales (Month-by-Month)',
        accounting: 'Monthly Revenue (MoM)',
        subtitle: 'Compares each month against the previous month.',
    },
    momSuffix: {
        simple: 'vs last month',
        accounting: 'MoM',
    },
    seasonalYoY: {
        simple: 'This Year vs Last Year',
        accounting: 'Seasonal YoY Comparison',
        subtitle: 'Compares each month this year against the same month last year.',
    },

    // --- BankingPage ---
    voucherRegister: {
        simple: 'Cash & Bank Entries',
        accounting: 'Voucher Register (Ledger)',
        subtitle: 'All money received from customers and paid to suppliers or banks.',
    },

    // --- DailyCloseSection ---
    contra: {
        simple: 'Bank Transfer',
        accounting: 'Contra',
        subtitle: 'Moving money between the shop cash drawer and your bank account.',
    },
    dailyCloseFormula: {
        simple: 'Expected cash = cash received (sales, udhaar receipts) minus cash expenses and cash supplier purchases, adjusted for cash deposited to or withdrawn from the bank (Bank Transfer).',
        accounting: 'Expected cash = cash received (sales, udhaar receipts) minus cash expenses and cash supplier purchases, adjusted for bank deposits/withdrawals (Contra).',
    },

    // --- SalesFormPaymentSection ---
    clubBuybackDiscount: {
        simple: 'Combine old battery trade-in & discount on bill',
        accounting: 'Club buyback & discount',
        subtitle: 'Shows trade-in credit and overall discount as one combined line on the bill.',
    },

    // --- CartItemCards & InventoryPage ---
    hsnCodeLabel: {
        simple: 'Product Tax Code',
        accounting: 'HSN Code',
        subtitle: '4-to-8 digit government code that sets the GST rate on invoices (e.g. 8507 for batteries).',
    },
    smf: {
        simple: 'Sealed Maintenance-Free',
        accounting: 'SMF',
        subtitle: 'Sealed battery that does not require distilled water top-ups.',
    },
    cRatingSolarLabel: {
        simple: 'Discharge Speed (Solar)',
        accounting: 'C-Rating (Solar)',
        subtitle: 'How fast a battery safely discharges (C10 for solar, C20 for home inverter).',
    },
    proRataWarrantyMonths: {
        simple: 'Partial-Discount Warranty (Months)',
        accounting: 'Pro-rata Warranty (Months)',
        subtitle: 'Months after free replacement when the customer gets a partial discount on a new battery.',
    },

    // --- AddServiceJobModal ---
    proRataWarrantyStatus: {
        simple: 'Partial-Discount Warranty',
        accounting: 'Pro-rata Warranty',
        subtitle: 'Customer gets a partial discount on replacement based on remaining warranty months.',
    },
    companyWarrantyClaimRma: {
        simple: 'Is this a Company Warranty Claim?',
        accounting: 'Is this a Company Warranty Claim (RMA)?',
        subtitle: 'Send the faulty battery back to the manufacturer for warranty inspection or replacement.',
    },

    // --- PurchasePage ---
    advancedBackup: {
        simple: 'Advanced Backup',
        accounting: 'Advanced Backup',
        subtitle: 'Technical backup files for moving or restoring full purchase records.',
    },
    exportJson: {
        simple: 'Export Backup File (JSON)',
        accounting: 'Export JSON',
        subtitle: 'Download complete purchase data in a technical backup format.',
    },
    importJson: {
        simple: 'Import Backup File (JSON)',
        accounting: 'Import JSON',
        subtitle: 'Restore purchases from a previously exported JSON backup file.',
    },

    // --- MobileCompanionPage ---
    vendorBillTab: {
        simple: 'Vendor Bill',
        accounting: 'Vendor Bill',
        subtitle: 'Photograph supplier purchase bills and scan incoming battery serials.',
    },
} as const satisfies Record<string, TerminologyEntry>;

export type TerminologyKey = keyof typeof TERMINOLOGY_DICTIONARY;

export function getTermLabel(key: TerminologyKey, mode: TerminologyMode): string {
    return TERMINOLOGY_DICTIONARY[key][mode];
}

export function getTermSubtitle(key: TerminologyKey): string | undefined {
    const entry: TerminologyEntry = TERMINOLOGY_DICTIONARY[key];
    return entry.subtitle;
}

/**
 * Formats battery technology for display while preserving exact underlying values
 * (such as 'SMF') in state, database records, and statutory exports.
 */
export function formatBatteryTechnology(technology: string, mode: TerminologyMode): string {
    if (technology === 'SMF') {
        return getTermLabel('smf', mode);
    }
    return technology;
}

const STORAGE_KEY_PREFIX = 'saledge_terminology_mode';

export function getTerminologyStorageKey(userId?: number | string | null): string {
    if (userId !== undefined && userId !== null && String(userId).trim() !== '') {
        return `${STORAGE_KEY_PREFIX}_${String(userId)}`;
    }
    return `${STORAGE_KEY_PREFIX}_guest`;
}

export function isValidTerminologyMode(value: unknown): value is TerminologyMode {
    return value === 'simple' || value === 'accounting';
}

export function readTerminologyMode(
    storage: Pick<Storage, 'getItem'> | null | undefined,
    userId?: number | string | null,
): TerminologyMode {
    if (!storage) return DEFAULT_TERMINOLOGY_MODE;
    try {
        const raw = storage.getItem(getTerminologyStorageKey(userId));
        if (isValidTerminologyMode(raw)) return raw;
        if (raw) {
            const parsed = JSON.parse(raw);
            if (isValidTerminologyMode(parsed)) return parsed;
        }
    } catch {
        // Ignore storage read/parse errors and fall back to default.
    }
    return DEFAULT_TERMINOLOGY_MODE;
}

export function writeTerminologyMode(
    storage: Pick<Storage, 'setItem'> | null | undefined,
    userId: number | string | null | undefined,
    mode: TerminologyMode,
): void {
    if (!storage) return;
    try {
        storage.setItem(getTerminologyStorageKey(userId), mode);
    } catch {
        // Ignore storage write errors (e.g. private browsing quota).
    }
}
