import React, { useState } from 'react';
import { BarcodeScanner } from './BarcodeScanner.tsx';
import { FormField, FormInput } from './FormField.tsx';
import { Modal, ModalHeader } from './Modal.tsx';

interface MobileScanModalProps {
    onScan: (code: string) => void;
    onClose: () => void;
    title?: string;
}

export const MobileScanModal: React.FC<MobileScanModalProps> = ({ onScan, onClose, title = 'Scan Barcode' }) => {
    const [manualCode, setManualCode] = useState('');
    const [manualError, setManualError] = useState<string | undefined>(undefined);

    const handleManualSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = manualCode.trim();
        if (!trimmed) {
            setManualError('Enter a serial number or barcode.');
            return;
        }
        setManualError(undefined);
        setManualCode('');
        onScan(trimmed);
    };

    return (
        <Modal
            onClose={onClose}
            size="full"
            className="max-w-none w-full max-h-none h-[100dvh] rounded-none border-0"
            overlayClassName="!z-[60] !p-0 !items-stretch !justify-stretch"
            closeOnBackdrop={false}
            ariaLabel={title}
            isDirty={manualCode.trim().length > 0}
            dirtyTitle="Discard Entered Serial?"
            dirtyMessage="You have typed a serial or barcode that has not been submitted yet. Closing will discard it."
        >
            <ModalHeader title={title} onClose={onClose} className="flex-shrink-0" />
            <div className="flex-1 p-4 flex flex-col gap-4 overflow-y-auto max-w-xl w-full mx-auto">
                <BarcodeScanner onScan={onScan} onClose={onClose} className="flex-shrink-0" />
                <p className="text-center text-sm text-text-muted">
                    Point camera at barcode or serial label, or enter the code manually below.
                </p>
                <form
                    onSubmit={handleManualSubmit}
                    noValidate
                    className="bg-bg-secondary border border-border-color rounded-xl p-4 space-y-3"
                >
                    <FormField
                        label="Manual Serial or Barcode"
                        error={manualError}
                        hint="Use this if camera access is blocked or the label is damaged."
                        required
                    >
                        <FormInput
                            type="text"
                            value={manualCode}
                            onChange={e => {
                                setManualCode(e.target.value);
                                if (manualError) setManualError(undefined);
                            }}
                            placeholder="Type or paste serial / barcode..."
                            className="form-input font-mono"
                            autoComplete="off"
                        />
                    </FormField>
                    <button type="submit" className="btn-primary w-full py-2.5">
                        Use Serial
                    </button>
                </form>
            </div>
        </Modal>
    );
};
