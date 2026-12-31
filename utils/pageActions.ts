import type { Expense, PaymentMethod, PaymentVoucher, ReportPeriodPreference } from '../types.ts';
import type { ReportPeriod } from './reportPeriods.ts';

const OPEN_SERVICE_JOB_KEY = 'bsms_open_service_job';
const WARRANTY_SEARCH_KEY = 'bsms_warranty_search';
const SALE_CUSTOMER_PREFILL_KEY = 'bsms_sale_customer_prefill';
const INVENTORY_SEARCH_KEY = 'bsms_inventory_search';
const VIEW_RECEIPT_KEY = 'bsms_view_receipt';
const OPEN_EXPENSE_FORM_KEY = 'bsms_open_expense_form';
const OPEN_VOUCHER_FORM_KEY = 'bsms_open_voucher_form';
const REPORTS_FILTER_KEY = 'bsms_reports_filter';
const PRO_RATA_SALE_PREFILL_KEY = 'bsms_pro_rata_sale_prefill';
const OPEN_WARRANTY_CLAIM_KEY = 'bsms_open_warranty_claim';
const OPEN_MIGRATION_WIZARD_KEY = 'bsms_open_migration_wizard';

export const PAGE_INTENT_EVENT = 'bsms-page-intent';

let intentSequence = 0;

function nextIntentId(): number {
    intentSequence += 1;
    return intentSequence;
}

function notifyPageIntent(intentId: number) {
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(PAGE_INTENT_EVENT, { detail: { intentId } }));
    }
}

export function subscribePageIntents(listener: () => void): () => void {
    window.addEventListener(PAGE_INTENT_EVENT, listener);
    return () => window.removeEventListener(PAGE_INTENT_EVENT, listener);
}

export interface SaleCustomerPrefill {
    intentId?: number;
    customerId?: string;
    customerName: string;
    customerPhone: string;
    customerGst?: string;
    billingAddress?: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    saleCategory?: string;
}

export interface InventorySearchPrefill {
    intentId?: number;
    query?: string;
    lowStockOnly?: boolean;
}

export interface ExpenseFormPrefill {
    intentId?: number;
    date?: string;
    category?: Expense['category'];
    description?: string;
    amount?: number;
    method?: PaymentMethod;
}

export interface VoucherFormPrefill {
    intentId?: number;
    voucherType?: 'Receipt' | 'Payment';
    partyType?: 'Customer' | 'Supplier';
    partyId?: string;
    partyName?: string;
    amount?: number;
    method?: PaymentVoucher['method'];
    date?: string;
    referenceNumber?: string;
    notes?: string;
}

export interface ReportsFilterPrefill {
    intentId?: number;
    period?: ReportPeriod | ReportPeriodPreference;
    firmId?: string;
}

export interface ProRataSalePrefill {
    claimId: string;
    customerName: string;
    customerPhone: string;
    vehicleNumber?: string;
    vehicleModel?: string;
    saleCategory?: string;
    replacementInventoryId?: string;
    replacementSerialNumber?: string;
    proRataPayable: number;
    basisPrice: number;
    discountPercent: number;
    notes?: string;
}

export interface OpenWarrantyClaimIntent {
    warrantyLogId?: string;
    claimId?: string;
    serialNumber?: string;
}

export interface OpenServiceJobIntent {
    intentId: number;
}

export interface WarrantySearchIntent {
    intentId: number;
    query: string;
}

export interface ViewReceiptIntent {
    intentId: number;
    transactionId: string;
}

export function requestOpenServiceJob(): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(OPEN_SERVICE_JOB_KEY, JSON.stringify({ intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeOpenServiceJobRequest(): OpenServiceJobIntent | null {
    const raw = sessionStorage.getItem(OPEN_SERVICE_JOB_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(OPEN_SERVICE_JOB_KEY);
    try {
        const parsed = JSON.parse(raw) as Partial<OpenServiceJobIntent>;
        if (parsed && typeof parsed === 'object' && typeof parsed.intentId === 'number') {
            return { intentId: parsed.intentId };
        }
    } catch {
        // Legacy '1' marker fallback
    }
    return { intentId: nextIntentId() };
}

export function requestWarrantySearch(query: string): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(WARRANTY_SEARCH_KEY, JSON.stringify({ intentId, query }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeWarrantySearchRequest(): WarrantySearchIntent | null {
    const raw = sessionStorage.getItem(WARRANTY_SEARCH_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(WARRANTY_SEARCH_KEY);
    try {
        const parsed = JSON.parse(raw) as Partial<WarrantySearchIntent>;
        if (parsed && typeof parsed === 'object' && typeof parsed.query === 'string') {
            return { intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId(), query: parsed.query };
        }
    } catch {
        // Legacy raw string fallback
    }
    return { intentId: nextIntentId(), query: raw };
}

export function requestSaleCustomerPrefill(prefill: SaleCustomerPrefill): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(SALE_CUSTOMER_PREFILL_KEY, JSON.stringify({ ...prefill, intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeSaleCustomerPrefill(): (SaleCustomerPrefill & { intentId: number }) | null {
    try {
        const raw = sessionStorage.getItem(SALE_CUSTOMER_PREFILL_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(SALE_CUSTOMER_PREFILL_KEY);
        const parsed = JSON.parse(raw) as SaleCustomerPrefill;
        return { ...parsed, intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId() };
    } catch {
        return null;
    }
}

export function requestInventorySearch(prefill: InventorySearchPrefill): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(INVENTORY_SEARCH_KEY, JSON.stringify({ ...prefill, intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeInventorySearchRequest(): (InventorySearchPrefill & { intentId: number }) | null {
    try {
        const raw = sessionStorage.getItem(INVENTORY_SEARCH_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(INVENTORY_SEARCH_KEY);
        const parsed = JSON.parse(raw) as InventorySearchPrefill;
        return { ...parsed, intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId() };
    } catch {
        return null;
    }
}

export function requestViewReceipt(transactionId: string): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(VIEW_RECEIPT_KEY, JSON.stringify({ intentId, transactionId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeViewReceiptRequest(): ViewReceiptIntent | null {
    try {
        const raw = sessionStorage.getItem(VIEW_RECEIPT_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(VIEW_RECEIPT_KEY);
        try {
            const parsed = JSON.parse(raw) as Partial<ViewReceiptIntent>;
            if (parsed && typeof parsed === 'object' && typeof parsed.transactionId === 'string') {
                return {
                    intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId(),
                    transactionId: parsed.transactionId,
                };
            }
        } catch {
            // Legacy raw string fallback
        }
        return { intentId: nextIntentId(), transactionId: raw };
    } catch {
        return null;
    }
}

export function requestOpenExpenseForm(prefill?: ExpenseFormPrefill): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(OPEN_EXPENSE_FORM_KEY, JSON.stringify({ ...(prefill ?? {}), intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeOpenExpenseFormRequest(): (ExpenseFormPrefill & { intentId: number }) | null {
    try {
        const raw = sessionStorage.getItem(OPEN_EXPENSE_FORM_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(OPEN_EXPENSE_FORM_KEY);
        const parsed = JSON.parse(raw) as ExpenseFormPrefill;
        return { ...parsed, intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId() };
    } catch {
        return null;
    }
}

export function requestOpenVoucherForm(voucherType: 'Receipt' | 'Payment', prefill?: VoucherFormPrefill): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(OPEN_VOUCHER_FORM_KEY, JSON.stringify({ voucherType, ...prefill, intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeOpenVoucherFormRequest(): (VoucherFormPrefill & { voucherType: 'Receipt' | 'Payment'; intentId: number }) | null {
    try {
        const raw = sessionStorage.getItem(OPEN_VOUCHER_FORM_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(OPEN_VOUCHER_FORM_KEY);
        const parsed = JSON.parse(raw) as VoucherFormPrefill & { voucherType: 'Receipt' | 'Payment' };
        return { ...parsed, intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId() };
    } catch {
        return null;
    }
}

export function requestReportsFilter(prefill: ReportsFilterPrefill): number {
    const intentId = nextIntentId();
    sessionStorage.setItem(REPORTS_FILTER_KEY, JSON.stringify({ ...prefill, intentId }));
    notifyPageIntent(intentId);
    return intentId;
}

export function consumeReportsFilterRequest(): (ReportsFilterPrefill & { intentId: number }) | null {
    try {
        const raw = sessionStorage.getItem(REPORTS_FILTER_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(REPORTS_FILTER_KEY);
        const parsed = JSON.parse(raw) as ReportsFilterPrefill;
        return { ...parsed, intentId: typeof parsed.intentId === 'number' ? parsed.intentId : nextIntentId() };
    } catch {
        return null;
    }
}

export function requestProRataSalePrefill(prefill: ProRataSalePrefill) {
    sessionStorage.setItem(PRO_RATA_SALE_PREFILL_KEY, JSON.stringify(prefill));
    notifyPageIntent(nextIntentId());
}

export function consumeProRataSalePrefill(): ProRataSalePrefill | null {
    try {
        const raw = sessionStorage.getItem(PRO_RATA_SALE_PREFILL_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(PRO_RATA_SALE_PREFILL_KEY);
        return JSON.parse(raw) as ProRataSalePrefill;
    } catch {
        return null;
    }
}

export function requestOpenWarrantyClaim(intent: OpenWarrantyClaimIntent) {
    sessionStorage.setItem(OPEN_WARRANTY_CLAIM_KEY, JSON.stringify(intent));
    notifyPageIntent(nextIntentId());
}

export function consumeOpenWarrantyClaimRequest(): OpenWarrantyClaimIntent | null {
    try {
        const raw = sessionStorage.getItem(OPEN_WARRANTY_CLAIM_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(OPEN_WARRANTY_CLAIM_KEY);
        return JSON.parse(raw) as OpenWarrantyClaimIntent;
    } catch {
        return null;
    }
}

export function requestOpenMigrationWizard() {
    sessionStorage.setItem(OPEN_MIGRATION_WIZARD_KEY, '1');
    notifyPageIntent(nextIntentId());
}

export function consumeOpenMigrationWizardRequest(): boolean {
    const v = sessionStorage.getItem(OPEN_MIGRATION_WIZARD_KEY);
    if (v) {
        sessionStorage.removeItem(OPEN_MIGRATION_WIZARD_KEY);
        return true;
    }
    return false;
}
