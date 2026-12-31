import type {
    AiChatAction,
    Expense,
    Page,
    PaymentVoucher,
    Supplier,
    Transaction,
} from '../types.ts';
import {
    requestInventorySearch,
    requestOpenExpenseForm,
    requestOpenServiceJob,
    requestOpenVoucherForm,
    requestReportsFilter,
    requestSaleCustomerPrefill,
    requestViewReceipt,
    requestWarrantySearch,
    type ExpenseFormPrefill,
    type ReportsFilterPrefill,
    type VoucherFormPrefill,
} from './pageActions.ts';
import { requestOpenSale } from './mobileSaleQueue.ts';
import { REPORT_PERIOD_LABELS, type ReportPeriod } from './reportPeriods.ts';

export interface ResolvedParty {
    partyId: string;
    partyName: string;
    phone?: string;
}

export type PartyResolutionResult =
    | { status: 'matched'; party: ResolvedParty }
    | { status: 'ambiguous'; candidates: ResolvedParty[] }
    | { status: 'none'; candidates: [] };

export interface AiActionDeps {
    onNavigate: (page: Page) => void;
    defaultFirmId: string;
    suppliers: Supplier[];
    transactions: Transaction[];
    addExpense: (expense: Omit<Expense, 'id'>) => void;
    addPaymentVoucher: (voucher: Omit<PaymentVoucher, 'id'>) => void;
}

function normalizeName(name: string): string {
    return name.trim().toLowerCase();
}

function collectLocalParties(
    partyType: 'Customer' | 'Supplier',
    suppliers: Supplier[],
    transactions: Transaction[],
): ResolvedParty[] {
    if (partyType === 'Supplier') {
        return suppliers.map(s => ({
            partyId: s.id,
            partyName: s.name,
            phone: s.phone || undefined,
        }));
    }

    const customers = new Map<string, ResolvedParty>();
    transactions.forEach(t => {
        if (t.customerName && t.customerName !== 'Walk-in') {
            const id = `${t.customerName}|${t.customerPhone || ''}`;
            if (!customers.has(id)) {
                customers.set(id, {
                    partyId: id,
                    partyName: t.customerName,
                    phone: t.customerPhone || undefined,
                });
            }
        }
    });
    return Array.from(customers.values());
}

export function resolveParty(
    partyType: 'Customer' | 'Supplier',
    partyName: string,
    suppliers: Supplier[],
    transactions: Transaction[],
    partyId?: string,
): PartyResolutionResult {
    const pool = collectLocalParties(partyType, suppliers, transactions);

    // 1. Exact partyId match first (ignore scrubbed cloud IDs ending in '|')
    const trimmedId = partyId?.trim();
    if (trimmedId && !trimmedId.endsWith('|')) {
        const byId = pool.find(p => p.partyId === trimmedId);
        if (byId) return { status: 'matched', party: byId };
    }

    const fallbackName = !partyName.trim() && trimmedId?.endsWith('|')
        ? trimmedId.slice(0, -1)
        : partyName;
    const query = normalizeName(fallbackName);
    if (!query) return { status: 'none', candidates: [] };

    // 2. Exact name matches (case-insensitive)
    const exactMatches = pool.filter(p => normalizeName(p.partyName) === query);
    if (exactMatches.length === 1) {
        return { status: 'matched', party: exactMatches[0] };
    }
    if (exactMatches.length > 1) {
        return { status: 'ambiguous', candidates: exactMatches };
    }

    // 3. Partial matches — return all candidates when ambiguous
    const partialMatches = pool.filter(p => {
        const name = normalizeName(p.partyName);
        return name !== '' && (name.includes(query) || query.includes(name));
    });
    if (partialMatches.length === 1) {
        return { status: 'matched', party: partialMatches[0] };
    }
    if (partialMatches.length > 1) {
        return { status: 'ambiguous', candidates: partialMatches };
    }

    return { status: 'none', candidates: [] };
}

function toIsoDate(date?: string): string {
    if (date) {
        const parsed = new Date(date);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
    return new Date().toISOString();
}

function expensePrefillFromAction(action: Extract<AiChatAction, { type: 'add_expense' | 'open_expense_form' }>): ExpenseFormPrefill {
    return {
        date: action.date,
        category: action.category,
        description: action.description,
        amount: action.amount,
        method: action.method,
    };
}

function voucherPrefillFromAction(
    action: Extract<AiChatAction, { type: 'add_payment_voucher' | 'open_voucher_form' }>,
): VoucherFormPrefill & { voucherType: 'Receipt' | 'Payment' } {
    return {
        voucherType: action.voucherType,
        partyType: action.partyType,
        partyId: action.partyId,
        partyName: action.partyName,
        amount: action.amount,
        method: action.method,
        date: action.date,
        referenceNumber: action.referenceNumber,
        notes: action.notes,
    };
}

export function isWriteAction(action: AiChatAction): boolean {
    return action.type === 'add_expense' || action.type === 'add_payment_voucher';
}

export function isNavigationAction(action: AiChatAction): boolean {
    return !isWriteAction(action);
}

export function formatActionSummary(action: AiChatAction, currencySymbol = '₹'): string {
    switch (action.type) {
        case 'navigate':
            return `Go to ${action.page}`;
        case 'add_expense':
            return `Log expense: ${action.category} — ${action.description} (${currencySymbol}${action.amount.toLocaleString('en-IN')})`;
        case 'add_payment_voucher':
            return `${action.voucherType === 'Payment' ? 'Pay' : 'Receive from'} ${action.partyName} (${currencySymbol}${action.amount.toLocaleString('en-IN')})`;
        case 'open_expense_form':
            return action.description
                ? `Open expense form: ${action.description}`
                : 'Open expense form';
        case 'open_voucher_form':
            return `Open ${action.voucherType === 'Payment' ? 'payment' : 'receipt'} form${action.partyName ? `: ${action.partyName}` : ''}`;
        case 'open_sale':
            return action.customerName ? `New sale for ${action.customerName}` : 'Open new sale';
        case 'open_service_job':
            return 'Open new service job';
        case 'inventory_search':
            return action.lowStockOnly ? 'Show low stock items' : `Search inventory${action.query ? `: ${action.query}` : ''}`;
        case 'warranty_search':
            return `Search warranty: ${action.query}`;
        case 'reports_filter':
            return action.period
                ? `Open reports: ${REPORT_PERIOD_LABELS[action.period as ReportPeriod] ?? action.period}`
                : 'Open reports';
        case 'view_receipt':
            return `View receipt ${action.transactionId}`;
        default:
            return 'Run action';
    }
}

export interface ExecuteAiActionResult {
    ok: boolean;
    message?: string;
    needsPartyResolution?: boolean;
    ambiguousParties?: ResolvedParty[];
    navigated?: boolean;
}

export function executeAiAction(action: AiChatAction, deps: AiActionDeps): ExecuteAiActionResult {
    const { onNavigate, defaultFirmId, suppliers, transactions, addExpense, addPaymentVoucher } = deps;

    switch (action.type) {
        case 'navigate':
            onNavigate(action.page);
            return { ok: true, navigated: true };

        case 'add_expense':
            addExpense({
                date: toIsoDate(action.date),
                category: action.category,
                description: action.description,
                amount: action.amount,
                method: action.method || 'Cash',
            });
            return { ok: true, navigated: false };

        case 'add_payment_voucher': {
            const resolution = resolveParty(action.partyType, action.partyName, suppliers, transactions, action.partyId);
            if (resolution.status === 'ambiguous') {
                return {
                    ok: false,
                    needsPartyResolution: true,
                    ambiguousParties: resolution.candidates,
                    message: `Multiple ${action.partyType.toLowerCase()}s match "${action.partyName}". Select the exact party before confirming.`,
                };
            }
            if (resolution.status === 'none') {
                return {
                    ok: false,
                    needsPartyResolution: true,
                    message: `Could not find ${action.partyType.toLowerCase()} "${action.partyName}".`,
                };
            }
            addPaymentVoucher({
                date: toIsoDate(action.date),
                type: action.voucherType,
                firmId: defaultFirmId,
                partyType: action.partyType,
                partyId: resolution.party.partyId,
                partyName: resolution.party.partyName,
                amount: action.amount,
                method: action.method || 'Cash',
                referenceNumber: action.referenceNumber,
                notes: action.notes,
            });
            return { ok: true, navigated: false };
        }

        case 'open_expense_form':
            requestOpenExpenseForm(expensePrefillFromAction(action));
            onNavigate('Expenses');
            return { ok: true, navigated: true };

        case 'open_voucher_form':
            requestOpenVoucherForm(action.voucherType, voucherPrefillFromAction(action));
            onNavigate('Banking');
            return { ok: true, navigated: true };

        case 'open_sale':
            if (action.customerName) {
                requestSaleCustomerPrefill({
                    customerName: action.customerName,
                    customerPhone: action.customerPhone || '',
                    vehicleNumber: action.vehicleNumber,
                    vehicleModel: action.vehicleModel,
                    saleCategory: action.saleCategory,
                });
            }
            requestOpenSale();
            onNavigate('Sales');
            return { ok: true, navigated: true };

        case 'open_service_job':
            requestOpenServiceJob();
            onNavigate('Charging Services');
            return { ok: true, navigated: true };

        case 'inventory_search':
            requestInventorySearch({ query: action.query, lowStockOnly: action.lowStockOnly });
            onNavigate('Products');
            return { ok: true, navigated: true };

        case 'warranty_search':
            requestWarrantySearch(action.query);
            onNavigate('Warranty');
            return { ok: true, navigated: true };

        case 'reports_filter': {
            const prefill: ReportsFilterPrefill = {};
            if (action.period) prefill.period = action.period as ReportPeriod;
            if (action.firmId) prefill.firmId = action.firmId;
            requestReportsFilter(prefill);
            onNavigate('Reports');
            return { ok: true, navigated: true };
        }

        case 'view_receipt':
            requestViewReceipt(action.transactionId);
            onNavigate('Sales');
            return { ok: true, navigated: true };

        default:
            return { ok: false, message: 'Unsupported action.' };
    }
}

export function getActionEditLabel(action: AiChatAction): string | null {
    switch (action.type) {
        case 'add_expense':
        case 'open_expense_form':
            return 'Edit in Expenses';
        case 'add_payment_voucher':
        case 'open_voucher_form':
            return 'Edit in Banking';
        default:
            return actionToEditForm(action) ? 'Edit' : null;
    }
}

export function actionToEditForm(action: AiChatAction): AiChatAction | null {
    if (action.type === 'add_expense') {
        return { type: 'open_expense_form', ...expensePrefillFromAction(action) };
    }
    if (action.type === 'add_payment_voucher') {
        return { type: 'open_voucher_form', ...voucherPrefillFromAction(action) };
    }
    if (action.type === 'open_expense_form' || action.type === 'open_voucher_form') {
        return action;
    }
    return null;
}
