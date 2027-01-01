import React, { createContext, useContext, useEffect, useId, useMemo, useRef } from 'react';
import { useModalClose, useModalManager } from './ModalManagerContext.tsx';
import { ScanDispatcher } from '../utils/scanDispatcher.ts';

const ScanDispatcherContext = createContext<ScanDispatcher | null>(null);

export const ScanDispatcherProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const modalManager = useModalManager();
    const topModalId = modalManager?.topModalId ?? null;
    const dispatcher = useMemo(() => new ScanDispatcher(), []);

    useEffect(() => {
        dispatcher.setTopModalId(topModalId);
    }, [dispatcher, topModalId]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            dispatcher.handleKeyDown(e);
        };
        const handleBlur = () => {
            dispatcher.reset();
        };

        window.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('blur', handleBlur);
        return () => {
            window.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('blur', handleBlur);
            dispatcher.reset();
        };
    }, [dispatcher]);

    return (
        <ScanDispatcherContext.Provider value={dispatcher}>
            {children}
        </ScanDispatcherContext.Provider>
    );
};

export function useScanDispatcher(): ScanDispatcher | null {
    return useContext(ScanDispatcherContext);
}

/**
 * Registers the current view/modal as a scan consumer on the centralized
 * capture-phase ScanDispatcher stack. Automatically binds to the enclosing
 * Modal's ID (or null for page-level consumers) so any modal mounted above it
 * pauses scan delivery without manual flag wiring.
 */
export function useScanConsumer(enabled: boolean, onScan: (code: string) => void): void {
    const dispatcher = useScanDispatcher();
    const modalInstance = useModalClose();
    const ownerModalId = modalInstance?.modalId ?? null;
    const consumerId = useId();

    const onScanRef = useRef(onScan);
    onScanRef.current = onScan;

    useEffect(() => {
        if (!enabled || !dispatcher) return;
        return dispatcher.register({
            id: consumerId,
            ownerModalId,
            onScan: (code) => onScanRef.current(code),
        });
    }, [enabled, dispatcher, consumerId, ownerModalId]);
}
