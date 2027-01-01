import React, { createContext, useContext, useState, useCallback, useEffect, useId, useRef, useMemo } from 'react';
import { IconAlertTriangle } from '../components/icons.tsx';
import { useOverlayDialog } from '../hooks/useOverlayDialog.ts';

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
    requestClose: (id: string, reason?: ModalCloseReason) => void;
    topModalId: string | null;
}

const BASE_Z_INDEX = 50;
const Z_STEP = 10;
const DISCARD_MODAL_ID = '__discard_dialog__';

const ModalManagerContext = createContext<ModalManagerContextValue | null>(null);

interface ModalInstanceContextValue {
    modalId: string;
    requestClose: (reason?: ModalCloseReason) => void;
}

export const ModalInstanceContext = createContext<ModalInstanceContextValue | null>(null);

export const useModalClose = () => useContext(ModalInstanceContext);

export const useModalManager = () => useContext(ModalManagerContext);

/**
 * Registers an overlay for z-index stacking and the unsaved-changes guard.
 * Focus trapping, Escape routing and scroll locking stay in useOverlayDialog:
 * pass the returned `requestClose` as its `onClose`.
 */
export function useManagedModal({
    isOpen = true,
    onClose,
    isDirty = false,
    dirtyTitle,
    dirtyMessage,
    onBeforeClose,
}: Omit<ModalRegistration, 'id'> & { isOpen?: boolean }) {
    const id = useId();
    const manager = useModalManager();
    const registerModal = manager?.registerModal;
    const unregisterModal = manager?.unregisterModal;
    const updateModal = manager?.updateModal;
    const managerRequestClose = manager?.requestClose;

    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const onBeforeCloseRef = useRef(onBeforeClose);
    onBeforeCloseRef.current = onBeforeClose;

    const stableOnClose = useCallback(() => onCloseRef.current(), []);
    const stableOnBeforeClose = useCallback(
        (reason: ModalCloseReason) => (onBeforeCloseRef.current ? onBeforeCloseRef.current(reason) : true),
        []
    );

    useEffect(() => {
        if (!isOpen || !registerModal || !unregisterModal) return;
        registerModal({ id, onClose: stableOnClose, onBeforeClose: stableOnBeforeClose });
        return () => unregisterModal(id);
    }, [isOpen, id, registerModal, unregisterModal, stableOnClose, stableOnBeforeClose]);

    // Declared after registration so the first pass also records the guard metadata.
    useEffect(() => {
        if (!isOpen || !updateModal) return;
        updateModal(id, { isDirty, dirtyTitle, dirtyMessage });
    }, [isOpen, id, updateModal, isDirty, dirtyTitle, dirtyMessage]);

    const requestClose = useCallback((reason: ModalCloseReason = 'close-button') => {
        if (managerRequestClose) {
            managerRequestClose(id, reason);
            return;
        }
        if (stableOnBeforeClose(reason) === false) return;
        stableOnClose();
    }, [managerRequestClose, id, stableOnBeforeClose, stableOnClose]);

    return { modalId: id, requestClose, zIndex: manager ? manager.getZIndex(id) : undefined };
}

const DiscardDialog: React.FC<{
    pending: PendingDiscardState;
    zIndex: number;
    onKeepEditing: () => void;
}> = ({ pending, zIndex, onKeepEditing }) => {
    // Focus lands on the first button, which is the safe choice.
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen: true,
        onClose: onKeepEditing,
        ariaLabel: pending.title,
    });

    return (
        <div className="modal-overlay" style={{ zIndex }}>
            <div {...dialogProps} role="alertdialog" className="modal-panel max-w-sm">
                <div className="p-6 text-center">
                    <div className="mx-auto mb-4 w-12 h-12 rounded-full flex items-center justify-center bg-status-yellow-bg text-status-yellow-text">
                        <IconAlertTriangle className="h-6 w-6" />
                    </div>
                    <h2 className="text-lg font-bold text-text-primary mb-2">{pending.title}</h2>
                    <p className="text-text-secondary text-sm leading-relaxed mb-6">{pending.message}</p>
                    <div className="flex gap-3">
                        <button type="button" onClick={onKeepEditing} className="btn-secondary flex-1">
                            Keep Editing
                        </button>
                        <button type="button" onClick={pending.onConfirm} className="btn-danger flex-1">
                            Discard &amp; Close
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export const ModalManagerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [stack, setStack] = useState<InternalModalEntry[]>([]);
    const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardState | null>(null);

    const stackRef = useRef<InternalModalEntry[]>(stack);
    stackRef.current = stack;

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

    const discardZIndex = useMemo(() => {
        const maxZ = stack.length > 0 ? stack[stack.length - 1].zIndex : BASE_Z_INDEX;
        return maxZ + Z_STEP * 2;
    }, [stack]);

    const topModalId = useMemo<string | null>(() => {
        if (pendingDiscard) return DISCARD_MODAL_ID;
        return stack.length > 0 ? stack[stack.length - 1].id : null;
    }, [stack, pendingDiscard]);

    const value = useMemo<ModalManagerContextValue>(() => ({
        registerModal,
        unregisterModal,
        updateModal,
        getZIndex,
        requestClose,
        topModalId,
    }), [registerModal, unregisterModal, updateModal, getZIndex, requestClose, topModalId]);

    return (
        <ModalManagerContext.Provider value={value}>
            {children}
            {pendingDiscard && (
                <DiscardDialog
                    pending={pendingDiscard}
                    zIndex={discardZIndex}
                    onKeepEditing={() => setPendingDiscard(null)}
                />
            )}
        </ModalManagerContext.Provider>
    );
};
