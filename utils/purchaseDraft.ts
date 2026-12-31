import { PaymentMethod, PurchaseItem } from '../types.ts';
import { createFormDraftStore } from './formDraft.ts';

const PURCHASE_DRAFT_KEY = 'bsms_purchase_draft';

export interface PurchaseDraft {
    savedAt: string;
    formData: {
        firmId: string;
        supplierId: string;
        supplierInvoiceNumber: string;
        date: string;
        status: 'Received' | 'Ordered';
        paymentStatus: 'Paid' | 'Due' | 'Partial';
        paidAmount: number;
        paymentMethod: PaymentMethod;
        paymentDueDate: string;
        notes: string;
        placeOfSupply?: string;
        isInterstate?: boolean;
    };
    supplierSearch: string;
    items: PurchaseItem[];
    mobileSerialPool?: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
    return typeof v === 'number' && Number.isFinite(v);
}

export function isValidPurchaseDraft(draft: unknown): draft is PurchaseDraft {
    if (!isRecord(draft)) return false;
    if (typeof draft.savedAt !== 'string') return false;
    if (!isRecord(draft.formData)) return false;
    if (typeof draft.formData.firmId !== 'string') return false;
    if (typeof draft.formData.supplierId !== 'string') return false;
    if (typeof draft.formData.supplierInvoiceNumber !== 'string') return false;
    if (typeof draft.formData.date !== 'string') return false;
    if (draft.formData.status !== 'Received' && draft.formData.status !== 'Ordered') return false;
    if (!['Paid', 'Due', 'Partial'].includes(String(draft.formData.paymentStatus))) return false;
    if (!isFiniteNumber(draft.formData.paidAmount)) return false;
    if (typeof draft.supplierSearch !== 'string') return false;
    if (!Array.isArray(draft.items)) return false;

    const itemsOk = draft.items.every(item => {
        if (!isRecord(item)) return false;
        return (
            typeof item.productTypeId === 'string' &&
            isFiniteNumber(item.quantity) &&
            item.quantity > 0 &&
            isFiniteNumber(item.unitPrice) &&
            isFiniteNumber(item.mrp) &&
            isFiniteNumber(item.taxRate) &&
            isFiniteNumber(item.taxAmount) &&
            isFiniteNumber(item.total)
        );
    });
    if (!itemsOk) return false;

    // Require at least some user-entered work so empty forms never trigger recovery prompts
    const hasMeaningfulContent =
        draft.items.length > 0 ||
        draft.formData.supplierInvoiceNumber.trim().length > 0 ||
        draft.formData.supplierId.trim().length > 0 ||
        draft.supplierSearch.trim().length > 0 ||
        (typeof draft.formData.notes === 'string' && draft.formData.notes.trim().length > 0);

    return hasMeaningfulContent;
}

const store = createFormDraftStore<PurchaseDraft>(PURCHASE_DRAFT_KEY, isValidPurchaseDraft);

export const savePurchaseDraft = store.save;
export const loadPurchaseDraft = store.load;
export const clearPurchaseDraft = store.clear;
export const hasPurchaseDraft = store.has;
export const loadValidatedPurchaseDraft = store.loadValidated;
