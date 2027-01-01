/**
 * Pure keystroke-buffer for USB/Bluetooth barcode wedges (keyboard-wedge mode).
 *
 * Extracted from the React hook so the timing behaviour is unit-testable.
 * A wedge types characters in rapid bursts terminated by Enter; human typing
 * is slower and rarely ends with an immediate Enter after 3+ chars.
 */
export interface WedgeBufferOptions {
    /** Max ms between characters to count as the same scan burst. */
    gapMs?: number;
    /** Minimum emitted code length. */
    minLength?: number;
    /** Safety valve: wedges never type essays — reset beyond this. */
    maxBufferLength?: number;
}

export const WEDGE_DEFAULTS = {
    // 50ms fragmented scanners configured with per-char delay; 90ms still
    // rejects fast human typing bursts while tolerating "interstrobe delay".
    gapMs: 90,
    minLength: 3,
    maxBufferLength: 64,
} as const;

export class BarcodeWedgeBuffer {
    private buffer = '';
    private lastKeyTime = 0;

    constructor(
        private options: WedgeBufferOptions = {},
        private readonly now: () => number = () => Date.now(),
    ) { }

    reset(): void {
        this.buffer = '';
        this.lastKeyTime = 0;
    }

    private getResolvedOptions() {
        return { ...WEDGE_DEFAULTS, ...this.options };
    }

    private expireIfStale(timestamp: number, gapMs: number): void {
        if (this.buffer.length > 0 && timestamp - this.lastKeyTime > gapMs) {
            this.buffer = '';
        }
    }

    /** True when the buffer currently holds unexpired keystrokes from an active burst. */
    hasActiveBurst(): boolean {
        const { gapMs } = this.getResolvedOptions();
        this.expireIfStale(this.now(), gapMs);
        return this.buffer.length > 0;
    }

    /**
     * Feed one keydown key. Returns a scanned code when Enter or Tab completes a
     * valid unexpired burst; null otherwise.
     */
    handleKey(key: string): string | null {
        const { gapMs, minLength, maxBufferLength } = this.getResolvedOptions();
        const timestamp = this.now();

        this.expireIfStale(timestamp, gapMs);

        if (key === 'Enter' || key === 'Tab') {
            const code = this.buffer.trim();
            this.buffer = '';
            return code.length >= minLength ? code : null;
        }

        this.lastKeyTime = timestamp;

        this.buffer += key;
        if (this.buffer.length > maxBufferLength) {
            this.buffer = '';
        }
        return null;
    }

    /** True when Enter or Tab should be suppressed because an unexpired scan burst is ready. */
    willEmitOnTerminator(key: string): boolean {
        if (key !== 'Enter' && key !== 'Tab') return false;
        const { gapMs, minLength } = this.getResolvedOptions();
        this.expireIfStale(this.now(), gapMs);
        return this.buffer.trim().length >= minLength;
    }

    /** True when Enter should be suppressed (a scan is being completed). */
    willEmitOnEnter(): boolean {
        return this.willEmitOnTerminator('Enter');
    }
}
