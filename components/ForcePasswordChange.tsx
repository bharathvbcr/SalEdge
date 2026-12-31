import React from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { FormField, FormInput } from './FormField.tsx';
import { forcePasswordChangeSchema, ForcePasswordChangeFormValues } from '../utils/formSchemas.ts';

/**
 * Blocking gate shown when an account still carries its default/admin-set
 * password (seeded accounts ship with known credentials). The app cannot be
 * used until a real password is chosen.
 */
export const ForcePasswordChange: React.FC = () => {
    const { user, changePassword } = useAuth();
    const { addToast } = useToast();

    const {
        register,
        handleSubmit,
        setError,
        formState: { errors, isSubmitting },
    } = useForm<ForcePasswordChangeFormValues>({
        resolver: zodResolver(forcePasswordChangeSchema),
        mode: 'onBlur',
        defaultValues: {
            currentPassword: '',
            newPassword: '',
            confirmPassword: '',
        },
    });

    const onValid = async (values: ForcePasswordChangeFormValues) => {
        const errorMessage = await changePassword(values.currentPassword, values.newPassword);
        if (errorMessage) {
            setError('currentPassword', { type: 'server', message: errorMessage });
        } else {
            addToast('Password updated — welcome!', 'success');
        }
    };

    return (
        <div className="min-h-screen flex items-center justify-center bg-bg-primary p-4">
            <form onSubmit={handleSubmit(onValid)} className="card-section-padded w-full max-w-md space-y-4" noValidate>
                <div>
                    <h1 className="text-xl font-bold text-text-primary">Set a new password</h1>
                    <p className="text-sm text-text-muted mt-1">
                        Hi {user?.displayName || user?.username} — your account is using a default or admin-assigned
                        password. Choose your own before continuing.
                    </p>
                </div>

                <FormField label="Current password" required error={errors.currentPassword?.message}>
                    <FormInput
                        type="password"
                        {...register('currentPassword')}
                        className="form-input"
                        autoComplete="current-password"
                        autoFocus
                    />
                </FormField>
                <FormField label="New password" required error={errors.newPassword?.message}>
                    <FormInput
                        type="password"
                        {...register('newPassword')}
                        className="form-input"
                        autoComplete="new-password"
                    />
                </FormField>
                <FormField label="Confirm new password" required error={errors.confirmPassword?.message}>
                    <FormInput
                        type="password"
                        {...register('confirmPassword')}
                        className="form-input"
                        autoComplete="new-password"
                    />
                </FormField>

                <button type="submit" disabled={isSubmitting} className="btn-primary w-full disabled:opacity-50">
                    {isSubmitting ? 'Saving…' : 'Save Password & Continue'}
                </button>
            </form>
        </div>
    );
};
