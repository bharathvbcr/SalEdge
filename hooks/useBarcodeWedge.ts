import { useEffect, useId, useRef } from 'react';
import { useScanDispatcher } from '../context/ScanDispatcherContext.tsx';
import { useModalClose } from '../context/ModalManagerContext.tsx';
import { ScanDispatcher } from '../utils/scanDispatcher.ts';

/**
 * Subscribes a screen or modal to hardware HID barcode scans via the shared
 * capture-phase ScanDispatcher (falling back to a local capture-phase
 * dispatcher when rendered outside ScanDispatcherProvider).
 */
export function useBarcodeWedge(enabled: boolean, onScan: (code: string) => void) {
    const sharedDispatcher = useScanDispatcher();
    const modalInstance = useModalClose();
    const ownerModalId = modalInstance?.modalId ?? null;
    const consumerId = useId();

    const onScanRef = useRef(onScan);
    onScanRef.current = onScan;

    useEffect(() => {
        if (!enabled) return;

        if (sharedDispatcher) {
            return sharedDispatcher.register({
                id: consumerId,
                ownerModalId,
                onScan: (code) => onScanRef.current(code),
            });
        }

        const localDispatcher = new ScanDispatcher();
        const unregister = localDispatcher.register({
            id: consumerId,
            ownerModalId: null,
            onScan: (code) => onScanRef.current(code),
        });

        const handleKeyDown = (e: KeyboardEvent) => {
            localDispatcher.handleKeyDown(e);
        };
        const handleBlur = () => {
            localDispatcher.reset();
        };

        window.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('blur', handleBlur);
        return () => {
            window.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('blur', handleBlur);
            unregister();
            localDispatcher.reset();
        };
    }, [enabled, sharedDispatcher, consumerId, ownerModalId]);
}
