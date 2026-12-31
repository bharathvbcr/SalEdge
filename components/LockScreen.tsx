import React, { useState, useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAuth } from '../context/AuthContext.tsx';
import { TEST_LOGIN_ENABLED, TEST_ACCOUNTS, TestAccount } from '../utils/testLogin.ts';
import { isMobileCompanionContext, stashMobileRedirect } from '../utils/mobileConnect.ts';
import { BrandMark } from './BrandMark.tsx';
import { FormField, FormInput } from './FormField.tsx';
import { createLockScreenSchema, LockScreenFormValues } from '../utils/formSchemas.ts';

export const LockScreen: React.FC = () => {
    const { login, register: registerAccount, allowRegistration } = useAuth();
    const [mode, setMode] = useState<'login' | 'register'>('login');
    const [authError, setAuthError] = useState('');
    const [quickSigningIn, setQuickSigningIn] = useState(false);
    const mobileConnect = isMobileCompanionContext();

    useEffect(() => {
        if (mobileConnect) stashMobileRedirect('Mobile');
    }, [mobileConnect]);

    const canRegister = allowRegistration;
    const schema = useMemo(() => createLockScreenSchema(mode), [mode]);

    const {
        register,
        handleSubmit,
        setValue,
        clearErrors,
        formState: { errors, isSubmitting },
    } = useForm<LockScreenFormValues>({
        resolver: zodResolver(schema),
        mode: 'onBlur',
        defaultValues: {
            displayName: '',
            username: '',
            password: '',
        },
    });

    useEffect(() => {
        clearErrors();
        setAuthError('');
    }, [mode, clearErrors]);

    const busy = isSubmitting || quickSigningIn;

    const onValid = async (values: LockScreenFormValues) => {
        setAuthError('');
        const success = mode === 'login'
            ? await login(values.username.trim(), values.password)
            : await registerAccount(values.username.trim(), values.password, values.displayName.trim() || undefined);

        if (!success) {
            setAuthError(mode === 'login' ? 'Invalid username or password' : 'Could not create account');
            setValue('password', '');
        }
    };

    // Dev/testing-only: fill the seeded credentials and sign in with one click.
    const quickLogin = async (account: TestAccount) => {
        setAuthError('');
        setValue('username', account.username);
        setValue('password', account.password);
        setQuickSigningIn(true);
        const success = await login(account.username, account.password);
        setQuickSigningIn(false);
        if (!success) {
            setAuthError('Invalid username or password');
            setValue('password', '');
        }
    };

    return (
        <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] bg-bg-primary">
            {/* Subtle background pattern */}
            <div className="absolute inset-0 overflow-hidden pointer-events-none">
                <div className="absolute -top-32 -right-32 w-96 h-96 rounded-full bg-brand-red/5 blur-3xl" />
                <div className="absolute -bottom-32 -left-32 w-96 h-96 rounded-full bg-brand-red/8 blur-3xl" />
            </div>

            <div className="relative bg-bg-secondary p-8 rounded-2xl shadow-2xl w-full max-w-md border border-border-color animate-slide-up">
                <div className="flex justify-center mb-6">
                    <BrandMark className="h-20 w-20" alt="SalEdge" glow="lg" />
                </div>
                <h1 className="text-2xl font-bold text-text-primary mb-1 text-center tracking-tight">
                    {mobileConnect ? 'Mobile Companion' : 'SalEdge'}
                </h1>
                <p className="text-text-muted mb-8 text-center text-sm">
                    {mobileConnect
                        ? 'Sign in to start scanning and recording sales'
                        : mode === 'login' ? 'Sign in to manage your shop' : 'Create the first admin account'}
                </p>

                <form onSubmit={handleSubmit(onValid)} className="space-y-4" noValidate>
                    {mode === 'register' && (
                        <FormField label="Display Name" error={errors.displayName?.message}>
                            <FormInput
                                type="text"
                                placeholder="Your name"
                                {...register('displayName')}
                                className="form-input"
                            />
                        </FormField>
                    )}
                    <FormField label="Username" required error={errors.username?.message}>
                        <FormInput
                            type="text"
                            placeholder="Enter username"
                            {...register('username')}
                            className="form-input"
                            autoFocus
                            autoComplete="username"
                        />
                    </FormField>
                    <FormField label="Password" required error={errors.password?.message}>
                        <FormInput
                            type="password"
                            placeholder="Enter password"
                            {...register('password')}
                            className="form-input"
                            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                        />
                    </FormField>
                    {authError && (
                        <div className="bg-status-red-bg text-status-red-text text-sm font-medium text-center py-2 px-3 rounded-lg" role="alert" aria-live="assertive">
                            {authError}
                        </div>
                    )}
                    <button
                        type="submit"
                        className="btn-primary w-full mt-2 disabled:opacity-50 disabled:cursor-not-allowed"
                        disabled={busy}
                    >
                        {busy ? (
                            <span className="flex items-center justify-center gap-2">
                                <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin-slow" />
                                Please wait...
                            </span>
                        ) : mode === 'login' ? 'Sign In' : 'Create Account'}
                    </button>
                </form>

                {TEST_LOGIN_ENABLED && mode === 'login' && (
                    <div className="mt-6 pt-6 border-t border-dashed border-border-color">
                        <div className="flex items-center justify-center gap-2 mb-3">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-status-yellow-text bg-status-yellow-bg px-2 py-0.5 rounded">
                                Testing only
                            </span>
                            <span className="text-xs text-text-muted">Quick sign-in</span>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                            {TEST_ACCOUNTS.map((account) => (
                                <button
                                    key={account.username}
                                    type="button"
                                    onClick={() => quickLogin(account)}
                                    disabled={busy}
                                    className="flex flex-col items-center gap-0.5 py-2.5 px-3 rounded-lg border border-border-color bg-bg-tertiary hover:border-brand-red hover:bg-brand-red/5 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    <span className="text-sm font-semibold text-text-primary">{account.label}</span>
                                    <span className="text-[11px] text-text-muted font-mono">
                                        {account.username} / {account.password}
                                    </span>
                                </button>
                            ))}
                        </div>
                        <p className="text-[10px] text-text-muted text-center mt-3">
                            Disabled in production builds. Add <code className="font-mono">?autologin=admin</code> to skip this screen.
                        </p>
                    </div>
                )}

                <div className="mt-6 pt-6 border-t border-border-color text-center">
                    {canRegister && mode === 'login' && (
                        <button
                            type="button"
                            onClick={() => { setMode('register'); setAuthError(''); }}
                            className="text-sm text-brand-red hover:underline font-medium"
                        >
                            First-time setup? Create admin account
                        </button>
                    )}
                    {mode === 'register' && (
                        <button
                            type="button"
                            onClick={() => { setMode('login'); setAuthError(''); }}
                            className="text-sm text-brand-red hover:underline font-medium"
                        >
                            Already have an account? Sign in
                        </button>
                    )}
                    {mode === 'login' && !canRegister && (
                        <p className="text-xs text-text-muted">Contact your admin for an account.</p>
                    )}
                </div>
            </div>
        </div>
    );
};
