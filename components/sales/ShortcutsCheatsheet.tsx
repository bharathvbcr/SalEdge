import React, { useCallback, useState } from 'react';
import { SALES_SHORTCUTS } from '../../utils/shortcuts.ts';
import { useOverlayDialog } from '../../hooks/useOverlayDialog.ts';

export const ShortcutsCheatsheet: React.FC = () => {
    const [open, setOpen] = useState(false);
    const closeSheet = useCallback(() => setOpen(false), []);
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen: open,
        onClose: closeSheet,
        ariaLabel: 'Keyboard shortcuts',
        lockScroll: false,
    });

    return (
        <div className="relative">
            <button
                type="button"
                onClick={() => setOpen(o => !o)}
                className="btn-icon text-text-muted hover:text-text-primary"
                title="Keyboard shortcuts"
                aria-label="Keyboard shortcuts"
                aria-expanded={open}
                aria-haspopup="dialog"
            >
                ?
            </button>
            {open && (
                <>
                    <div aria-hidden="true" className="fixed inset-0 z-40" onClick={closeSheet} />
                    <div
                        {...dialogProps}
                        className="absolute bottom-full right-0 mb-2 z-50 w-56 bg-bg-secondary border border-border-color rounded-lg shadow-xl p-3 text-sm"
                    >
                        <p className="font-bold text-text-primary mb-2">Keyboard Shortcuts</p>
                        <ul className="space-y-1">
                            {SALES_SHORTCUTS.map(s => (
                                <li key={s.keys} className="flex justify-between gap-2 text-text-secondary">
                                    <kbd className="font-mono text-xs bg-bg-tertiary px-1.5 py-0.5 rounded">{s.keys}</kbd>
                                    <span className="text-xs">{s.description}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </>
            )}
        </div>
    );
};
