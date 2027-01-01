import { z } from 'zod';
import { isBatterySpecRequired } from './inventoryForms.ts';

// ── Shared Indian Retail Domain Validators ────────────────────────────────────

export const INDIAN_PHONE_REGEX = /^\d{10}$/;
export const INDIAN_GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const HSN_CODE_REGEX = /^\d{4}(\d{2})?(\d{2})?$/;

export const requiredString = (label: string) =>
    z.string().trim().min(1, `${label} is required.`);

export const phoneSchema = z
    .string()
    .trim()
    .min(1, 'Phone number is required.')
    .regex(INDIAN_PHONE_REGEX, 'Phone number must be exactly 10 digits.');

export const optionalPhoneSchema = z
    .string()
    .trim()
    .refine((val) => val === '' || INDIAN_PHONE_REGEX.test(val), {
        message: 'Phone number must be exactly 10 digits.',
    });

/** Suppliers are often reached on STD-code landlines or +91 numbers. */
export const supplierPhoneSchema = z
    .string()
    .trim()
    .min(1, 'Phone number is required.')
    .refine((val) => /^\d{10,13}$/.test(val.replace(/[\s()+-]/g, '')), {
        message: 'Enter a 10-digit mobile or a landline with STD code.',
    });

/** A shop's own number: optional, and entered in the same formats as a supplier's. */
export const optionalShopPhoneSchema = z
    .string()
    .trim()
    .refine((val) => val === '' || supplierPhoneSchema.safeParse(val).success, {
        message: 'Enter a 10-digit mobile or a landline with STD code.',
    });

export const gstinSchema = z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine((val) => INDIAN_GSTIN_REGEX.test(val), {
        message: 'Enter a valid 15-character GSTIN (e.g., 27AABCU9603R1ZM).',
    });

export const optionalGstinSchema = z
    .string()
    .trim()
    .refine((val) => val === '' || INDIAN_GSTIN_REGEX.test(val.toUpperCase()), {
        message: 'Enter a valid 15-character GSTIN (e.g., 27AABCU9603R1ZM).',
    });

export const optionalEmailSchema = z
    .string()
    .trim()
    .refine((val) => val === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val), {
        message: 'Enter a valid email address.',
    });

export const hsnCodeSchema = z
    .string()
    .trim()
    .regex(HSN_CODE_REGEX, 'HSN code must be 4, 6, or 8 digits (e.g., 8507).');

export const optionalHsnCodeSchema = z
    .string()
    .trim()
    .refine((val) => val === '' || HSN_CODE_REGEX.test(val), {
        message: 'HSN code must be 4, 6, or 8 digits (e.g., 8507).',
    });

export const serialNumberSchema = z
    .string()
    .trim()
    .min(1, 'Serial number is required.');

export const positiveCurrencyStringSchema = (label = 'Amount') =>
    z
        .string()
        .trim()
        .min(1, `${label} is required.`)
        .refine((val) => {
            const n = Number(val);
            return Number.isFinite(n) && n > 0;
        }, `${label} must be greater than 0.`);

export const nonNegativeCurrencyStringSchema = (label = 'Amount') =>
    z
        .string()
        .trim()
        .min(1, `${label} is required.`)
        .refine((val) => {
            const n = Number(val);
            return Number.isFinite(n) && n >= 0;
        }, `${label} must be 0 or greater.`);

export const optionalNonNegativeCurrencyStringSchema = (label = 'Amount') =>
    z
        .string()
        .trim()
        .refine((val) => {
            if (val === '') return true;
            const n = Number(val);
            return Number.isFinite(n) && n >= 0;
        }, `${label} must be 0 or greater.`);

export const nonNegativeIntStringSchema = (label: string) =>
    z
        .string()
        .trim()
        .refine((val) => {
            if (val === '') return true;
            const n = Number(val);
            return Number.isInteger(n) && n >= 0;
        }, `${label} must be a whole number (0 or greater).`);

// ── 1. Product Type Form (InventoryPage) ──────────────────────────────────────

export const productFormSchema = z.object({
    brandName: requiredString('Brand name'),
    name: requiredString('Product name'),
    category: requiredString('Category'),
    // Required only for battery categories; see the refinement below.
    capacity: z.string().trim(),
    voltage: z.string().trim(),
    technology: z.enum(['Tubular', 'Flat Plate', 'SMF', 'Gel', 'Lithium']),
    cRating: z.enum(['C20', 'C10', 'C5', 'N/A']),
    lowStockThreshold: nonNegativeIntStringSchema('Low stock threshold'),
    barcode: z.string(),
    hsnCode: optionalHsnCodeSchema,
    defaultGuaranteeMonths: nonNegativeIntStringSchema('Free replacement months'),
    defaultWarrantyMonths: nonNegativeIntStringSchema('Pro-rata warranty months'),
}).superRefine((values, ctx) => {
    if (!isBatterySpecRequired(values.category)) return;
    if (!values.capacity) ctx.addIssue({ code: 'custom', path: ['capacity'], message: 'Capacity is required.' });
    if (!values.voltage) ctx.addIssue({ code: 'custom', path: ['voltage'], message: 'Voltage is required.' });
});
export type ProductFormValues = z.infer<typeof productFormSchema>;

// ── 2. Supplier Form (SuppliersPage) ──────────────────────────────────────────

export const supplierFormSchema = z.object({
    name: requiredString('Company name'),
    contactPerson: requiredString('Contact person'),
    phone: supplierPhoneSchema,
    email: optionalEmailSchema,
    gstin: optionalGstinSchema,
    address: z.string(),
    // Negative is an advance already paid to the supplier.
    openingBalance: z.string().trim().refine(val => Number.isFinite(Number(val)), 'Enter a valid amount.').optional(),
    openingBalanceDate: z.string().optional(),
});
export type SupplierFormValues = z.infer<typeof supplierFormSchema>;

// ── 3. Expense Form (ExpenseForm & ExpenseCategoryManager) ────────────────────

export const expenseFormSchema = z.object({
    date: requiredString('Date'),
    category: requiredString('Category'),
    description: requiredString('Description'),
    amount: positiveCurrencyStringSchema('Amount'),
    method: z.enum(['Cash', 'UPI', 'Card', 'Bank Transfer']),
});
export type ExpenseFormValues = z.infer<typeof expenseFormSchema>;

export const expenseLineItemSchema = z.object({
    id: z.string(),
    categoryId: z.string().optional(),
    category: requiredString('Category'),
    description: requiredString('Description'),
    hsnSac: optionalHsnCodeSchema,
    taxableValue: positiveCurrencyStringSchema('Taxable value'),
    gstRate: z.coerce.number().refine(
        val => Number.isFinite(val) && val >= 0 && val <= 28,
        'GST rate must be between 0% and 28%.'
    ),
    itcEligible: z.boolean(),
});

export const expenseVoucherFormSchema = z.object({
    date: requiredString('Date'),
    firmId: z.string().optional(),
    method: z.enum(['Cash', 'UPI', 'Card', 'Bank Transfer']),
    vendorName: z.string().optional(),
    vendorGstin: optionalGstinSchema,
    invoiceNumber: z.string().optional(),
    placeOfSupply: z.string().optional(),
    isInterstate: z.boolean(),
    notes: z.string().optional(),
    items: z.array(expenseLineItemSchema).min(1, 'At least one expense line item is required.'),
});
export type ExpenseVoucherFormValues = z.infer<typeof expenseVoucherFormSchema>;

export const expenseCategoryFormSchema = z.object({
    name: requiredString('Category name').refine(val => val.length <= 60, 'Category name is too long.'),
    defaultGstRate: z.coerce.number().refine(
        val => Number.isFinite(val) && val >= 0 && val <= 28,
        'GST rate must be between 0% and 28%.'
    ),
    defaultHsnSac: optionalHsnCodeSchema,
    defaultItcEligible: z.boolean(),
});
export type ExpenseCategoryFormValues = z.infer<typeof expenseCategoryFormSchema>;

// ── 4. Voucher Form (VoucherForm) ─────────────────────────────────────────────

export const voucherFormSchema = z.object({
    date: requiredString('Date'),
    firmId: requiredString('Firm'),
    partyType: z.enum(['Customer', 'Supplier']),
    partyId: z.string().trim().min(1, 'Please select a valid party from the list.'),
    partyName: z.string(),
    amount: positiveCurrencyStringSchema('Amount'),
    method: z.enum(['Cash', 'Bank Transfer', 'UPI', 'Card', 'Cheque']),
    referenceNumber: z.string(),
    notes: z.string(),
});
export type VoucherFormValues = z.infer<typeof voucherFormSchema>;

// ── 5. Service Job Form (AddServiceJobModal) ──────────────────────────────────

export const serviceJobFormSchema = z.object({
    customerId: z.string().optional(),
    customerName: requiredString('Customer name'),
    customerPhone: phoneSchema,
    vehicleDetails: z.string(),
    issueDescription: requiredString('Issue description'),
    estimatedCompletionDate: z.string(),
    assignedTo: z.string(),
    priority: z.enum(['Low', 'Medium', 'High']),
    isWarrantyClaim: z.boolean(),
    warrantyCompany: z.string(),
    warrantyLogId: z.string().optional(),
});
export type ServiceJobFormValues = z.infer<typeof serviceJobFormSchema>;

// ── 6. Add Stock Form (AddStockModal) ─────────────────────────────────────────

export const addStockFormSchema = z.object({
    purchaseDate: requiredString('Purchase date'),
    supplierId: z.string(),
    batchNumber: z.string(),
    type: z.enum(['New', 'Refurbished']),
    serialNumber: serialNumberSchema,
    purchasePrice: nonNegativeCurrencyStringSchema('Dealer price'),
    mrp: nonNegativeCurrencyStringSchema('MRP'),
});
export type AddStockFormValues = z.infer<typeof addStockFormSchema>;

// ── 7. Stock Adjustment Form (StockAdjustmentModal) ───────────────────────────

export function createStockAdjustmentSchema(serialTracked: boolean) {
    return z.object({
        newQuantity: z
            .string()
            .trim()
            .min(1, 'Quantity is required.')
            .refine((val) => {
                const n = Number(val);
                if (!Number.isInteger(n) || n < 0) return false;
                if (serialTracked && n > 1) return false;
                return true;
            }, serialTracked
                ? 'Serial-tracked batteries can only be in stock (1) or sold (0).'
                : 'Quantity must be a whole number (0 or greater).'),
        reason: requiredString('Reason for adjustment'),
    });
}
export type StockAdjustmentFormValues = z.infer<ReturnType<typeof createStockAdjustmentSchema>>;

// ── 8. Set Charge Form (SetChargeModal) ───────────────────────────────────────

export const setChargeSchema = z.object({
    chargeAmount: nonNegativeCurrencyStringSchema('Charge amount'),
    notes: z.string(),
});
export type SetChargeFormValues = z.infer<typeof setChargeSchema>;

// ── 9. Daily Close Form (DailyCloseSection) ───────────────────────────────────

export const dailyCloseSchema = z.object({
    countedCash: nonNegativeCurrencyStringSchema('Counted cash'),
    countedUpi: optionalNonNegativeCurrencyStringSchema('Counted UPI'),
    countedCard: optionalNonNegativeCurrencyStringSchema('Counted Card'),
    notes: z.string(),
});
export type DailyCloseFormValues = z.infer<typeof dailyCloseSchema>;

// ── 10. Monthly / Yearly Close Form (MonthlyYearlyCloseSection) ───────────────

export const periodCloseSchema = z.object({
    notes: z.string().max(500, 'Notes must be 500 characters or fewer.'),
});
export type PeriodCloseFormValues = z.infer<typeof periodCloseSchema>;

// ── 11. User Management Forms (UserManagement) ────────────────────────────────

export const createUserSchema = z.object({
    username: z
        .string()
        .trim()
        .min(2, 'Username must be at least 2 characters.')
        .regex(/^[a-zA-Z0-9._-]+$/, 'Username may only contain letters, numbers, ., _, and -.'),
    password: z.string().min(6, 'Password must be at least 6 characters.'),
    displayName: z.string(),
    role: z.enum(['admin', 'staff']),
});
export type CreateUserFormValues = z.infer<typeof createUserSchema>;

export const resetPasswordSchema = z.object({
    newPassword: z.string().min(6, 'Password must be at least 6 characters.'),
});
export type ResetPasswordFormValues = z.infer<typeof resetPasswordSchema>;

// ── 12. Force Password Change Form (ForcePasswordChange) ──────────────────────

export const forcePasswordChangeSchema = z
    .object({
        currentPassword: z.string().min(1, 'Enter your current password.'),
        newPassword: z.string().min(8, 'New password must be at least 8 characters.'),
        confirmPassword: z.string().min(1, 'Confirm your new password.'),
    })
    .refine((data) => data.newPassword !== data.currentPassword, {
        message: 'New password must differ from the current one.',
        path: ['newPassword'],
    })
    .refine((data) => data.newPassword === data.confirmPassword, {
        message: 'Passwords do not match.',
        path: ['confirmPassword'],
    });
export type ForcePasswordChangeFormValues = z.infer<typeof forcePasswordChangeSchema>;

// ── 13. Lock Screen Form (LockScreen) ─────────────────────────────────────────

export function createLockScreenSchema(mode: 'login' | 'register') {
    return z.object({
        displayName: z.string(),
        username: requiredString('Username'),
        password:
            mode === 'register'
                ? z.string().min(6, 'Password must be at least 6 characters.')
                : z.string().min(1, 'Password is required.'),
    });
}
export type LockScreenFormValues = z.infer<ReturnType<typeof createLockScreenSchema>>;

// ── 14. Purchase Bill Form (PurchasePage) ─────────────────────────────────────

export const purchaseFormSchema = z
    .object({
        firmId: requiredString('Billing firm'),
        supplierId: z.string().trim().min(1, 'Please select a valid supplier.'),
        // Required once goods are received; an open order has no supplier bill yet.
        supplierInvoiceNumber: z.string().trim(),
        date: requiredString('Invoice date'),
        status: z.enum(['Received', 'Ordered']).optional(),
        paymentStatus: z.enum(['Due', 'Paid', 'Partial']),
        paidAmount: optionalNonNegativeCurrencyStringSchema('Paid amount'),
        paymentMethod: z.enum(['Bank Transfer', 'UPI', 'Cash', 'Card']),
        paymentDueDate: z.string(),
        notes: z.string().optional(),
    })
    .refine((data) => data.status === 'Ordered' || data.supplierInvoiceNumber !== '', {
        message: 'Invoice number is required.',
        path: ['supplierInvoiceNumber'],
    })
    .refine(
        (data) => data.paymentStatus === 'Due' || (data.paidAmount !== '' && Number(data.paidAmount) > 0),
        {
            message: 'Paid amount must be greater than 0.',
            path: ['paidAmount'],
        }
    );
export type PurchaseFormValues = z.infer<typeof purchaseFormSchema>;

// ── 15. Sales Form + Wizard Step Mapping (SalesForm) ──────────────────────────

export const salesFormSchema = z.object({
    saleDate: requiredString('Date'),
    invoiceNumber: z.string(),
    customerName: requiredString('Customer name'),
    customerPhone: optionalPhoneSchema,
    customerGst: optionalGstinSchema,
    placeOfSupply: z.string(),
    billingAddress: z.string(),
    vehicleNumber: z.string(),
    vehicleModel: z.string(),
    saleCategory: z.string(),
    paymentDueDate: z.string(),
    notes: z.string(),
});
export type SalesFormValues = z.infer<typeof salesFormSchema>;

/**
 * Maps SalesForm fields to their owning 0-indexed wizard step:
 * 0 = Cart, 1 = Customer (UI Step 2), 2 = Payment (UI Step 3).
 */
export const SALES_FIELD_TO_STEP: Record<keyof SalesFormValues, 0 | 1 | 2> = {
    saleDate: 1,
    invoiceNumber: 1,
    customerName: 1,
    customerPhone: 1,
    customerGst: 1,
    placeOfSupply: 1,
    billingAddress: 1,
    vehicleNumber: 1,
    vehicleModel: 1,
    saleCategory: 1,
    paymentDueDate: 2,
    notes: 2,
};

/**
 * Returns the earliest wizard step and first failing field name from a
 * react-hook-form error map so Step 3 submissions can automatically route
 * back to Step 2 and focus the invalid control.
 */
export function getFirstSalesErrorStep(
    errorFields: string[]
): { step: 0 | 1 | 2; field: keyof SalesFormValues } | null {
    let best: { step: 0 | 1 | 2; field: keyof SalesFormValues } | null = null;
    for (const rawKey of errorFields) {
        if (rawKey in SALES_FIELD_TO_STEP) {
            const field = rawKey as keyof SalesFormValues;
            const step = SALES_FIELD_TO_STEP[field];
            if (!best || step < best.step) {
                best = { step, field };
            }
        }
    }
    return best;
}

// ── 16. Mobile New Model Form (MobileModelPickerSheet) ────────────────────────

export const mobileNewModelSchema = z.object({
    brandName: requiredString('Brand'),
    category: requiredString('Category'),
    name: requiredString('Model name'),
    capacity: requiredString('Capacity'),
    voltage: z.string(),
});
export type MobileNewModelFormValues = z.infer<typeof mobileNewModelSchema>;

// ── 17. Firm Settings Form (SettingsPage) ─────────────────────────────────────

export const firmDetailsSchema = z.object({
    name: requiredString('Shop name'),
    address: z.string(),
    phone: optionalShopPhoneSchema,
    email: optionalEmailSchema,
    gstin: optionalGstinSchema,
    invoiceTerms: z.string(),
    taxRegime: z.enum(['Regular', 'Composition']),
    gstRate: z
        .string()
        .trim()
        .refine((val) => {
            const n = Number(val);
            return val !== '' && Number.isFinite(n) && n >= 0 && n <= 100;
        }, 'GST rate must be between 0 and 100.'),
    upiId: z.string(),
});
export type FirmDetailsFormValues = z.infer<typeof firmDetailsSchema>;
