export interface UpiQrParams {
    upiId: string;
    payeeName: string;
    amount: number;
    note?: string;
}

/**
 * Formats a standard NPCI `upi://pay` URI for Indian UPI apps.
 */
export function formatUpiPayUri({ upiId, payeeName, amount, note }: UpiQrParams): string {
    const pa = encodeURIComponent(upiId.trim()).replace(/%40/g, '@');
    const pn = encodeURIComponent(payeeName.trim());
    const am = Math.max(0, amount).toFixed(2);
    const params = [`pa=${pa}`, `pn=${pn}`, `am=${am}`, 'cu=INR'];
    const trimmedNote = note?.trim();
    if (trimmedNote) {
        params.push(`tn=${encodeURIComponent(trimmedNote)}`);
    }
    return `upi://pay?${params.join('&')}`;
}

/**
 * Builds the `upi://pay` link for an amount still owed, or `''` when there is
 * nothing to collect (quotation, no UPI ID, non-positive or invalid amount).
 */
export function buildUpiPayLink({ upiId, payeeName, amount, note, isQuotation }: Omit<UpiQrParams, 'upiId'> & {
    upiId?: string | null;
    isQuotation?: boolean;
}): string {
    if (isQuotation || !upiId?.trim() || !Number.isFinite(amount) || amount <= 0) return '';
    return formatUpiPayUri({ upiId, payeeName: payeeName.trim() || 'Merchant', amount, note });
}

/**
 * Generates an offline PNG data URL for a UPI payment QR code using the
 * local `qrcode` package (lazy-loaded to match MobileConnectPanel).
 */
export async function generateUpiQrDataUrl(
    params: (UpiQrParams | { uri: string }) & { width?: number }
): Promise<string> {
    const uri = 'uri' in params ? params.uri : formatUpiPayUri(params);
    const QRCode = await import('qrcode');
    return QRCode.toDataURL(uri, {
        width: params.width ?? 180,
        margin: 1,
        color: { dark: '#1e293b', light: '#ffffff' },
    });
}
