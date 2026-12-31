import { useEffect, useRef } from 'react';

export const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const overlayStack: symbol[] = [];
let scrollLockCount = 0;
let previousBodyOverflow = '';

export function isTopOverlay(id: symbol): boolean {
    return overlayStack.length > 0 && overlayStack[overlayStack.length - 1] === id;
}

export function pushOverlay(id: symbol): void {
    const existingIdx = overlayStack.indexOf(id);
    if (existingIdx !== -1) {
        overlayStack.splice(existingIdx, 1);
    }
    overlayStack.push(id);
}

export function removeOverlay(id: symbol): void {
    const idx = overlayStack.indexOf(id);
    if (idx !== -1) {
        overlayStack.splice(idx, 1);
    }
}

export function getOverlayStackSize(): number {
    return overlayStack.length;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
        if (el.hasAttribute('disabled')) return false;
        if (el.getAttribute('aria-hidden') === 'true') return false;
        if (el.closest('[inert]')) return false;
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
        }
        return true;
    });
}

export interface UseOverlayDialogOptions {
    isOpen: boolean;
    onClose: () => void;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    lockScroll?: boolean;
    restoreFocus?: boolean;
    closeOnEscape?: boolean;
}

export function useOverlayDialog<T extends HTMLElement = HTMLDivElement>({
    isOpen,
    onClose,
    ariaLabel,
    ariaLabelledBy,
    lockScroll = true,
    restoreFocus = true,
    closeOnEscape = true,
}: UseOverlayDialogOptions) {
    const panelRef = useRef<T>(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!isOpen) return;

        const overlayId = Symbol('overlay-dialog');
        pushOverlay(overlayId);

        const previouslyFocused = document.activeElement as HTMLElement | null;

        const panel = panelRef.current;
        if (panel && !panel.contains(document.activeElement)) {
            const focusables = getFocusableElements(panel);
            (focusables.length > 0 ? focusables[0] : panel).focus();
        }

        if (lockScroll) {
            if (scrollLockCount === 0) {
                previousBodyOverflow = document.body.style.overflow;
                document.body.style.overflow = 'hidden';
            }
            scrollLockCount += 1;
        }

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || !isTopOverlay(overlayId)) return;

            if (e.key === 'Escape' && closeOnEscape) {
                e.preventDefault();
                onCloseRef.current();
                return;
            }

            if (e.key !== 'Tab') return;
            const currentPanel = panelRef.current;
            if (!currentPanel) return;

            const focusables = getFocusableElements(currentPanel);
            if (focusables.length === 0) {
                e.preventDefault();
                currentPanel.focus();
                return;
            }

            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;

            if (e.shiftKey) {
                if (active === first || active === currentPanel || !currentPanel.contains(active)) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (active === last || !currentPanel.contains(active)) {
                e.preventDefault();
                first.focus();
            }
        };

        document.addEventListener('keydown', handleKeyDown);

        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            removeOverlay(overlayId);

            if (lockScroll) {
                scrollLockCount = Math.max(0, scrollLockCount - 1);
                if (scrollLockCount === 0) {
                    document.body.style.overflow = previousBodyOverflow;
                }
            }

            if (restoreFocus && previouslyFocused?.isConnected) {
                previouslyFocused.focus();
            }
        };
    }, [isOpen, lockScroll, restoreFocus, closeOnEscape]);

    const dialogProps = isOpen
        ? {
              ref: panelRef,
              role: 'dialog' as const,
              'aria-modal': true as const,
              'aria-label': ariaLabel,
              'aria-labelledby': ariaLabelledBy,
              tabIndex: -1,
          }
        : {
              ref: panelRef,
          };

    return { panelRef, dialogProps };
}
