import React from 'react';

export interface FormFieldContextValue {
    id: string;
    describedById?: string;
    invalid: boolean;
    required?: boolean;
}

const FormFieldContext = React.createContext<FormFieldContextValue | null>(null);

/**
 * Returns the nearest FormField's accessibility bindings (`id`, `describedById`,
 * `invalid`, `required`), or `null` when used outside a `FormField`.
 */
export function useFormField(): FormFieldContextValue | null {
    return React.useContext(FormFieldContext);
}

interface FormFieldProps {
    label: string;
    children: React.ReactNode;
    hint?: string;
    error?: string;
    required?: boolean;
    className?: string;
    labelClassName?: string;
    htmlFor?: string;
    layout?: 'vertical' | 'horizontal';
}

export const FormField: React.FC<FormFieldProps> = ({
    label,
    children,
    hint,
    error,
    required,
    className = '',
    labelClassName = '',
    htmlFor,
    layout = 'vertical',
}) => {
    const autoId = React.useId();
    const fieldId = htmlFor ?? autoId;
    const hasDescription = Boolean(error || hint);
    const describedById = hasDescription ? `${fieldId}-description` : undefined;

    const contextValue = React.useMemo<FormFieldContextValue>(
        () => ({
            id: fieldId,
            describedById,
            invalid: Boolean(error),
            required,
        }),
        [fieldId, describedById, error, required]
    );

    const descriptionNode = error ? (
        <p id={describedById} className="form-error" role="alert">{error}</p>
    ) : hint ? (
        <p id={describedById} className="text-xs text-text-muted mt-0.5">{hint}</p>
    ) : null;

    if (layout === 'horizontal') {
        return (
            <FormFieldContext.Provider value={contextValue}>
                <div className={`grid grid-cols-1 md:grid-cols-3 items-start md:items-center gap-2 ${error ? 'has-error' : ''} ${className}`}>
                    <label
                        htmlFor={fieldId}
                        className={`font-medium text-text-secondary ${labelClassName}`.trim()}
                    >
                        {label}
                        {required && <span className="required-mark text-brand-red ml-0.5" aria-hidden="true">*</span>}
                    </label>
                    <div className="md:col-span-2">
                        {children}
                        {descriptionNode}
                    </div>
                </div>
            </FormFieldContext.Provider>
        );
    }

    return (
        <FormFieldContext.Provider value={contextValue}>
            <div className={`form-group ${error ? 'has-error' : ''} ${className}`.trim()}>
                <label htmlFor={fieldId} className={labelClassName || undefined}>
                    {label}
                    {required && <span className="required-mark" aria-hidden="true">*</span>}
                </label>
                {children}
                {descriptionNode}
            </div>
        </FormFieldContext.Provider>
    );
};

function mergeErrorClass(className: string | undefined, invalid: boolean): string | undefined {
    if (!invalid) return className;
    if (!className) return 'has-error';
    return className.includes('has-error') ? className : `${className} has-error`;
}

export const FormInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
    ({ id, className, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, 'aria-required': ariaRequired, ...props }, ref) => {
        const field = useFormField();
        const invalid = Boolean(ariaInvalid ?? field?.invalid);
        return (
            <input
                ref={ref}
                id={id ?? field?.id}
                aria-invalid={invalid || undefined}
                aria-describedby={ariaDescribedBy ?? field?.describedById}
                aria-required={ariaRequired ?? (field?.required || undefined)}
                className={mergeErrorClass(className, invalid)}
                {...props}
            />
        );
    }
);
FormInput.displayName = 'FormInput';

export const FormSelect = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
    ({ id, className, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, 'aria-required': ariaRequired, ...props }, ref) => {
        const field = useFormField();
        const invalid = Boolean(ariaInvalid ?? field?.invalid);
        return (
            <select
                ref={ref}
                id={id ?? field?.id}
                aria-invalid={invalid || undefined}
                aria-describedby={ariaDescribedBy ?? field?.describedById}
                aria-required={ariaRequired ?? (field?.required || undefined)}
                className={mergeErrorClass(className, invalid)}
                {...props}
            />
        );
    }
);
FormSelect.displayName = 'FormSelect';

export const FormTextarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
    ({ id, className, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, 'aria-required': ariaRequired, ...props }, ref) => {
        const field = useFormField();
        const invalid = Boolean(ariaInvalid ?? field?.invalid);
        return (
            <textarea
                ref={ref}
                id={id ?? field?.id}
                aria-invalid={invalid || undefined}
                aria-describedby={ariaDescribedBy ?? field?.describedById}
                aria-required={ariaRequired ?? (field?.required || undefined)}
                className={mergeErrorClass(className, invalid)}
                {...props}
            />
        );
    }
);
FormTextarea.displayName = 'FormTextarea';
