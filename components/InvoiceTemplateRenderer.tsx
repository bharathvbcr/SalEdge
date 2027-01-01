import React, { useEffect, useMemo, useState } from 'react';
import { Firm, InvoicePaperSize, InvoiceTemplateConfig } from '../types.ts';
import {
    buildInvoiceUpiLink,
    formatCancellationNote,
    hasBankDetails,
    hasDistinctShippingAddress,
    hasTransportDetails,
    InvoiceDocumentData,
    PAPER_SIZE_META,
    resolveEffectiveTheme,
    resolveInvoiceTemplate,
    supportsGstCopyLabels,
} from '../utils/invoiceTemplate.ts';
import { generateUpiQrDataUrl } from '../utils/upiQr.ts';

export interface InvoiceTemplateRendererProps {
    document: InvoiceDocumentData;
    firm: Firm;
    template?: InvoiceTemplateConfig;
    paperSizeOverride?: InvoicePaperSize;
    showInternalProfit?: boolean;
    id?: string;
    className?: string;
}

const DEFAULT_TERMS = [
    '1. Goods once sold will not be taken back.',
    '2. Warranty as per manufacturer policy only. Physical damage not covered.',
    '3. Subject to local jurisdiction.',
].join('\n');

export const InvoiceTemplateRenderer: React.FC<InvoiceTemplateRendererProps> = ({
    document: doc,
    firm,
    template: templateProp,
    paperSizeOverride,
    showInternalProfit = false,
    id = 'receipt-content',
    className = '',
}) => {
    const template = useMemo(
        () => resolveInvoiceTemplate(templateProp ?? firm.invoiceTemplate),
        [templateProp, firm.invoiceTemplate]
    );
    const paperSize = paperSizeOverride ?? template.paperSize;
    const paperMeta = PAPER_SIZE_META[paperSize];
    const effectiveTheme = resolveEffectiveTheme(template.theme, paperSize);
    const fields = template.fields;
    const currency = firm.financials.currencySymbol || '₹';

    const upiUri = useMemo(() => {
        return fields.showUpiQr ? buildInvoiceUpiLink(doc, firm) : '';
    }, [fields.showUpiQr, doc, firm]);

    const [upiQrDataUrl, setUpiQrDataUrl] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        if (!upiUri) {
            setUpiQrDataUrl(null);
            return;
        }
        generateUpiQrDataUrl({ uri: upiUri })
            .then(url => {
                if (!cancelled) setUpiQrDataUrl(url);
            })
            .catch(() => {
                if (!cancelled) setUpiQrDataUrl(null);
            });
        return () => {
            cancelled = true;
        };
    }, [upiUri]);

    const showBankBlock = fields.showBankDetails && hasBankDetails(template.bankDetails);
    const showVehicleBlock = fields.showVehicleDetails && Boolean(
        doc.vehicleNumber || doc.vehicleModel || doc.saleCategory || doc.vehicleSummary
    );
    const showShippingBlock = fields.showShippingDetails && hasDistinctShippingAddress(doc.billingAddress, doc.shippingAddress);
    const showTransportBlock = fields.showTransportDetails && hasTransportDetails(doc);
    const showCopyBadge = fields.showCopyLabel && supportsGstCopyLabels(doc, paperSize) && Boolean(doc.copyLabel);
    const formattedDate = useMemo(() => {
        const parsed = new Date(doc.date);
        return Number.isNaN(parsed.getTime()) ? doc.date : parsed.toLocaleString('en-IN');
    }, [doc.date]);

    const termsText = firm.shopDetails.invoiceTerms?.trim() || DEFAULT_TERMS;

    const cancelledStamp = doc.cancellation && (
        <div className="relative z-10 my-2 p-2 border-2 border-red-600 text-red-700 text-center">
            <div className="font-black uppercase tracking-[0.25em]">Cancelled</div>
            <div className="text-[0.85em] font-medium">{formatCancellationNote(doc.cancellation)}</div>
        </div>
    );

    // ── Thermal 58mm & 80mm Layout ──
    if (effectiveTheme === 'thermal-58mm' || effectiveTheme === 'thermal-80mm') {
        const is58 = effectiveTheme === 'thermal-58mm';
        return (
            <div
                id={id}
                data-paper-size={paperSize}
                data-theme={effectiveTheme}
                className={`bg-white text-black mx-auto border border-gray-200 print:border-0 print-paper-${paperSize} ${
                    is58 ? 'text-[10px] leading-tight p-2.5' : 'text-[11px] leading-snug p-3.5'
                } ${className}`}
                style={{ maxWidth: `${paperMeta.previewMaxWidthPx}px`, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace' }}
            >
                {/* Header */}
                <div className="text-center border-b border-dashed border-gray-500 pb-2 mb-2">
                    {fields.showLogo && firm.shopDetails.logo && (
                        <img
                            src={firm.shopDetails.logo}
                            alt="Shop Logo"
                            className={`${is58 ? 'h-8' : 'h-10'} w-auto object-contain mx-auto mb-1`}
                        />
                    )}
                    <div className={`${is58 ? 'text-xs' : 'text-sm'} font-bold uppercase tracking-tight`}>
                        {firm.shopDetails.name}
                    </div>
                    {firm.shopDetails.address && (
                        <div className="text-[9px] text-gray-700 whitespace-pre-line">{firm.shopDetails.address}</div>
                    )}
                    {firm.shopDetails.phone && (
                        <div className="text-[9px] text-gray-700">Ph: {firm.shopDetails.phone}</div>
                    )}
                    {/* Mandatory GSTIN */}
                    {firm.shopDetails.gstin && (
                        <div className="font-bold text-[9px] mt-0.5">GSTIN: {firm.shopDetails.gstin}</div>
                    )}
                </div>

                {cancelledStamp}

                {/* Document Title & Meta (Mandatory) */}
                <div className="text-center border-b border-dashed border-gray-500 pb-1.5 mb-2">
                    <div className="font-bold uppercase tracking-wider">{doc.documentTitle}</div>
                    {doc.compositionDeclaration && (
                        <div className="text-[8px] italic text-gray-700 mt-0.5">{doc.compositionDeclaration}</div>
                    )}
                </div>
                <div className="space-y-0.5 border-b border-dashed border-gray-400 pb-2 mb-2">
                    <div className="flex justify-between gap-2">
                        <span className="text-gray-600">No:</span>
                        <span className="font-bold text-right">#{doc.documentNumber}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                        <span className="text-gray-600">Date:</span>
                        <span className="text-right">{formattedDate}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                        <span className="text-gray-600">Customer:</span>
                        <span className="font-semibold text-right">{doc.customerName}</span>
                    </div>
                    {doc.customerPhone && (
                        <div className="flex justify-between gap-2">
                            <span className="text-gray-600">Phone:</span>
                            <span className="text-right">{doc.customerPhone}</span>
                        </div>
                    )}
                    {doc.customerGst && (
                        <div className="flex justify-between gap-2">
                            <span className="text-gray-600">Cust GSTIN:</span>
                            <span className="text-right">{doc.customerGst}</span>
                        </div>
                    )}
                    {showVehicleBlock && (
                        <div className="flex justify-between gap-2">
                            <span className="text-gray-600">Vehicle:</span>
                            <span className="text-right">
                                {doc.vehicleSummary || [doc.vehicleNumber, doc.vehicleModel].filter(Boolean).join(' / ') || doc.saleCategory}
                            </span>
                        </div>
                    )}
                </div>

                {/* Items */}
                <div className="border-b border-dashed border-gray-500 pb-2 mb-2">
                    <div className="flex justify-between font-bold border-b border-gray-400 pb-1 mb-1">
                        <span>Item</span>
                        <span>Amt</span>
                    </div>
                    <div className="space-y-1.5">
                        {doc.items.map(item => (
                            <div key={item.id}>
                                <div className="flex justify-between gap-1 font-semibold">
                                    <span className="break-words">{item.name}</span>
                                    <span className="whitespace-nowrap">
                                        {item.isBuyback ? '-' : ''}{currency}{Math.abs(item.netAmount).toFixed(2)}
                                    </span>
                                </div>
                                <div className="text-[9px] text-gray-700 flex flex-wrap justify-between gap-x-2">
                                    <span>
                                        {item.quantity} × {currency}{item.unitPrice.toFixed(2)}
                                        {fields.showItemDiscount && item.discountAmount > 0 && (
                                            <span> (Disc -{currency}{item.discountAmount.toFixed(2)})</span>
                                        )}
                                    </span>
                                    {fields.showHsnSac && item.hsnCode && <span>HSN:{item.hsnCode}</span>}
                                </div>
                                {fields.showSerialNumbers && item.serialNumbers && (
                                    <div className="text-[9px] text-gray-600 break-all">SN: {item.serialNumbers}</div>
                                )}
                                {item.buybackDetails && (
                                    <div className="text-[9px] text-gray-600 italic">Old: {item.buybackDetails}</div>
                                )}
                                {item.notes && (
                                    <div className="text-[9px] text-gray-600 italic">Note: {item.notes}</div>
                                )}
                            </div>
                        ))}
                    </div>
                </div>

                {/* Totals & Mandatory GST Breakup */}
                <div className="space-y-0.5 border-b border-dashed border-gray-500 pb-2 mb-2">
                    <div className="flex justify-between">
                        <span>{doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Subtotal' : 'Subtotal (Incl. GST)') : 'Subtotal'}</span>
                        <span>{currency}{doc.netSubtotal.toFixed(2)}</span>
                    </div>
                    {doc.additionalCharges && (
                        <div className="flex justify-between">
                            <span>{doc.additionalCharges.description}</span>
                            <span>+{currency}{doc.additionalCharges.amount.toFixed(2)}</span>
                        </div>
                    )}
                    {doc.clubBuybackDiscount ? (
                        (doc.buybackTotal < 0 || doc.overallDiscountAmount > 0) && (
                            <div className="flex justify-between">
                                <span>Buyback &amp; Disc</span>
                                <span>-{currency}{(Math.abs(doc.buybackTotal) + doc.overallDiscountAmount).toFixed(2)}</span>
                            </div>
                        )
                    ) : (
                        <>
                            {doc.buybackTotal < 0 && (
                                <div className="flex justify-between">
                                    <span>Buyback Credit</span>
                                    <span>-{currency}{Math.abs(doc.buybackTotal).toFixed(2)}</span>
                                </div>
                            )}
                            {doc.overallDiscountAmount > 0 && (
                                <div className="flex justify-between">
                                    <span>Discount</span>
                                    <span>-{currency}{doc.overallDiscountAmount.toFixed(2)}</span>
                                </div>
                            )}
                        </>
                    )}
                    {doc.pointsValue > 0 && (
                        <div className="flex justify-between">
                            <span>Points ({doc.redeemedPoints})</span>
                            <span>-{currency}{doc.pointsValue.toFixed(2)}</span>
                        </div>
                    )}

                    {/* Mandatory GST Tax Breakup */}
                    {doc.taxRegime === 'Regular' && doc.taxAmount > 0 && (
                        <div className="pt-1 mt-1 border-t border-dotted border-gray-400 space-y-0.5">
                            {doc.priceIncludesTax && (
                                <div className="flex justify-between text-[9px] text-gray-700">
                                    <span>Taxable Value</span>
                                    <span>{currency}{doc.taxableValue.toFixed(2)}</span>
                                </div>
                            )}
                            {doc.placeOfSupplyLabel && (
                                <div className="flex justify-between text-[9px] text-gray-700">
                                    <span>POS</span>
                                    <span>{doc.placeOfSupplyLabel}</span>
                                </div>
                            )}
                            {doc.gstRows.map(row => (
                                <div key={row.label} className="flex justify-between">
                                    <span>{row.label}</span>
                                    <span>{doc.priceIncludesTax ? '' : '+'}{currency}{row.amount.toFixed(2)}</span>
                                </div>
                            ))}
                        </div>
                    )}

                    <div className="flex justify-between font-bold text-xs border-t border-gray-700 pt-1 mt-1">
                        <span>TOTAL</span>
                        <span>{currency}{doc.total.toFixed(2)}</span>
                    </div>
                    {fields.showAmountInWords && (
                        <div className="text-[9px] italic text-gray-700 pt-0.5">{doc.amountInWords}</div>
                    )}
                </div>

                {/* Payments */}
                {doc.kind !== 'quotation' && doc.kind !== 'service' && (
                    <div className="space-y-0.5 border-b border-dashed border-gray-400 pb-2 mb-2 text-[9px]">
                        {doc.payments.map((p, i) => (
                            <div key={i} className="flex justify-between">
                                <span>Paid ({p.method}{p.referenceNumber ? `, Ref: ${p.referenceNumber}` : ''})</span>
                                <span>{currency}{p.amount.toFixed(2)}</span>
                            </div>
                        ))}
                        <div className="flex justify-between font-bold">
                            <span>Balance Due</span>
                            <span>{currency}{doc.balanceDue.toFixed(2)}</span>
                        </div>
                    </div>
                )}

                {doc.notes && (
                    <div className="text-[9px] text-gray-700 border-b border-dashed border-gray-400 pb-1.5 mb-2">
                        <span className="font-bold">Notes:</span> {doc.notes}
                    </div>
                )}

                {/* UPI QR */}
                {upiQrDataUrl && (
                    <div className="text-center border-b border-dashed border-gray-400 pb-2 mb-2">
                        <img src={upiQrDataUrl} alt="UPI QR" className={`${is58 ? 'h-20 w-20' : 'h-24 w-24'} mx-auto`} />
                        <div className="font-bold text-[9px]">Scan to Pay • {firm.financials.upiId}</div>
                    </div>
                )}

                {/* Bank Details */}
                {showBankBlock && (
                    <div className="text-[9px] border-b border-dashed border-gray-400 pb-2 mb-2 space-y-0.5">
                        <div className="font-bold uppercase">Bank Details</div>
                        {template.bankDetails.bankName && <div>Bank: {template.bankDetails.bankName}</div>}
                        {template.bankDetails.accountHolderName && <div>A/C Name: {template.bankDetails.accountHolderName}</div>}
                        {template.bankDetails.accountNumber && <div>A/C No: {template.bankDetails.accountNumber}</div>}
                        {template.bankDetails.ifscCode && <div>IFSC: {template.bankDetails.ifscCode}</div>}
                        {template.bankDetails.branchName && <div>Branch: {template.bankDetails.branchName}</div>}
                    </div>
                )}

                {/* Signature */}
                {fields.showSignature && (
                    <div className="text-right mb-2">
                        {template.signatoryImage && (
                            <img src={template.signatoryImage} alt="Signature" className="h-8 w-auto object-contain ml-auto mb-0.5" />
                        )}
                        <div className="text-[9px] font-semibold">{template.signatoryLabel}</div>
                        <div className="text-[8px] text-gray-600">For {firm.shopDetails.name}</div>
                    </div>
                )}

                {/* Terms */}
                {fields.showTerms && (
                    <div className="text-[8px] text-gray-600 whitespace-pre-line border-t border-dashed border-gray-400 pt-1.5 mb-2">
                        <div className="font-bold uppercase mb-0.5">Terms:</div>
                        {termsText}
                    </div>
                )}

                <div className="text-center font-bold text-[10px] pt-1">Thank you for your business!</div>
            </div>
        );
    }

    // ── Sheet Layouts (A4 / A5 — Classic GST & Compact Modern) ──
    const isA5 = paperSize === 'a5';
    const isCompactModern = effectiveTheme === 'compact-modern';
    const accent = template.accentColor || '#1e293b';

    return (
        <div
            id={id}
            data-paper-size={paperSize}
            data-theme={effectiveTheme}
            className={`relative overflow-hidden bg-white text-gray-800 mx-auto print-paper-${paperSize} ${
                isA5 ? 'text-xs p-4 print:p-2' : 'text-sm p-6 print:p-4'
            } ${className}`}
            style={{ maxWidth: `${paperMeta.previewMaxWidthPx}px` }}
        >
            {doc.cancellation && (
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span className="text-6xl font-black uppercase tracking-[0.25em] text-red-600/20 -rotate-12">Cancelled</span>
                </div>
            )}
            {cancelledStamp}

            {/* Accent Top Bar for Compact Modern */}
            {isCompactModern && (
                <div className="h-1.5 w-full rounded-full mb-4" style={{ backgroundColor: accent }} />
            )}

            {/* Header */}
            <div
                className={`flex justify-between items-start gap-4 ${isA5 ? 'pb-3' : 'pb-5'} border-b-2`}
                style={{ borderColor: isCompactModern ? '#e5e7eb' : accent }}
            >
                <div className="flex flex-col items-start w-3/5">
                    {fields.showLogo && (
                        <img
                            src={firm.shopDetails.logo || '/logo.svg'}
                            alt="Shop Logo"
                            className={`${isA5 ? 'h-10 mb-1.5' : 'h-14 mb-2'} w-auto object-contain`}
                        />
                    )}
                    <h3
                        className={`${isA5 ? 'text-lg' : 'text-2xl'} font-bold leading-tight`}
                        style={{ color: isCompactModern ? accent : '#111827' }}
                    >
                        {firm.shopDetails.name}
                    </h3>
                    {firm.shopDetails.address && (
                        <p className="text-gray-600 whitespace-pre-line mt-0.5">{firm.shopDetails.address}</p>
                    )}
                    <div className="flex flex-wrap gap-x-3 text-gray-600 mt-0.5">
                        {firm.shopDetails.phone && <span>Ph: {firm.shopDetails.phone}</span>}
                        {firm.shopDetails.email && <span>{firm.shopDetails.email}</span>}
                    </div>
                    {/* Mandatory GSTIN */}
                    {firm.shopDetails.gstin && (
                        <p className="font-semibold text-gray-900 mt-1">GSTIN: {firm.shopDetails.gstin}</p>
                    )}
                </div>

                <div className="text-right w-2/5">
                    {showCopyBadge && doc.copyLabel && (
                        <div className="mb-1.5">
                            <span className="inline-block px-2 py-0.5 border border-gray-400 rounded text-[9px] font-bold uppercase tracking-wider text-gray-700">
                                {doc.copyLabel}
                            </span>
                        </div>
                    )}
                    {isCompactModern ? (
                        <span
                            className="inline-block px-3 py-1 rounded-md text-white font-bold uppercase tracking-wider text-xs"
                            style={{ backgroundColor: accent }}
                        >
                            {doc.documentTitle}
                        </span>
                    ) : (
                        <h4
                            className={`${isA5 ? 'text-base' : 'text-xl'} font-bold uppercase tracking-wide`}
                            style={{ color: accent }}
                        >
                            {doc.documentTitle}
                        </h4>
                    )}
                    {doc.compositionDeclaration && (
                        <p className="text-[11px] italic text-gray-600 mt-1">{doc.compositionDeclaration}</p>
                    )}
                    <p className="font-mono font-bold text-black mt-1.5">#{doc.documentNumber}</p>
                    <p className="text-gray-600 text-xs mt-0.5">{formattedDate}</p>
                    {doc.kind === 'service' && (
                        <p className="text-xs font-semibold text-gray-700 mt-1">Status: {doc.status}</p>
                    )}
                </div>
            </div>

            {/* Customer, Shipping, Transport & Vehicle Info */}
            <div className={`grid grid-cols-2 gap-4 ${isA5 ? 'mt-3' : 'mt-5'}`}>
                <div className={isCompactModern ? 'bg-gray-50 rounded-lg p-3 border border-gray-100' : ''}>
                    <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-1">Billed To</h4>
                    <p className={`${isA5 ? 'text-sm' : 'text-base'} font-bold text-black`}>{doc.customerName}</p>
                    {doc.customerPhone && <p className="text-gray-700">{doc.customerPhone}</p>}
                    {doc.billingAddress && <p className="text-gray-600 mt-0.5 whitespace-pre-line">{doc.billingAddress}</p>}
                    {doc.customerGst && <p className="font-semibold text-gray-900 mt-1">GSTIN: {doc.customerGst}</p>}
                </div>

                {showShippingBlock && (
                    <div className={isCompactModern ? 'bg-gray-50 rounded-lg p-3 border border-gray-100' : ''}>
                        <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-1">Shipped To</h4>
                        <p className={`${isA5 ? 'text-sm' : 'text-base'} font-bold text-black`}>{doc.customerName}</p>
                        {doc.shippingAddress && <p className="text-gray-600 mt-0.5 whitespace-pre-line">{doc.shippingAddress}</p>}
                    </div>
                )}

                {showTransportBlock && (
                    <div className={isCompactModern ? 'bg-gray-50 rounded-lg p-3 border border-gray-100' : ''}>
                        <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-1">Transport &amp; Dispatch</h4>
                        {doc.transporterName && (
                            <p className="text-gray-700"><span className="font-semibold text-gray-900">Transporter:</span> {doc.transporterName}</p>
                        )}
                        {doc.lrNumber && (
                            <p className="text-gray-700"><span className="font-semibold text-gray-900">LR / GR No.:</span> {doc.lrNumber}</p>
                        )}
                        {doc.dispatchVehicleNumber && (
                            <p className="text-gray-700"><span className="font-semibold text-gray-900">Dispatch Vehicle:</span> {doc.dispatchVehicleNumber}</p>
                        )}
                    </div>
                )}

                {showVehicleBlock && (
                    <div className={isCompactModern ? 'bg-gray-50 rounded-lg p-3 border border-gray-100' : ''}>
                        <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-1">Vehicle Details</h4>
                        {doc.saleCategory && <p className="text-xs text-gray-500 uppercase tracking-wide">{doc.saleCategory}</p>}
                        {doc.vehicleSummary && <p className="font-semibold text-gray-900">{doc.vehicleSummary}</p>}
                        {doc.vehicleNumber && <p className="font-semibold text-gray-900">{doc.vehicleNumber}</p>}
                        {doc.vehicleModel && <p className="text-gray-600">{doc.vehicleModel}</p>}
                    </div>
                )}
            </div>

            {/* Line Items Table */}
            <div className={isA5 ? 'mt-4' : 'mt-6'}>
                <table className="w-full border-collapse">
                    <thead>
                        <tr
                            className={isCompactModern ? 'text-white' : 'border-b-2'}
                            style={
                                isCompactModern
                                    ? { backgroundColor: accent }
                                    : { borderColor: accent }
                            }
                        >
                            <th className={`py-2 px-2 text-left font-bold uppercase text-[10px] ${isCompactModern ? 'rounded-l' : 'text-gray-700'}`}>
                                Item Description
                            </th>
                            {fields.showHsnSac && (
                                <th className={`py-2 px-1.5 text-center font-bold uppercase text-[10px] ${isCompactModern ? '' : 'text-gray-700'}`}>
                                    HSN/SAC
                                </th>
                            )}
                            <th className={`py-2 px-1.5 text-center font-bold uppercase text-[10px] ${isCompactModern ? '' : 'text-gray-700'}`}>
                                Qty
                            </th>
                            <th className={`py-2 px-1.5 text-right font-bold uppercase text-[10px] ${isCompactModern ? '' : 'text-gray-700'}`}>
                                Rate
                            </th>
                            {fields.showItemDiscount && (
                                <th className={`py-2 px-1.5 text-right font-bold uppercase text-[10px] ${isCompactModern ? '' : 'text-gray-700'}`}>
                                    Discount
                                </th>
                            )}
                            <th className={`py-2 px-2 text-right font-bold uppercase text-[10px] ${isCompactModern ? 'rounded-r' : 'text-gray-700'}`}>
                                Net Amount
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {doc.items.map((item, idx) => (
                            <tr
                                key={item.id}
                                className={`border-b border-gray-200 ${isCompactModern && idx % 2 === 1 ? 'bg-gray-50/70' : ''}`}
                            >
                                <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-2 align-top`}>
                                    <p className="font-bold text-black">{item.name}</p>
                                    {item.specs && <p className="text-[11px] text-gray-600">{item.specs}</p>}
                                    {fields.showSerialNumbers && item.serialNumbers && (
                                        <p className="font-mono text-[11px] text-gray-500 mt-0.5">SN: {item.serialNumbers}</p>
                                    )}
                                    {item.buybackDetails && (
                                        <p className="text-[11px] text-gray-500 italic">Old Battery: {item.buybackDetails}</p>
                                    )}
                                    {item.notes && (
                                        <p className="text-[11px] text-gray-500 italic mt-0.5">Note: {item.notes}</p>
                                    )}
                                </td>
                                {fields.showHsnSac && (
                                    <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-1.5 text-center align-top text-xs text-gray-500`}>
                                        {item.hsnCode || '-'}
                                    </td>
                                )}
                                <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-1.5 text-center align-top`}>
                                    {item.quantity}
                                </td>
                                <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-1.5 text-right align-top whitespace-nowrap`}>
                                    {currency}{item.unitPrice.toFixed(2)}
                                </td>
                                {fields.showItemDiscount && (
                                    <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-1.5 text-right align-top text-red-600 whitespace-nowrap`}>
                                        {item.discountAmount > 0 ? `-${currency}${item.discountAmount.toFixed(2)}` : '-'}
                                        {item.discountPercent !== undefined && (
                                            <span className="text-[10px] block">({item.discountPercent}%)</span>
                                        )}
                                    </td>
                                )}
                                <td className={`${isA5 ? 'py-2' : 'py-2.5'} px-2 text-right align-top whitespace-nowrap`}>
                                    <div className="font-medium text-black">
                                        {item.isBuyback ? '-' : ''}{currency}{Math.abs(item.netAmount).toFixed(2)}
                                    </div>
                                    {showInternalProfit && item.internalProfit !== null && item.internalProfit !== undefined && (
                                        <div className={`text-[10px] print-hidden mt-0.5 font-semibold ${item.internalProfit >= 0 ? 'text-green-600' : 'text-red-500'}`}>
                                            Profit: {currency}{item.internalProfit.toFixed(2)}
                                        </div>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>

            {/* Totals & Mandatory GST Tax Breakup */}
            <div className={`flex justify-end ${isA5 ? 'mt-4' : 'mt-5'}`}>
                <div className={`${isA5 ? 'w-3/5' : 'w-1/2'} space-y-1.5`}>
                    {doc.kind !== 'service' && (
                        <>
                            <div className="flex justify-between text-gray-600">
                                <span>{doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Items Total' : 'Items Total (Incl. GST)') : 'Gross Subtotal'}</span>
                                <span>{currency}{doc.itemsTotal.toFixed(2)}</span>
                            </div>
                            {doc.totalItemDiscount > 0 && (
                                <div className="flex justify-between text-red-600">
                                    <span>Item Discounts</span>
                                    <span>- {currency}{doc.totalItemDiscount.toFixed(2)}</span>
                                </div>
                            )}
                            <div className="flex justify-between text-black font-semibold border-t border-dashed border-gray-300 pt-1">
                                <span>{doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Subtotal' : 'Subtotal (Incl. GST)') : 'Net Subtotal'}</span>
                                <span>{currency}{doc.netSubtotal.toFixed(2)}</span>
                            </div>
                        </>
                    )}

                    {doc.additionalCharges && (
                        <div className="flex justify-between text-gray-600">
                            <span>{doc.additionalCharges.description}</span>
                            <span>+ {currency}{doc.additionalCharges.amount.toFixed(2)}</span>
                        </div>
                    )}

                    {doc.clubBuybackDiscount ? (
                        (doc.buybackTotal < 0 || doc.overallDiscountAmount > 0) && (
                            <div className="flex justify-between text-red-600">
                                <span>Buyback &amp; Discount</span>
                                <span>- {currency}{(Math.abs(doc.buybackTotal) + doc.overallDiscountAmount).toFixed(2)}</span>
                            </div>
                        )
                    ) : (
                        <>
                            {doc.buybackTotal < 0 && (
                                <div className="flex justify-between text-green-600">
                                    <span>Buyback Credit</span>
                                    <span>- {currency}{Math.abs(doc.buybackTotal).toFixed(2)}</span>
                                </div>
                            )}
                            {doc.overallDiscountAmount > 0 && (
                                <div className="flex justify-between text-red-600">
                                    <span>Overall Discount</span>
                                    <span>- {currency}{doc.overallDiscountAmount.toFixed(2)}</span>
                                </div>
                            )}
                        </>
                    )}

                    {doc.pointsValue > 0 && (
                        <div className="flex justify-between text-blue-600">
                            <span>Loyalty Points Redeemed ({doc.redeemedPoints})</span>
                            <span>- {currency}{doc.pointsValue.toFixed(2)}</span>
                        </div>
                    )}

                    {doc.priceIncludesTax && doc.taxRegime === 'Regular' && doc.taxAmount !== 0 && (
                        <div className="flex justify-between text-gray-600 border-t border-dashed border-gray-300 pt-1.5">
                            <span>Taxable Value</span>
                            <span>{currency}{doc.taxableValue.toFixed(2)}</span>
                        </div>
                    )}

                    {/* Mandatory GST Breakup */}
                    {doc.taxRegime === 'Regular' && doc.taxAmount > 0 && (
                        <>
                            {doc.placeOfSupplyLabel && (
                                <div className="flex justify-between text-gray-500 text-xs">
                                    <span>Place of Supply</span>
                                    <span>{doc.placeOfSupplyLabel}</span>
                                </div>
                            )}
                            {doc.gstRows.map(row => (
                                <div key={row.label} className="flex justify-between text-gray-700">
                                    <span>{row.label}</span>
                                    <span>{doc.priceIncludesTax ? '' : '+ '}{currency}{row.amount.toFixed(2)}</span>
                                </div>
                            ))}
                        </>
                    )}
                    {doc.kind !== 'service' && doc.taxRegime !== 'Composition' && doc.taxAmount === 0 && (
                        <div className="flex justify-between text-gray-600">
                            <span>Tax</span>
                            <span>{currency}0.00</span>
                        </div>
                    )}

                    {/* Mandatory Total */}
                    <div
                        className={`flex justify-between items-center ${isA5 ? 'text-base' : 'text-lg'} font-bold border-t-2 pt-2 mt-2`}
                        style={{ borderColor: accent, color: '#111827' }}
                    >
                        <span>Total</span>
                        <span>{currency}{doc.total.toFixed(2)}</span>
                    </div>

                    {fields.showAmountInWords && (
                        <div className="text-right text-[11px] italic text-gray-500">({doc.amountInWords})</div>
                    )}

                    {showInternalProfit && doc.estimatedProfit !== undefined && (
                        <div className="flex justify-between items-center text-xs font-semibold pt-2 border-t border-gray-300 border-dashed print-hidden">
                            <span className="text-gray-500">Total Estimated Profit</span>
                            <span className={doc.estimatedProfit >= 0 ? 'text-green-600' : 'text-red-600'}>
                                {currency}{doc.estimatedProfit.toFixed(2)}
                            </span>
                        </div>
                    )}
                </div>
            </div>

            {/* Footer Info: UPI QR, Bank Details, Payment Details, Balance Due, Signatory */}
            <div className={`grid grid-cols-1 sm:grid-cols-2 gap-4 ${isA5 ? 'pt-4 mt-4' : 'pt-5 mt-6'} border-t border-gray-200 items-start`}>
                <div className="space-y-3">
                    {/* UPI QR */}
                    {upiQrDataUrl && (
                        <div className="flex items-center gap-3 bg-gray-50 p-2.5 rounded-lg border border-gray-200 w-fit">
                            <img src={upiQrDataUrl} alt="UPI QR" className={`${isA5 ? 'h-16 w-16' : 'h-20 w-20'} mix-blend-multiply`} />
                            <div>
                                <p className="font-bold text-xs text-black">Scan to Pay</p>
                                <p className="text-[11px] text-gray-600">UPI: {firm.financials.upiId}</p>
                                <p className="text-[11px] text-gray-600 mt-0.5">Amount: {currency}{doc.amountPayable.toFixed(2)}</p>
                            </div>
                        </div>
                    )}

                    {/* Bank Details */}
                    {showBankBlock && (
                        <div className="text-xs bg-gray-50 p-3 rounded-lg border border-gray-200 space-y-0.5">
                            <p className="font-bold text-[10px] uppercase tracking-wider text-gray-500 mb-1">Bank Details</p>
                            {template.bankDetails.bankName && (
                                <p><span className="text-gray-500">Bank:</span> <span className="font-semibold text-gray-900">{template.bankDetails.bankName}</span></p>
                            )}
                            {template.bankDetails.accountHolderName && (
                                <p><span className="text-gray-500">A/C Holder:</span> <span className="font-medium text-gray-900">{template.bankDetails.accountHolderName}</span></p>
                            )}
                            {template.bankDetails.accountNumber && (
                                <p><span className="text-gray-500">A/C No:</span> <span className="font-mono font-semibold text-gray-900">{template.bankDetails.accountNumber}</span></p>
                            )}
                            {template.bankDetails.ifscCode && (
                                <p><span className="text-gray-500">IFSC:</span> <span className="font-mono font-semibold text-gray-900">{template.bankDetails.ifscCode}</span></p>
                            )}
                            {template.bankDetails.branchName && (
                                <p><span className="text-gray-500">Branch:</span> <span className="text-gray-800">{template.bankDetails.branchName}</span></p>
                            )}
                        </div>
                    )}

                    {/* Notes */}
                    {doc.notes && (
                        <div>
                            <p className="font-bold text-[10px] uppercase text-gray-400 mb-0.5">Notes</p>
                            <p className="text-xs text-gray-700 whitespace-pre-wrap bg-gray-50 p-2 rounded">{doc.notes}</p>
                        </div>
                    )}

                    {/* Payment Details */}
                    {doc.kind !== 'quotation' && doc.kind !== 'service' && (
                        <div>
                            <p className="font-bold text-[10px] uppercase text-gray-400 mb-0.5">Payment Details</p>
                            {doc.payments.length > 0 ? (
                                <ul className="space-y-0.5 text-gray-700 text-xs">
                                    {doc.payments.map((p, i) => (
                                        <li key={i}>
                                            Paid via <span className="font-semibold">{p.method}</span>: {currency}{p.amount.toFixed(2)}
                                            {p.referenceNumber && <span className="text-gray-500"> (Ref: {p.referenceNumber})</span>}
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <p className="text-gray-600 text-xs">No payment recorded.</p>
                            )}
                        </div>
                    )}
                </div>

                {/* Right column: Balance Due & Authorized Signatory */}
                <div className="flex flex-col items-end justify-between h-full space-y-4 text-right">
                    {doc.kind !== 'quotation' && doc.kind !== 'service' && (
                        <div>
                            <p className="font-bold text-[10px] uppercase text-gray-400 mb-0.5">Balance Due</p>
                            <p className={`text-base font-bold ${doc.balanceDue <= 0 ? 'text-green-600' : 'text-red-600'}`}>
                                {currency}{doc.balanceDue.toFixed(2)}
                            </p>
                            {doc.status === 'Due' && doc.paymentDueDate && (
                                <p className="text-xs text-red-500 mt-0.5 font-medium">
                                    Due Date: {new Date(doc.paymentDueDate).toLocaleDateString('en-IN')}
                                </p>
                            )}
                        </div>
                    )}

                    {fields.showSignature && (
                        <div className="pt-2 mt-auto">
                            <p className="text-[11px] text-gray-500 mb-1">For {firm.shopDetails.name}</p>
                            {template.signatoryImage ? (
                                <img
                                    src={template.signatoryImage}
                                    alt="Authorized Signatory"
                                    className={`${isA5 ? 'h-10' : 'h-14'} w-auto object-contain ml-auto mb-1`}
                                />
                            ) : (
                                <div className="h-10 w-36 border-b border-gray-400 ml-auto mb-1" />
                            )}
                            <p className="text-xs font-semibold text-gray-800">{template.signatoryLabel}</p>
                        </div>
                    )}
                </div>
            </div>

            {/* Terms & Conditions */}
            {fields.showTerms && (
                <div className="text-left mt-5 text-[11px] text-gray-500 border-t border-gray-200 pt-3">
                    <p className="font-bold uppercase mb-1">Terms &amp; Conditions:</p>
                    <p className="whitespace-pre-wrap">{termsText}</p>
                </div>
            )}

            <div className="text-center mt-5 font-bold text-xs text-gray-800">
                Thank you for your business!
            </div>
        </div>
    );
};
