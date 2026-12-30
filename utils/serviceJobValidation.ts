export interface ServiceJobValidationErrors {
    customerName?: string;
    customerPhone?: string;
    issueDescription?: string;
    chargeAmount?: string;
}

export interface ChargeValidationResult {
    valid: boolean;
    value?: number;
    error?: string;
}

export interface ServiceJobEditInput {
    customerName?: string;
    customerPhone?: string;
    issueDescription?: string;
    chargeAmount?: string | number | null;
}

export interface ServiceJobValidationResult {
    valid: boolean;
    errors: ServiceJobValidationErrors;
    parsedChargeAmount?: number;
}

export function validateChargeAmount(
    rawValue: string | number | undefined | null,
    options: { required?: boolean } = {},
): ChargeValidationResult {
    const isEmpty =
        rawValue === undefined ||
        rawValue === null ||
        (typeof rawValue === 'string' && rawValue.trim() === '');

    if (isEmpty) {
        if (options.required) {
            return { valid: false, error: 'Charge amount is required.' };
        }
        return { valid: true, value: undefined };
    }

    const numericValue = typeof rawValue === 'string' ? Number(rawValue.trim()) : rawValue;

    if (!Number.isFinite(numericValue)) {
        return { valid: false, error: 'Charge amount must be a valid number.' };
    }

    if (numericValue < 0) {
        return { valid: false, error: 'Charge amount cannot be negative.' };
    }

    return { valid: true, value: numericValue };
}

export function validateServiceJobEdit(input: ServiceJobEditInput): ServiceJobValidationResult {
    const errors: ServiceJobValidationErrors = {};

    if (!input.customerName || !input.customerName.trim()) {
        errors.customerName = 'Customer name is required.';
    }

    if (!input.customerPhone || !input.customerPhone.trim()) {
        errors.customerPhone = 'Customer phone is required.';
    }

    if (!input.issueDescription || !input.issueDescription.trim()) {
        errors.issueDescription = 'Issue description is required.';
    }

    const chargeResult = validateChargeAmount(input.chargeAmount, { required: false });
    if (!chargeResult.valid) {
        errors.chargeAmount = chargeResult.error;
    }

    return {
        valid: Object.keys(errors).length === 0,
        errors,
        parsedChargeAmount: chargeResult.value,
    };
}
