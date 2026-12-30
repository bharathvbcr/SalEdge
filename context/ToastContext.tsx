import React, { createContext, useContext, useState, useCallback, useMemo, useRef, ReactNode } from 'react';

type ToastType = 'success' | 'error' | 'info' | 'warning';

export interface ToastAction {
    label: string;
    onClick: () => void;
}

export interface ToastOptions {
    action?: ToastAction;
    durationMs?: number;
}

export interface ToastMessage {
    id: number;
    message: string;
    type: ToastType;
    action?: ToastAction;
    durationMs?: number;
}

interface ToastContextType {
    toasts: ToastMessage[];
    addToast: (message: string, type: ToastType, options?: ToastOptions) => void;
    removeToast: (id: number) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export const ToastProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [toasts, setToasts] = useState<ToastMessage[]>([]);
    const nextIdRef = useRef(1);

    const addToast = useCallback((message: string, type: ToastType, options?: ToastOptions) => {
        const id = Date.now() * 1000 + (nextIdRef.current++ % 1000);
        setToasts(prevToasts => [
            ...prevToasts,
            {
                id,
                message,
                type,
                action: options?.action,
                durationMs: options?.durationMs ?? 5000,
            },
        ]);
    }, []);

    const removeToast = useCallback((id: number) => {
        setToasts(prevToasts => prevToasts.filter(toast => toast.id !== id));
    }, []);

    // Memoized so a transient toast does not re-render every context consumer
    // in the tree (AppDataProvider consumes useToast for save-failure toasts).
    const contextValue = useMemo(() => ({
        toasts,
        addToast,
        removeToast,
    }), [toasts, addToast, removeToast]);

    return (
        <ToastContext.Provider value={contextValue}>
            {children}
        </ToastContext.Provider>
    );
};

export const useToast = () => {
    const context = useContext(ToastContext);
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider');
    }
    return context;
};
