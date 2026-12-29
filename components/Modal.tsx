import React, { useEffect, useId, useMemo, useRef, useCallback } from 'react';
import { IconX } from './icons.tsx';
import {
    ModalCloseReason,
    ModalInstanceContext,
    useModalClose,
    useModalManager,
} from '../context/ModalManagerContext.tsx';

type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'full';

const SIZE_CLASSES: Record<ModalSize, string> = {
    sm: 'max-w-sm',
    md: 'max-w-lg',
    lg: 'max-w-2xl',
    xl: 'max-w-4xl',
    full: 'max-w-[95vw] max-h-[95vh]',
};

const FOCUSABLE_SELECTOR = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

interface ModalProps {
    onClose: () => void;
    children: React.ReactNode;
    size?: ModalSize;
    ariaLabel?: string;
    showClose?: boolean;
    className?: string;
    overlayClassName?: string;
    closeOnBackdrop?: boolean;
    isDirty?: boolean;
    dirtyTitle?: string;
    dirtyMessage?: string;
    onBeforeClose?: (reason: ModalCloseReason) => boolean;
}

export const Modal: React.FC<ModalProps> = ({
    onClose,
    children,
    size = 'md',
    ariaLabel,
    showClose = false,
    className = '',
    overlayClassName = '',
    closeOnBackdrop = true,
    isDirty = false,
    dirtyTitle,
    dirtyMessage,
    onBeforeClose,
}) => {
    const panelRef = useRef<HTMLDivElement>(null);
    const modalId = useId();
    const manager = useModalManager();
    const registerModal = manager?.registerModal;
    const unregisterModal = manager?.unregisterModal;
    const updateModal = manager?.updateModal;
    const managerRequestClose = manager?.requestClose;
    const isTopModal = manager?.isTopModal;

    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const onBeforeCloseRef = useRef(onBeforeClose);
    onBeforeCloseRef.current = onBeforeClose;

    const stableOnClose = useCallback(() => onCloseRef.current(), []);
    const stableOnBeforeClose = useCallback(
        (reason: ModalCloseReason) => (onBeforeCloseRef.current ? onBeforeCloseRef.current(reason) : true),
        []
    );

    // Register with centralized ModalManager on mount, unregister on unmount
    useEffect(() => {
        if (!registerModal || !unregisterModal) return;
        registerModal({
            id: modalId,
            onClose: stableOnClose,
            isDirty,
            dirtyTitle,
            dirtyMessage,
            onBeforeClose: stableOnBeforeClose,
        });
        return () => {
            unregisterModal(modalId);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [registerModal, unregisterModal, modalId]);

    // Sync dirty/guard metadata without reordering stack
    useEffect(() => {
        if (!updateModal) return;
        updateModal(modalId, {
            onClose: stableOnClose,
            isDirty,
            dirtyTitle,
            dirtyMessage,
            onBeforeClose: stableOnBeforeClose,
        });
    }, [updateModal, modalId, stableOnClose, isDirty, dirtyTitle, dirtyMessage, stableOnBeforeClose]);

    const requestClose = useCallback((reason: ModalCloseReason = 'close-button') => {
        if (managerRequestClose) {
            managerRequestClose(modalId, reason);
            return;
        }
        if (onBeforeCloseRef.current && onBeforeCloseRef.current(reason) === false) return;
        onCloseRef.current();
    }, [managerRequestClose, modalId]);

    // Focus first focusable element on mount and restore previous focus on unmount
    useEffect(() => {
        const previouslyFocused = document.activeElement as HTMLElement | null;

        const panel = panelRef.current;
        if (panel) {
            const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
                .filter((el) => !el.hasAttribute('disabled'));
            (focusables.length > 0 ? focusables[0] : panel).focus();
        }

        return () => {
            if (previouslyFocused?.isConnected) {
                previouslyFocused.focus();
            }
        };
    }, []);

    // Trap Tab focus only when this modal is the topmost modal
    useEffect(() => {
        const handleTab = (e: KeyboardEvent) => {
            if (e.key !== 'Tab') return;
            if (isTopModal && !isTopModal(modalId)) return;
            const panel = panelRef.current;
            if (!panel) return;
            const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
                .filter((el) => !el.hasAttribute('disabled'));
            if (focusables.length === 0) {
                e.preventDefault();
                panel.focus();
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (e.shiftKey) {
                if (active === first || active === panel || !panel.contains(active)) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (active === last || !panel.contains(active)) {
                e.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', handleTab);
        return () => document.removeEventListener('keydown', handleTab);
    }, [isTopModal, modalId]);

    const hasManager = Boolean(registerModal);

    // Fallback Escape & body overflow when rendered outside ModalManagerProvider
    useEffect(() => {
        if (hasManager) return;
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') requestClose('escape');
        };
        document.addEventListener('keydown', handleKey);
        document.body.style.overflow = 'hidden';
        return () => {
            document.removeEventListener('keydown', handleKey);
            document.body.style.overflow = '';
        };
    }, [hasManager, requestClose]);

    const zIndex = manager ? manager.getZIndex(modalId) : undefined;
    const instanceValue = useMemo(() => ({ requestClose }), [requestClose]);

    return (
        <ModalInstanceContext.Provider value={instanceValue}>
            <div
                className={`modal-overlay ${overlayClassName}`}
                style={zIndex !== undefined ? { zIndex } : undefined}
                onClick={(e) => {
                    if (closeOnBackdrop && e.target === e.currentTarget) {
                        requestClose('backdrop');
                    }
                }}
                role="dialog"
                aria-modal="true"
                aria-label={ariaLabel}
            >
                <div
                    ref={panelRef}
                    tabIndex={-1}
                    className={`modal-panel ${SIZE_CLASSES[size]} ${className}`}
                >
                    {showClose && (
                        <button
                            type="button"
                            onClick={() => requestClose('close-button')}
                            className="absolute top-3 right-3 btn-icon z-10"
                            aria-label="Close"
                        >
                            <IconX className="h-5 w-5" />
                        </button>
                    )}
                    {children}
                </div>
            </div>
        </ModalInstanceContext.Provider>
    );
};

interface ModalHeaderProps {
    title: string;
    onClose?: () => void;
    subtitle?: string;
}

export const ModalHeader: React.FC<ModalHeaderProps & { className?: string }> = ({ title, onClose, subtitle, className = '' }) => {
    const modalInstance = useModalClose();
    const handleClose = () => {
        if (modalInstance) {
            modalInstance.requestClose('close-button');
        } else {
            onClose?.();
        }
    };
    return (
        <div className={`flex items-start justify-between gap-3 p-4 border-b border-border-color ${className}`}>
            <div>
                <h2 className="text-lg font-bold text-text-primary">{title}</h2>
                {subtitle && <p className="text-sm text-text-muted mt-0.5">{subtitle}</p>}
            </div>
            {onClose && (
                <button type="button" onClick={handleClose} className="btn-icon flex-shrink-0" aria-label="Close">
                    <IconX className="h-5 w-5" />
                </button>
            )}
        </div>
    );
};

export const ModalFooter: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
    <div className={`flex flex-wrap justify-between items-center gap-3 p-4 border-t border-border-color bg-bg-tertiary/50 rounded-b-xl ${className}`}>
        {children}
    </div>
);
