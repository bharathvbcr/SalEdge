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
 * Generates an offline PNG data URL for a UPI payment QR code using the
 * local `qrcode` package (lazy-loaded to match MobileConnectPanel).
 */
export async function generateUpiQrDataUrl(
    params: UpiQrParams & { width?: number }
): Promise<string> {
    const uri = formatUpiPayUri(params);
    const QRCode = await import('qrcode');
    return QRCode.toDataURL(uri, {
        width: params.width ?? 180,
        margin: 1,
        color: { dark: '#1e293b', light: '#ffffff' },
    });
}
