import { BarcodeWedgeBuffer, WedgeBufferOptions } from './barcodeWedgeBuffer.ts';

export interface ScanConsumer {
    id: string;
    /**
     * ID of the modal containing this consumer, or null if mounted on a page
     * outside any modal. Only consumers matching the current `topModalId` are
     * eligible to receive scan events.
     */
    ownerModalId: string | null;
    onScan: (code: string) => void;
}

export interface EditableElementLike {
    tagName?: string;
    type?: string;
    value?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    dispatchEvent?: (event: Event) => boolean;
}

export interface KeyboardEventLike {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    repeat?: boolean;
    defaultPrevented?: boolean;
    target: EventTarget | EditableElementLike | null;
    preventDefault: () => void;
    stopPropagation?: () => void;
}

const RESTORABLE_INPUT_TYPES = new Set(['', 'text', 'search', 'tel', 'url', 'email', 'password']);
const IGNORED_MODIFIER_KEYS = new Set(['Shift', 'CapsLock', 'NumLock', 'ScrollLock', 'Dead', 'Process']);

function asEditable(target: EventTarget | EditableElementLike | null): EditableElementLike | null {
    if (!target || typeof target !== 'object') return null;
    return target as EditableElementLike;
}

function isDedicatedScanInput(target: EventTarget | EditableElementLike | null): boolean {
    const el = asEditable(target);
    return el?.getAttribute?.('data-scan-input') === 'true';
}

function isRestorableTextInput(target: EventTarget | EditableElementLike | null): boolean {
    const el = asEditable(target);
    if (!el || typeof el.tagName !== 'string') return false;
    const tag = el.tagName.toUpperCase();
    if (tag === 'TEXTAREA') return typeof el.value === 'string';
    if (tag === 'INPUT') {
        const inputType = (el.type ?? 'text').toLowerCase();
        return RESTORABLE_INPUT_TYPES.has(inputType) && typeof el.value === 'string';
    }
    return false;
}

function readTextInputValue(target: EventTarget | EditableElementLike | null): string | null {
    if (!isRestorableTextInput(target)) return null;
    const el = asEditable(target);
    return typeof el?.value === 'string' ? el.value : null;
}

function restoreTextInputValue(target: EventTarget | EditableElementLike | null, value: string): void {
    const el = asEditable(target);
    if (!el || !isRestorableTextInput(target)) return;

    if (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) {
            setter.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
    } else if (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) {
            setter.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
    }

    el.value = value;
}

/**
 * Centralized capture-phase HID barcode scan dispatcher with a LIFO consumer
 * stack and automatic modal-based suspension.
 *
 * Pure TypeScript so consumer precedence, modal pausing, burst expiry, Tab/Enter
 * termination, and input-value restoration are directly unit-testable.
 */
export class ScanDispatcher {
    private consumers: ScanConsumer[] = [];
    private topModalId: string | null = null;
    private readonly buffer: BarcodeWedgeBuffer;
    private burstTarget: EventTarget | EditableElementLike | null = null;
    private burstStartValue: string | null = null;

    constructor(
        options: WedgeBufferOptions = {},
        now: () => number = () => Date.now(),
    ) {
        this.buffer = new BarcodeWedgeBuffer(options, now);
    }

    register(consumer: ScanConsumer): () => void {
        this.consumers = [...this.consumers.filter(c => c.id !== consumer.id), consumer];
        return () => this.unregister(consumer.id);
    }

    unregister(id: string): void {
        const next = this.consumers.filter(c => c.id !== id);
        if (next.length !== this.consumers.length) {
            this.consumers = next;
            this.reset();
        }
    }

    setTopModalId(modalId: string | null): void {
        if (this.topModalId !== modalId) {
            this.topModalId = modalId;
            this.reset();
        }
    }

    getTopModalId(): string | null {
        return this.topModalId;
    }

    getActiveConsumer(): ScanConsumer | null {
        for (let i = this.consumers.length - 1; i >= 0; i -= 1) {
            const candidate = this.consumers[i];
            if (candidate.ownerModalId === this.topModalId) {
                return candidate;
            }
        }
        return null;
    }

    getStackSize(): number {
        return this.consumers.length;
    }

    reset(): void {
        this.buffer.reset();
        this.burstTarget = null;
        this.burstStartValue = null;
    }

    /**
     * Capture-phase keydown handler. Returns true when a completed scan burst
     * was intercepted and dispatched to the active consumer.
     */
    handleKeyDown(e: KeyboardEventLike): boolean {
        if (e.defaultPrevented) return false;

        const consumer = this.getActiveConsumer();
        if (!consumer) {
            this.reset();
            return false;
        }

        // Dedicated scan inputs handle Enter/Tab submission directly so we never
        // double-handle or strip their input.
        if (isDedicatedScanInput(e.target)) {
            this.reset();
            return false;
        }

        if (e.ctrlKey || e.metaKey || e.altKey) {
            this.reset();
            return false;
        }

        if (e.target !== this.burstTarget) {
            this.buffer.reset();
            this.burstTarget = e.target;
            this.burstStartValue = readTextInputValue(e.target);
        }

        if (e.key === 'Enter' || e.key === 'Tab') {
            if (this.buffer.willEmitOnTerminator(e.key)) {
                const code = this.buffer.handleKey(e.key);
                if (code) {
                    e.preventDefault();
                    e.stopPropagation?.();

                    if (isRestorableTextInput(e.target) && this.burstStartValue !== null) {
                        restoreTextInputValue(e.target, this.burstStartValue);
                    }
                    this.burstStartValue = readTextInputValue(e.target);

                    consumer.onScan(code);
                    return true;
                }
            }
            this.reset();
            return false;
        }

        if (IGNORED_MODIFIER_KEYS.has(e.key)) {
            return false;
        }

        if (e.key.length === 1) {
            if (!this.buffer.hasActiveBurst()) {
                this.burstTarget = e.target;
                this.burstStartValue = readTextInputValue(e.target);
            }
            this.buffer.handleKey(e.key);
            return false;
        }

        // Editing or navigation keys (Backspace, Delete, Escape, Arrow*, etc.)
        // indicate human interaction rather than a hardware scan burst.
        this.reset();
        return false;
    }
}
