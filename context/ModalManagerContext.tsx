import React, { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { IconAlertTriangle } from '../components/icons.tsx';

export type ModalCloseReason = 'escape' | 'backdrop' | 'close-button';

export interface ModalRegistration {
    id: string;
    onClose: () => void;
    isDirty?: boolean;
    dirtyTitle?: string;
    dirtyMessage?: string;
    onBeforeClose?: (reason: ModalCloseReason) => boolean;
}

interface InternalModalEntry extends ModalRegistration {
    zIndex: number;
}

interface PendingDiscardState {
    modalId: string;
    title: string;
    message: string;
    onConfirm: () => void;
}

interface ModalManagerContextValue {
    registerModal: (entry: ModalRegistration) => number;
    unregisterModal: (id: string) => void;
    updateModal: (id: string, patch: Partial<Omit<ModalRegistration, 'id'>>) => void;
    getZIndex: (id: string) => number;
    isTopModal: (id: string) => boolean;
    requestClose: (id: string, reason?: ModalCloseReason) => void;
    hasOpenModals: boolean;
}

const BASE_Z_INDEX = 50;
const Z_STEP = 10;

const ModalManagerContext = createContext<ModalManagerContextValue | null>(null);

interface ModalInstanceContextValue {
    requestClose: (reason?: ModalCloseReason) => void;
}

export const ModalInstanceContext = createContext<ModalInstanceContextValue | null>(null);

export const useModalClose = () => useContext(ModalInstanceContext);

export const useModalManager = () => useContext(ModalManagerContext);

export const ModalManagerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [stack, setStack] = useState<InternalModalEntry[]>([]);
    const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardState | null>(null);

    const stackRef = useRef<InternalModalEntry[]>(stack);
    stackRef.current = stack;

    const pendingDiscardRef = useRef<PendingDiscardState | null>(pendingDiscard);
    pendingDiscardRef.current = pendingDiscard;

    const registerModal = useCallback((entry: ModalRegistration): number => {
        let assignedZ = BASE_Z_INDEX;
        setStack(prev => {
            const existing = prev.find(m => m.id === entry.id);
            if (existing) {
                assignedZ = existing.zIndex;
                return prev.map(m => m.id === entry.id ? { ...m, ...entry } : m);
            }
            const nextZ = prev.length > 0 ? prev[prev.length - 1].zIndex + Z_STEP : BASE_Z_INDEX;
            assignedZ = nextZ;
            return [...prev, { ...entry, zIndex: nextZ }];
        });
        return assignedZ;
    }, []);

    const unregisterModal = useCallback((id: string) => {
        setStack(prev => prev.filter(m => m.id !== id));
        setPendingDiscard(prev => (prev?.modalId === id ? null : prev));
    }, []);

    const updateModal = useCallback((id: string, patch: Partial<Omit<ModalRegistration, 'id'>>) => {
        setStack(prev => {
            let changed = false;
            const next = prev.map(m => {
                if (m.id !== id) return m;
                const same =
                    (patch.onClose === undefined || patch.onClose === m.onClose) &&
                    (patch.isDirty === undefined || patch.isDirty === m.isDirty) &&
                    (patch.dirtyTitle === undefined || patch.dirtyTitle === m.dirtyTitle) &&
                    (patch.dirtyMessage === undefined || patch.dirtyMessage === m.dirtyMessage) &&
                    (patch.onBeforeClose === undefined || patch.onBeforeClose === m.onBeforeClose);
                if (same) return m;
                changed = true;
                return { ...m, ...patch };
            });
            return changed ? next : prev;
        });
    }, []);

    const getZIndex = useCallback((id: string): number => {
        const found = stack.find(m => m.id === id);
        return found ? found.zIndex : BASE_Z_INDEX;
    }, [stack]);

    const isTopModal = useCallback((id: string): boolean => {
        if (pendingDiscardRef.current) return false;
        const current = stackRef.current;
        if (current.length === 0) return true;
        return current[current.length - 1].id === id;
    }, []);

    const requestClose = useCallback((id: string, reason: ModalCloseReason = 'close-button') => {
        const entry = stackRef.current.find(m => m.id === id);
        if (!entry) return;

        if (entry.onBeforeClose && entry.onBeforeClose(reason) === false) {
            return;
        }

        if (entry.isDirty) {
            setPendingDiscard({
                modalId: entry.id,
                title: entry.dirtyTitle || 'Unsaved Changes',
                message: entry.dirtyMessage || 'You have unsaved changes. Are you sure you want to close this form?',
                onConfirm: () => {
                    setPendingDiscard(null);
                    entry.onClose();
                },
            });
            return;
        }

        entry.onClose();
    }, []);

    // Single centralized Escape key handler routed strictly to the topmost modal
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;

            if (pendingDiscardRef.current) {
                e.preventDefault();
                e.stopPropagation();
                setPendingDiscard(null);
                return;
            }

            const current = stackRef.current;
            if (current.length === 0) return;

            const top = current[current.length - 1];
            e.preventDefault();
            e.stopPropagation();
            requestClose(top.id, 'escape');
        };

        document.addEventListener('keydown', handleKeyDown, true);
        return () => document.removeEventListener('keydown', handleKeyDown, true);
    }, [requestClose]);

    // Centralized body scroll lock so closing a nested modal never unlocks scroll
    // while a parent modal is still open
    const hasOpenModals = stack.length > 0 || pendingDiscard !== null;
    useEffect(() => {
        if (hasOpenModals) {
            document.body.style.overflow = 'hidden';
        } else {
            document.body.style.overflow = '';
        }
        return () => {
            document.body.style.overflow = '';
        };
    }, [hasOpenModals]);

    const discardZIndex = useMemo(() => {
        const maxZ = stack.length > 0 ? stack[stack.length - 1].zIndex : BASE_Z_INDEX;
        return maxZ + Z_STEP * 2;
    }, [stack]);

    const value = useMemo<ModalManagerContextValue>(() => ({
        registerModal,
        unregisterModal,
        updateModal,
        getZIndex,
        isTopModal,
        requestClose,
        hasOpenModals,
    }), [registerModal, unregisterModal, updateModal, getZIndex, isTopModal, requestClose, hasOpenModals]);

    return (
        <ModalManagerContext.Provider value={value}>
            {children}
            {pendingDiscard && (
                <div
                    className="modal-overlay"
                    style={{ zIndex: discardZIndex }}
                    role="alertdialog"
                    aria-modal="true"
                    aria-label={pendingDiscard.title}
                >
                    <div className="modal-panel max-w-sm">
                        <div className="p-6 text-center">
                            <div className="mx-auto mb-4 w-12 h-12 rounded-full flex items-center justify-center bg-status-yellow-bg text-status-yellow-text">
                                <IconAlertTriangle className="h-6 w-6" />
                            </div>
                            <h2 className="text-lg font-bold text-text-primary mb-2">{pendingDiscard.title}</h2>
                            <p className="text-text-secondary text-sm leading-relaxed mb-6">{pendingDiscard.message}</p>
                            <div className="flex gap-3">
                                <button
                                    type="button"
                                    autoFocus
                                    onClick={() => setPendingDiscard(null)}
                                    className="btn-secondary flex-1"
                                >
                                    Keep Editing
                                </button>
                                <button
                                    type="button"
                                    onClick={pendingDiscard.onConfirm}
                                    className="btn-danger flex-1"
                                >
                                    Discard &amp; Close
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </ModalManagerContext.Provider>
    );
};
