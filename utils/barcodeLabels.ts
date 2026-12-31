import type { InventoryItem, ProductType } from '../types.ts';

export type LabelLayoutPreset = 'thermal-50x25' | 'a4-3col';

export interface LabelDisplayOptions {
    showSpecs: boolean;
    showWarranty: boolean;
    showMrp: boolean;
}

export const DEFAULT_LABEL_DISPLAY_OPTIONS: LabelDisplayOptions = {
    showSpecs: true,
    showWarranty: true,
    showMrp: true,
};

export interface BarcodeLabelEntry {
    id: string;
    item: InventoryItem;
    productName: string;
    sku: string;
    code: string;
    specsText: string;
    warrantyText: string;
    copies: number;
}

export interface BuildBarcodePrintHtmlParams {
    entries: BarcodeLabelEntry[];
    barcodeDataUrls: Record<string, string>;
    preset: LabelLayoutPreset;
    currencySymbol: string;
    options?: Partial<LabelDisplayOptions>;
    title?: string;
}

export const MAX_COPIES_PER_ENTRY = 500;

export function resolveLabelSku(
    product: Pick<ProductType, 'barcode'> | null | undefined,
    item: Pick<InventoryItem, 'batchNumber' | 'id'>,
): string {
    return product?.barcode?.trim() || item.batchNumber?.trim() || item.id.trim();
}

export function resolveBarcodeValue(
    item: Pick<InventoryItem, 'serialNumber' | 'batchNumber' | 'id'>,
): string {
    return item.serialNumber?.trim() || item.batchNumber?.trim() || item.id.trim();
}

export function formatBatterySpecs(
    specifications?: ProductType['specifications'] | null,
): string {
    if (!specifications) return '';
    const parts = [
        specifications.capacity?.trim(),
        specifications.voltage?.trim(),
        specifications.technology?.trim(),
        specifications.cRating && specifications.cRating !== 'N/A'
            ? specifications.cRating.trim()
            : '',
    ].filter((part): part is string => Boolean(part));
    return parts.join(' · ');
}

export function formatWarrantySummary(
    product?: Pick<ProductType, 'defaultGuaranteeMonths' | 'defaultWarrantyMonths'> | null,
): string {
    if (!product) return '';
    const guarantee =
        typeof product.defaultGuaranteeMonths === 'number' &&
        Number.isFinite(product.defaultGuaranteeMonths)
            ? Math.max(0, Math.floor(product.defaultGuaranteeMonths))
            : 0;
    const warranty =
        typeof product.defaultWarrantyMonths === 'number' &&
        Number.isFinite(product.defaultWarrantyMonths)
            ? Math.max(0, Math.floor(product.defaultWarrantyMonths))
            : 0;

    if (guarantee > 0 && warranty > 0) {
        return `${guarantee}m Guarantee + ${warranty}m Warranty`;
    }
    if (guarantee > 0) {
        return `${guarantee}m Guarantee`;
    }
    if (warranty > 0) {
        return `${warranty}m Warranty`;
    }
    return '';
}

export function normalizeCopyCount(
    value: number,
    max: number = MAX_COPIES_PER_ENTRY,
): number {
    if (!Number.isFinite(value)) return 0;
    return Math.min(max, Math.max(0, Math.floor(value)));
}

export function buildBarcodeLabelEntry(
    item: InventoryItem,
    product?: ProductType | null,
): BarcodeLabelEntry {
    const productName = product
        ? `${product.brandName} ${product.name}`.trim() || 'Unknown'
        : 'Unknown';
    const stockCopies = item.stock > 0 ? normalizeCopyCount(item.stock) : 1;

    return {
        id: item.id,
        item,
        productName,
        sku: resolveLabelSku(product, item),
        code: resolveBarcodeValue(item),
        specsText: formatBatterySpecs(product?.specifications),
        warrantyText: formatWarrantySummary(product),
        copies: stockCopies > 0 ? stockCopies : 1,
    };
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function getPrintableLabelCount(entries: BarcodeLabelEntry[]): number {
    return entries.reduce((sum, entry) => {
        if (!entry.code.trim()) return sum;
        return sum + normalizeCopyCount(entry.copies);
    }, 0);
}

function getPresetCss(preset: LabelLayoutPreset): string {
    if (preset === 'thermal-50x25') {
        return `
            @page { size: 50mm 25mm; margin: 0; }
            * { box-sizing: border-box; }
            body { font-family: sans-serif; margin: 0; padding: 0; background: #fff; color: #000; }
            .label-container { display: block; margin: 0; padding: 0; }
            .label {
                width: 50mm;
                height: 25mm;
                padding: 1.2mm 1.8mm;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: space-between;
                text-align: center;
                overflow: hidden;
                page-break-after: always;
                break-after: page;
                page-break-inside: avoid;
                break-inside: avoid;
            }
            .label:last-child { page-break-after: auto; break-after: auto; }
            .product-name { font-size: 7.5px; font-weight: 700; line-height: 1.1; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .sku { font-size: 6px; color: #333; line-height: 1.1; }
            .specs { font-size: 6px; color: #222; line-height: 1.1; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .warranty { font-size: 5.5px; color: #333; line-height: 1.1; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .price { font-size: 7.5px; font-weight: 700; line-height: 1.1; }
            img { max-width: 46mm; max-height: 10.5mm; width: auto; height: auto; display: block; }
        `;
    }

    return `
        @page { size: A4 portrait; margin: 8mm; }
        * { box-sizing: border-box; }
        body { font-family: sans-serif; margin: 0; background: #fff; color: #000; }
        .label-container { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; padding: 8px; }
        .label {
            border: 1px dashed #ccc;
            padding: 8px;
            text-align: center;
            page-break-inside: avoid;
            break-inside: avoid;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: space-between;
            gap: 2px;
        }
        .product-name { font-size: 11px; font-weight: 700; line-height: 1.2; }
        .sku { font-size: 9px; color: #555; }
        .specs { font-size: 9px; color: #333; }
        .warranty { font-size: 8.5px; color: #444; }
        .price { font-size: 12px; font-weight: 700; margin-top: 2px; }
        img { max-width: 100%; height: auto; display: block; margin: 2px auto; }
        @media print { .label { border: none; } }
    `;
}

export function buildBarcodePrintHtml({
    entries,
    barcodeDataUrls,
    preset,
    currencySymbol,
    options,
    title = 'Print Labels',
}: BuildBarcodePrintHtmlParams): string {
    const resolvedOptions: LabelDisplayOptions = {
        ...DEFAULT_LABEL_DISPLAY_OPTIONS,
        ...options,
    };
    const safeTitle = escapeHtml(title);
    const safeCurrency = escapeHtml(currencySymbol || '₹');
    const labels: string[] = [];

    for (const entry of entries) {
        const code = entry.code.trim();
        const copies = normalizeCopyCount(entry.copies);
        if (!code || copies <= 0) continue;

        const dataUrl = barcodeDataUrls[code];
        if (!dataUrl) continue;

        const safeName = escapeHtml(entry.productName);
        const safeSku = escapeHtml(entry.sku);
        const safeCode = escapeHtml(code);
        const safeDataUrl = escapeHtml(dataUrl);
        const safeSpecs = resolvedOptions.showSpecs && entry.specsText.trim()
            ? `<div class="specs">${escapeHtml(entry.specsText.trim())}</div>`
            : '';
        const safeWarranty = resolvedOptions.showWarranty && entry.warrantyText.trim()
            ? `<div class="warranty">${escapeHtml(entry.warrantyText.trim())}</div>`
            : '';
        const safePrice = resolvedOptions.showMrp
            ? `<div class="price">MRP: ${safeCurrency}${entry.item.mrp.toLocaleString('en-IN')}</div>`
            : '';

        const labelHtml = `
            <div class="label">
                <div class="product-name">${safeName}</div>
                <div class="sku">SKU: ${safeSku}</div>
                ${safeSpecs}
                <img src="${safeDataUrl}" alt="Barcode ${safeCode}" />
                ${safeWarranty}
                ${safePrice}
            </div>`;

        for (let i = 0; i < copies; i++) {
            labels.push(labelHtml);
        }
    }

    return `<!DOCTYPE html><html><head><meta charset="utf-8" /><title>${safeTitle}</title><style>${getPresetCss(preset)}</style></head><body><div class="label-container">${labels.join('')}</div></body></html>`;
}
