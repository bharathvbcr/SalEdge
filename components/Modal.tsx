import React, { useMemo } from 'react';
import { IconX } from './icons.tsx';
import { useOverlayDialog } from '../hooks/useOverlayDialog.ts';
import {
    ModalCloseReason,
    ModalInstanceContext,
    useManagedModal,
    useModalClose,
} from '../context/ModalManagerContext.tsx';

type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'full';

const SIZE_CLASSES: Record<ModalSize, string> = {
    sm: 'max-w-sm',
    md: 'max-w-lg',
    lg: 'max-w-2xl',
    xl: 'max-w-4xl',
    full: 'max-w-[95vw] max-h-[95vh]',
};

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
    onDiscard?: () => void;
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
    onDiscard,
}) => {
    const { requestClose, zIndex } = useManagedModal({
        onClose,
        isDirty,
        dirtyTitle,
        dirtyMessage,
        onBeforeClose,
        onDiscard,
    });
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen: true,
        onClose: () => requestClose('escape'),
        ariaLabel,
        lockScroll: true,
    });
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
            >
                <div
                    {...dialogProps}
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

/** Close/Cancel button that goes through the enclosing Modal's unsaved-changes guard. */
export const ModalCloseButton: React.FC<{
    onFallbackClose: () => void;
    className?: string;
    ariaLabel?: string;
    children?: React.ReactNode;
}> = ({ onFallbackClose, className = 'btn-secondary', ariaLabel, children = 'Cancel' }) => {
    const modalInstance = useModalClose();
    return (
        <button
            type="button"
            onClick={() => (modalInstance ? modalInstance.requestClose('close-button') : onFallbackClose())}
            className={className}
            aria-label={ariaLabel}
        >
            {children}
        </button>
    );
};

export const ModalFooter: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
    <div className={`flex flex-wrap justify-between items-center gap-3 p-4 border-t border-border-color bg-bg-tertiary/50 rounded-b-xl ${className}`}>
        {children}
    </div>
);
