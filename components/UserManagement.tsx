import React, { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { api, ApiUser } from '../utils/api.ts';
import { useToast } from '../context/ToastContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { LoadingSpinner } from './LoadingSpinner.tsx';
import {
    createUserSchema,
    CreateUserFormValues,
    resetPasswordSchema,
    ResetPasswordFormValues,
} from '../utils/formSchemas.ts';

export const UserManagement: React.FC = () => {
    const { user: currentUser } = useAuth();
    const { addToast } = useToast();
    const [users, setUsers] = useState<ApiUser[]>([]);
    const [loading, setLoading] = useState(true);
    const [showForm, setShowForm] = useState(false);
    const [resetUser, setResetUser] = useState<ApiUser | null>(null);
    const [userToDeactivate, setUserToDeactivate] = useState<ApiUser | null>(null);

    const createForm = useForm<CreateUserFormValues>({
        resolver: zodResolver(createUserSchema),
        mode: 'onBlur',
        defaultValues: { username: '', password: '', displayName: '', role: 'staff' },
    });

    const resetForm = useForm<ResetPasswordFormValues>({
        resolver: zodResolver(resetPasswordSchema),
        mode: 'onBlur',
        defaultValues: { newPassword: '' },
    });

    const loadUsers = async () => {
        try {
            const { users: list } = await api.listUsers();
            setUsers(list);
        } catch {
            addToast('Failed to load users', 'error');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { loadUsers(); }, []);

    const onCreateValid = async (values: CreateUserFormValues) => {
        try {
            await api.createUser(
                values.username.trim(),
                values.password,
                values.displayName.trim() || values.username.trim(),
                values.role
            );
            addToast('User created', 'success');
            createForm.reset({ username: '', password: '', displayName: '', role: 'staff' });
            setShowForm(false);
            loadUsers();
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to create user', 'error');
        }
    };

    const toggleActive = async (u: ApiUser) => {
        try {
            await api.updateUser(u.id, { isActive: !u.isActive });
            addToast(u.isActive ? 'User deactivated' : 'User activated', 'info');
            loadUsers();
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Update failed', 'error');
        }
    };

    const onResetValid = async (values: ResetPasswordFormValues) => {
        if (!resetUser) return;
        try {
            await api.updateUser(resetUser.id, { password: values.newPassword });
            addToast('Password updated', 'success');
            setResetUser(null);
            resetForm.reset({ newPassword: '' });
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Password update failed', 'error');
        }
    };

    if (loading) return <LoadingSpinner message="Loading users…" size="sm" />;

    return (
        <div className="space-y-4">
            <div className="flex justify-between items-center">
                <p className="text-sm text-text-muted">{users.length} user(s)</p>
                <button
                    type="button"
                    onClick={() => {
                        setShowForm(prev => !prev);
                        createForm.reset({ username: '', password: '', displayName: '', role: 'staff' });
                    }}
                    className="btn-primary btn-sm"
                >
                    {showForm ? 'Cancel' : '+ Add User'}
                </button>
            </div>

            {showForm && (
                <form
                    onSubmit={createForm.handleSubmit(onCreateValid)}
                    className="grid grid-cols-1 md:grid-cols-2 gap-3 p-4 bg-bg-tertiary rounded-lg"
                    noValidate
                >
                    <FormField label="Username" required error={createForm.formState.errors.username?.message}>
                        <FormInput placeholder="Username" {...createForm.register('username')} className="form-input" />
                    </FormField>
                    <FormField label="Password" required error={createForm.formState.errors.password?.message}>
                        <FormInput type="password" placeholder="Password (min 6)" {...createForm.register('password')} className="form-input" />
                    </FormField>
                    <FormField label="Display Name" error={createForm.formState.errors.displayName?.message}>
                        <FormInput placeholder="Display name" {...createForm.register('displayName')} className="form-input" />
                    </FormField>
                    <FormField label="Role" error={createForm.formState.errors.role?.message}>
                        <FormSelect {...createForm.register('role')} className="form-input">
                            <option value="staff">Staff</option>
                            <option value="admin">Admin</option>
                        </FormSelect>
                    </FormField>
                    <button type="submit" disabled={createForm.formState.isSubmitting} className="md:col-span-2 btn-primary w-full disabled:opacity-50">
                        Create User
                    </button>
                </form>
            )}

            <ul className="space-y-2">
                {users.map(u => (
                    <li key={u.id} className="flex flex-wrap justify-between items-center gap-2 bg-bg-tertiary p-3 rounded-lg text-sm">
                        <div>
                            <p className="font-medium text-text-primary">{u.displayName} <span className="text-text-muted">@{u.username}</span></p>
                            <p className="text-xs text-text-muted capitalize">{u.role}{u.isActive === false ? ' • deactivated' : ''}</p>
                        </div>
                        <div className="flex gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setResetUser(u);
                                    resetForm.reset({ newPassword: '' });
                                }}
                                className="btn-secondary btn-sm"
                            >
                                Reset Password
                            </button>
                            {u.id !== currentUser?.id && (
                                <button
                                    type="button"
                                    onClick={() => u.isActive === false ? toggleActive(u) : setUserToDeactivate(u)}
                                    className={`btn-sm ${u.isActive === false ? 'btn-success' : 'btn-danger'}`}
                                >
                                    {u.isActive === false ? 'Activate' : 'Deactivate'}
                                </button>
                            )}
                        </div>
                    </li>
                ))}
            </ul>

            {resetUser && (
                <Modal
                    onClose={() => { setResetUser(null); resetForm.reset(); }}
                    size="sm"
                    ariaLabel={`Reset password for ${resetUser.username}`}
                    isDirty={resetForm.formState.isDirty}
                    dirtyTitle="Discard Password Reset?"
                    dirtyMessage="You have entered a new password that has not been saved yet. Closing will discard it."
                >
                    <ModalHeader title={`Reset Password — ${resetUser.username}`} onClose={() => { setResetUser(null); resetForm.reset(); }} />
                    <form onSubmit={resetForm.handleSubmit(onResetValid)} className="p-4 space-y-4" noValidate>
                        <FormField
                            label="New password (min 6 chars)"
                            required
                            error={resetForm.formState.errors.newPassword?.message}
                        >
                            <FormInput
                                type="password"
                                autoFocus
                                {...resetForm.register('newPassword')}
                                className="form-input"
                            />
                        </FormField>
                        <ModalFooter>
                            <div className="flex gap-3 ml-auto w-full">
                                <ModalCloseButton onFallbackClose={() => { setResetUser(null); resetForm.reset(); }} className="btn-secondary flex-1">Cancel</ModalCloseButton>
                                <button type="submit" disabled={resetForm.formState.isSubmitting} className="btn-primary flex-1 disabled:opacity-50">
                                    Update Password
                                </button>
                            </div>
                        </ModalFooter>
                    </form>
                </Modal>
            )}

            {userToDeactivate && (
                <ConfirmationModal
                    title="Deactivate User"
                    message={`Are you sure you want to deactivate ${userToDeactivate.displayName} (@${userToDeactivate.username})? They will no longer be able to log in.`}
                    confirmText="Deactivate"
                    onConfirm={() => {
                        const target = userToDeactivate;
                        setUserToDeactivate(null);
                        toggleActive(target);
                    }}
                    onCancel={() => setUserToDeactivate(null)}
                />
            )}
        </div>
    );
};
