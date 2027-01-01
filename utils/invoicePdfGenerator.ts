import { jsPDF } from 'jspdf';
import { Firm, InvoicePaperSize, InvoiceTemplateConfig, SingleInvoiceCopyType } from '../types.ts';
import {
    buildInvoiceUpiLink,
    formatCancellationNote,
    formatPdfCurrency,
    hasBankDetails,
    hasDistinctShippingAddress,
    hasTransportDetails,
    INVOICE_COPY_LABELS,
    InvoiceDocumentData,
    PAPER_SIZE_META,
    resolveEffectiveTheme,
    resolveInvoiceTemplate,
    sanitizePdfText,
    supportsGstCopyLabels,
} from './invoiceTemplate.ts';
import { generateUpiQrDataUrl } from './upiQr.ts';

const DEFAULT_TERMS = [
    '1. Goods once sold will not be taken back.',
    '2. Warranty as per manufacturer policy only. Physical damage not covered.',
    '3. Subject to local jurisdiction.',
].join('\n');

function parseHexColor(hex?: string): [number, number, number] {
    const cleaned = (hex || '').replace('#', '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
        return [
            parseInt(cleaned.slice(0, 2), 16),
            parseInt(cleaned.slice(2, 4), 16),
            parseInt(cleaned.slice(4, 6), 16),
        ];
    }
    return [30, 41, 59];
}

function detectImageFormat(dataUrl?: string | null): 'PNG' | 'JPEG' | 'WEBP' | null {
    if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
    if (dataUrl.startsWith('data:image/png')) return 'PNG';
    if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) return 'JPEG';
    if (dataUrl.startsWith('data:image/webp')) return 'WEBP';
    return null;
}

function safeAddImage(
    pdf: jsPDF,
    dataUrl: string | null | undefined,
    x: number,
    y: number,
    w: number,
    h: number
): boolean {
    const format = detectImageFormat(dataUrl);
    if (!dataUrl || !format) return false;
    try {
        pdf.addImage(dataUrl, format, x, y, w, h, undefined, 'FAST');
        return true;
    } catch {
        return false;
    }
}

export interface GenerateInvoicePdfOptions {
    paperSize?: InvoicePaperSize;
    qrDataUrl?: string | null;
    copyTypes?: SingleInvoiceCopyType[];
}

/**
 * Draws one copy of an invoice/receipt into an existing jsPDF instance.
 */
function drawSingleCopyIntoPdf(
    pdf: jsPDF,
    doc: InvoiceDocumentData,
    firm: Firm,
    template: InvoiceTemplateConfig,
    options: { paperSize: InvoicePaperSize; qrDataUrl?: string | null },
    isFirstCopy: boolean
): void {
    const paperSize = options.paperSize;
    const effectiveTheme = resolveEffectiveTheme(template.theme, paperSize);
    const meta = PAPER_SIZE_META[paperSize];
    const fields = template.fields;
    const currency = firm.financials.currencySymbol || '₹';
    const [accentR, accentG, accentB] = parseHexColor(template.accentColor);

    const pageWidth = meta.widthMm;
    const pageHeight = meta.heightMm ?? 297;
    const margin = meta.marginMm;
    const contentWidth = pageWidth - margin * 2;
    const bottomMargin = meta.isThermal ? 4 : 12;

    if (!isFirstCopy) {
        pdf.addPage([pageWidth, pageHeight], 'p');
    }
    const copyStartPage = pdf.getNumberOfPages();

    const cur = (amount: number) => formatPdfCurrency(amount, currency);
    const txt = (value: string) => sanitizePdfText(value);
    const parsedDate = new Date(doc.date);
    const formattedDate = Number.isNaN(parsedDate.getTime())
        ? txt(doc.date)
        : txt(parsedDate.toLocaleString('en-IN'));
    const termsText = txt(firm.shopDetails.invoiceTerms?.trim() || DEFAULT_TERMS);
    const showBankBlock = fields.showBankDetails && hasBankDetails(template.bankDetails);
    const showVehicleBlock = fields.showVehicleDetails && Boolean(
        doc.vehicleNumber || doc.vehicleModel || doc.saleCategory || doc.vehicleSummary
    );
    const showShippingBlock = fields.showShippingDetails && hasDistinctShippingAddress(doc.billingAddress, doc.shippingAddress);
    const showTransportBlock = fields.showTransportDetails && hasTransportDetails(doc);
    const showCopyBadge = fields.showCopyLabel && supportsGstCopyLabels(doc, paperSize) && Boolean(doc.copyLabel);

    let y = margin;

    const ensureSpace = (neededMm: number, onNewPage?: () => void) => {
        if (y + neededMm > pageHeight - bottomMargin) {
            pdf.addPage([pageWidth, pageHeight], 'p');
            y = margin;
            onNewPage?.();
        }
    };

    // ── THERMAL 58mm / 80mm VECTOR PDF ──
    if (effectiveTheme === 'thermal-58mm' || effectiveTheme === 'thermal-80mm') {
        const is58 = effectiveTheme === 'thermal-58mm';
        const baseFont = is58 ? 7 : 8;
        const smallFont = is58 ? 6 : 7;
        const lineH = is58 ? 3.2 : 3.6;

        const drawDashedDivider = () => {
            pdf.setDrawColor(140, 140, 140);
            pdf.setLineWidth(0.2);
            pdf.line(margin, y, pageWidth - margin, y);
            y += 2.2;
        };

        const addCenteredLines = (text: string, fontSize: number, bold = false) => {
            pdf.setFont('helvetica', bold ? 'bold' : 'normal');
            pdf.setFontSize(fontSize);
            pdf.setTextColor(20, 20, 20);
            const lines = pdf.splitTextToSize(txt(text), contentWidth);
            for (const line of lines) {
                ensureSpace(lineH);
                pdf.text(line, pageWidth / 2, y, { align: 'center' });
                y += lineH;
            }
        };

        const addKeyValueRow = (label: string, value: string, bold = false, fontSize = baseFont) => {
            pdf.setFont('helvetica', bold ? 'bold' : 'normal');
            pdf.setFontSize(fontSize);
            pdf.setTextColor(20, 20, 20);
            const valueWidth = pdf.getTextWidth(txt(value));
            const maxLabelWidth = Math.max(12, contentWidth - valueWidth - 2);
            const labelLines = pdf.splitTextToSize(txt(label), maxLabelWidth);
            ensureSpace(labelLines.length * lineH);
            pdf.text(labelLines[0], margin, y);
            pdf.text(txt(value), pageWidth - margin, y, { align: 'right' });
            y += lineH;
            for (let i = 1; i < labelLines.length; i++) {
                pdf.text(labelLines[i], margin, y);
                y += lineH;
            }
        };

        // Optional Logo
        if (fields.showLogo && firm.shopDetails.logo) {
            const logoH = is58 ? 8 : 10;
            const logoW = is58 ? 16 : 20;
            if (safeAddImage(pdf, firm.shopDetails.logo, (pageWidth - logoW) / 2, y, logoW, logoH)) {
                y += logoH + 2;
            }
        }

        // Shop Header
        addCenteredLines(firm.shopDetails.name.toUpperCase(), is58 ? 9 : 10.5, true);
        if (firm.shopDetails.address) addCenteredLines(firm.shopDetails.address, smallFont);
        if (firm.shopDetails.phone) addCenteredLines(`Ph: ${firm.shopDetails.phone}`, smallFont);
        if (firm.shopDetails.gstin) addCenteredLines(`GSTIN: ${firm.shopDetails.gstin}`, smallFont, true);
        y += 0.8;
        drawDashedDivider();

        // Title & Meta
        addCenteredLines(doc.documentTitle.toUpperCase(), is58 ? 8 : 9, true);
        if (doc.compositionDeclaration) {
            pdf.setFont('helvetica', 'italic');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(75, 85, 99);
            const declLines = pdf.splitTextToSize(txt(doc.compositionDeclaration), contentWidth);
            for (const dl of declLines) {
                ensureSpace(lineH);
                pdf.text(dl, pageWidth / 2, y, { align: 'center' });
                y += lineH - 0.4;
            }
        }
        drawDashedDivider();
        addKeyValueRow('No:', `#${doc.documentNumber}`, true);
        addKeyValueRow('Date:', formattedDate, false, smallFont);
        addKeyValueRow('Customer:', doc.customerName, true);
        if (doc.customerPhone) addKeyValueRow('Phone:', doc.customerPhone, false, smallFont);
        if (doc.customerGst) addKeyValueRow('Cust GSTIN:', doc.customerGst, false, smallFont);
        if (showVehicleBlock) {
            const veh = doc.vehicleSummary || [doc.vehicleNumber, doc.vehicleModel].filter(Boolean).join(' / ') || doc.saleCategory || '';
            if (veh) addKeyValueRow('Vehicle:', veh, false, smallFont);
        }
        y += 0.6;
        drawDashedDivider();

        // Items Header
        const drawThermalItemsHeader = () => {
            addKeyValueRow('ITEM', 'AMT', true, smallFont);
            drawDashedDivider();
        };
        drawThermalItemsHeader();

        // Line Items
        for (const item of doc.items) {
            const amtStr = `${item.isBuyback ? '-' : ''}${cur(Math.abs(item.netAmount))}`;
            ensureSpace(lineH * 3, drawThermalItemsHeader);
            addKeyValueRow(item.name, amtStr, true, baseFont);

            let detail = `${item.quantity} x ${cur(item.unitPrice)}`;
            if (fields.showItemDiscount && item.discountAmount > 0) {
                detail += ` (Disc -${cur(item.discountAmount)})`;
            }
            if (fields.showHsnSac && item.hsnCode) {
                detail += ` | HSN:${item.hsnCode}`;
            }
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont);
            pdf.setTextColor(70, 70, 70);
            const detailLines = pdf.splitTextToSize(txt(detail), contentWidth);
            for (const dl of detailLines) {
                ensureSpace(lineH, drawThermalItemsHeader);
                pdf.text(dl, margin, y);
                y += lineH - 0.3;
            }
            if (fields.showSerialNumbers && item.serialNumbers) {
                const snLines = pdf.splitTextToSize(txt(`SN: ${item.serialNumbers}`), contentWidth);
                for (const sl of snLines) {
                    ensureSpace(lineH, drawThermalItemsHeader);
                    pdf.text(sl, margin, y);
                    y += lineH - 0.3;
                }
            }
            if (item.buybackDetails) {
                const bLines = pdf.splitTextToSize(txt(`Old: ${item.buybackDetails}`), contentWidth);
                for (const bl of bLines) {
                    ensureSpace(lineH, drawThermalItemsHeader);
                    pdf.text(bl, margin, y);
                    y += lineH - 0.3;
                }
            }
            if (item.notes) {
                const nLines = pdf.splitTextToSize(txt(`Note: ${item.notes}`), contentWidth);
                for (const nl of nLines) {
                    ensureSpace(lineH, drawThermalItemsHeader);
                    pdf.text(nl, margin, y);
                    y += lineH - 0.3;
                }
            }
            y += 0.8;
        }

        drawDashedDivider();

        // Totals & GST Breakup
        addKeyValueRow(
            doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Subtotal' : 'Subtotal (Incl. GST)') : 'Subtotal',
            cur(doc.netSubtotal),
            false,
            baseFont
        );
        if (doc.additionalCharges) {
            addKeyValueRow(doc.additionalCharges.description, `+${cur(doc.additionalCharges.amount)}`, false, smallFont);
        }
        if (doc.buybackTotal < 0 && !doc.clubBuybackDiscount) {
            addKeyValueRow('Buyback Credit', `-${cur(Math.abs(doc.buybackTotal))}`, false, smallFont);
        }
        if (doc.overallDiscountAmount > 0 && !doc.clubBuybackDiscount) {
            addKeyValueRow('Discount', `-${cur(doc.overallDiscountAmount)}`, false, smallFont);
        }
        if (doc.clubBuybackDiscount && (doc.buybackTotal < 0 || doc.overallDiscountAmount > 0)) {
            addKeyValueRow('Buyback & Disc', `-${cur(Math.abs(doc.buybackTotal) + doc.overallDiscountAmount)}`, false, smallFont);
        }
        if (doc.pointsValue > 0) {
            addKeyValueRow(`Points (${doc.redeemedPoints})`, `-${cur(doc.pointsValue)}`, false, smallFont);
        }

        if (doc.taxRegime === 'Regular' && doc.taxAmount > 0) {
            if (doc.priceIncludesTax) {
                addKeyValueRow('Taxable Value', cur(doc.taxableValue), false, smallFont);
            }
            if (doc.placeOfSupplyLabel) {
                addKeyValueRow('POS', doc.placeOfSupplyLabel, false, smallFont);
            }
            for (const row of doc.gstRows) {
                addKeyValueRow(row.label, cur(row.amount), false, smallFont);
            }
        }

        drawDashedDivider();
        addKeyValueRow('TOTAL', cur(doc.total), true, is58 ? 8.5 : 9.5);
        if (fields.showAmountInWords) {
            pdf.setFont('helvetica', 'italic');
            pdf.setFontSize(smallFont);
            const wordLines = pdf.splitTextToSize(txt(doc.amountInWords), contentWidth);
            for (const wl of wordLines) {
                ensureSpace(lineH);
                pdf.text(wl, margin, y);
                y += lineH - 0.3;
            }
        }

        if (doc.kind !== 'quotation' && doc.kind !== 'service') {
            y += 0.6;
            for (const p of doc.payments) {
                addKeyValueRow(`Paid (${p.method}${p.referenceNumber ? `, Ref: ${p.referenceNumber}` : ''})`, cur(p.amount), false, smallFont);
            }
            addKeyValueRow('Balance Due', cur(doc.balanceDue), true, smallFont);
        }

        if (doc.notes) {
            y += 0.6;
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont);
            for (const nl of pdf.splitTextToSize(txt(`Notes: ${doc.notes}`), contentWidth)) {
                ensureSpace(lineH);
                pdf.text(nl, margin, y);
                y += lineH - 0.3;
            }
        }

        if (fields.showUpiQr && options.qrDataUrl) {
            const qrSize = is58 ? 22 : 26;
            ensureSpace(qrSize + 8);
            y += 1.5;
            if (safeAddImage(pdf, options.qrDataUrl, (pageWidth - qrSize) / 2, y, qrSize, qrSize)) {
                y += qrSize + 2.5;
                addCenteredLines(`Scan to Pay - ${firm.financials.upiId || ''}`, smallFont, true);
            }
        }

        if (showBankBlock) {
            ensureSpace(16);
            drawDashedDivider();
            addCenteredLines('BANK DETAILS', smallFont, true);
            if (template.bankDetails.bankName) addKeyValueRow('Bank:', template.bankDetails.bankName, false, smallFont);
            if (template.bankDetails.accountNumber) addKeyValueRow('A/C:', template.bankDetails.accountNumber, false, smallFont);
            if (template.bankDetails.ifscCode) addKeyValueRow('IFSC:', template.bankDetails.ifscCode, false, smallFont);
            if (template.bankDetails.branchName) addKeyValueRow('Branch:', template.bankDetails.branchName, false, smallFont);
        }

        if (fields.showSignature) {
            ensureSpace(14);
            y += 1.5;
            if (template.signatoryImage) {
                if (safeAddImage(pdf, template.signatoryImage, pageWidth - margin - 20, y, 20, 8)) {
                    y += 9;
                }
            }
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(smallFont);
            pdf.text(txt(template.signatoryLabel), pageWidth - margin, y, { align: 'right' });
            y += lineH;
            pdf.setFont('helvetica', 'normal');
            pdf.text(txt(`For ${firm.shopDetails.name}`), pageWidth - margin, y, { align: 'right' });
            y += lineH;
        }

        if (fields.showTerms) {
            ensureSpace(10);
            drawDashedDivider();
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont - 0.5);
            const tLines = pdf.splitTextToSize(termsText, contentWidth);
            for (const tl of tLines) {
                ensureSpace(lineH);
                pdf.text(tl, margin, y);
                y += lineH - 0.5;
            }
        }

        y += 1;
        addCenteredLines('Thank you for your business!', baseFont, true);
        return;
    }

    // ── SHEET LAYOUT (A4 / A5 — Classic GST & Compact Modern) ──
    const isA5 = paperSize === 'a5';
    const isCompactModern = effectiveTheme === 'compact-modern';
    const baseFont = isA5 ? 8 : 9;
    const smallFont = isA5 ? 7 : 8;
    const lineH = isA5 ? 3.8 : 4.4;

    if (isCompactModern) {
        pdf.setFillColor(accentR, accentG, accentB);
        pdf.rect(margin, y, contentWidth, 1.8, 'F');
        y += 5;
    }

    // Header: Left (Shop Info) & Right (Document Title & Meta)
    const leftColW = contentWidth * 0.58;
    const rightColX = margin + contentWidth;
    let leftY = y;
    let rightY = y;

    if (fields.showLogo && firm.shopDetails.logo) {
        const logoH = isA5 ? 10 : 13;
        const logoW = isA5 ? 24 : 30;
        if (safeAddImage(pdf, firm.shopDetails.logo, margin, leftY, logoW, logoH)) {
            leftY += logoH + 2.5;
        }
    }

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(isA5 ? 13 : 16);
    pdf.setTextColor(isCompactModern ? accentR : 17, isCompactModern ? accentG : 24, isCompactModern ? accentB : 39);
    const shopNameLines = pdf.splitTextToSize(txt(firm.shopDetails.name), leftColW);
    for (const ln of shopNameLines) {
        pdf.text(ln, margin, leftY + 3);
        leftY += isA5 ? 5 : 6;
    }

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(smallFont);
    pdf.setTextColor(75, 85, 99);
    if (firm.shopDetails.address) {
        const addrLines = pdf.splitTextToSize(txt(firm.shopDetails.address), leftColW);
        for (const ln of addrLines) {
            pdf.text(ln, margin, leftY + 2);
            leftY += lineH - 0.5;
        }
    }
    const contactLine = [
        firm.shopDetails.phone ? `Ph: ${firm.shopDetails.phone}` : '',
        firm.shopDetails.email || '',
    ].filter(Boolean).join('  |  ');
    if (contactLine) {
        pdf.text(txt(contactLine), margin, leftY + 2);
        leftY += lineH;
    }
    // Mandatory GSTIN
    if (firm.shopDetails.gstin) {
        pdf.setFont('helvetica', 'bold');
        pdf.setTextColor(17, 24, 39);
        pdf.text(txt(`GSTIN: ${firm.shopDetails.gstin}`), margin, leftY + 2);
        leftY += lineH;
    }

    // Right Header Block
    if (showCopyBadge && doc.copyLabel) {
        const copyText = txt(doc.copyLabel.toUpperCase());
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(isA5 ? 6.5 : 7.5);
        const copyBadgeW = pdf.getTextWidth(copyText) + 5;
        const copyBadgeH = isA5 ? 4.4 : 5;
        pdf.setDrawColor(107, 114, 128);
        pdf.setLineWidth(0.25);
        pdf.roundedRect(rightColX - copyBadgeW, rightY, copyBadgeW, copyBadgeH, 0.8, 0.8, 'S');
        pdf.setTextColor(55, 65, 81);
        pdf.text(copyText, rightColX - copyBadgeW / 2, rightY + (isA5 ? 3.1 : 3.5), { align: 'center' });
        rightY += copyBadgeH + 2;
    }

    if (isCompactModern) {
        const badgeText = txt(doc.documentTitle.toUpperCase());
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(isA5 ? 8.5 : 10);
        const badgeW = pdf.getTextWidth(badgeText) + 7;
        pdf.setFillColor(accentR, accentG, accentB);
        pdf.roundedRect(rightColX - badgeW, rightY, badgeW, 6.5, 1.2, 1.2, 'F');
        pdf.setTextColor(255, 255, 255);
        pdf.text(badgeText, rightColX - badgeW / 2, rightY + 4.4, { align: 'center' });
        rightY += 10;
    } else {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(isA5 ? 12 : 15);
        pdf.setTextColor(accentR, accentG, accentB);
        pdf.text(txt(doc.documentTitle.toUpperCase()), rightColX, rightY + 4, { align: 'right' });
        rightY += 8.5;
    }

    if (doc.compositionDeclaration) {
        pdf.setFont('helvetica', 'italic');
        pdf.setFontSize(smallFont - 0.8);
        pdf.setTextColor(75, 85, 99);
        const declLines = pdf.splitTextToSize(txt(doc.compositionDeclaration), contentWidth * 0.4);
        for (const dl of declLines) {
            pdf.text(dl, rightColX, rightY, { align: 'right' });
            rightY += lineH - 0.8;
        }
        rightY += 0.5;
    }

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(isA5 ? 9 : 10.5);
    pdf.setTextColor(17, 24, 39);
    pdf.text(txt(`#${doc.documentNumber}`), rightColX, rightY, { align: 'right' });
    rightY += lineH;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(smallFont);
    pdf.setTextColor(75, 85, 99);
    pdf.text(formattedDate, rightColX, rightY, { align: 'right' });
    rightY += lineH;

    y = Math.max(leftY, rightY) + 3;
    pdf.setDrawColor(isCompactModern ? 220 : accentR, isCompactModern ? 224 : accentG, isCompactModern ? 230 : accentB);
    pdf.setLineWidth(isCompactModern ? 0.3 : 0.6);
    pdf.line(margin, y, margin + contentWidth, y);
    y += 5;

    // Billed To, Shipped To, Transport & Dispatch, and Vehicle Details
    const partyColW = contentWidth * 0.48;
    const partyRightX = margin + contentWidth * 0.52;
    let billedY = y;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(smallFont - 0.5);
    pdf.setTextColor(120, 128, 140);
    pdf.text('BILLED TO', margin, billedY);
    billedY += lineH;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(isA5 ? 9.5 : 11);
    pdf.setTextColor(17, 24, 39);
    const custLines = pdf.splitTextToSize(txt(doc.customerName), partyColW);
    for (const ln of custLines) {
        pdf.text(ln, margin, billedY);
        billedY += lineH;
    }

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(smallFont);
    pdf.setTextColor(75, 85, 99);
    if (doc.customerPhone) {
        pdf.text(txt(doc.customerPhone), margin, billedY);
        billedY += lineH - 0.3;
    }
    if (doc.billingAddress) {
        const bLines = pdf.splitTextToSize(txt(doc.billingAddress), partyColW);
        for (const ln of bLines) {
            pdf.text(ln, margin, billedY);
            billedY += lineH - 0.3;
        }
    }
    if (doc.customerGst) {
        pdf.setFont('helvetica', 'bold');
        pdf.setTextColor(17, 24, 39);
        pdf.text(txt(`GSTIN: ${doc.customerGst}`), margin, billedY);
        billedY += lineH;
    }

    type SecondaryBlockDrawer = (colX: number, startY: number) => number;
    const secondaryBlocks: SecondaryBlockDrawer[] = [];

    if (showShippingBlock && doc.shippingAddress) {
        secondaryBlocks.push((colX, startY) => {
            let cy = startY;
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(120, 128, 140);
            pdf.text('SHIPPED TO', colX, cy);
            cy += lineH;

            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(isA5 ? 9.5 : 11);
            pdf.setTextColor(17, 24, 39);
            const sNameLines = pdf.splitTextToSize(txt(doc.customerName), partyColW);
            for (const ln of sNameLines) {
                pdf.text(ln, colX, cy);
                cy += lineH;
            }

            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont);
            pdf.setTextColor(75, 85, 99);
            const sLines = pdf.splitTextToSize(txt(doc.shippingAddress!), partyColW);
            for (const ln of sLines) {
                pdf.text(ln, colX, cy);
                cy += lineH - 0.3;
            }
            return cy;
        });
    }

    if (showTransportBlock) {
        secondaryBlocks.push((colX, startY) => {
            let cy = startY;
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(120, 128, 140);
            pdf.text('TRANSPORT & DISPATCH', colX, cy);
            cy += lineH;

            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont);
            pdf.setTextColor(55, 65, 81);
            if (doc.transporterName) {
                const tLines = pdf.splitTextToSize(txt(`Transporter: ${doc.transporterName}`), partyColW);
                for (const ln of tLines) {
                    pdf.text(ln, colX, cy);
                    cy += lineH - 0.3;
                }
            }
            if (doc.lrNumber) {
                const lrLines = pdf.splitTextToSize(txt(`LR / GR No.: ${doc.lrNumber}`), partyColW);
                for (const ln of lrLines) {
                    pdf.text(ln, colX, cy);
                    cy += lineH - 0.3;
                }
            }
            if (doc.dispatchVehicleNumber) {
                pdf.setFont('helvetica', 'bold');
                pdf.setTextColor(17, 24, 39);
                pdf.text(txt(`Dispatch Vehicle: ${doc.dispatchVehicleNumber}`), colX, cy);
                cy += lineH - 0.3;
            }
            return cy;
        });
    }

    if (showVehicleBlock) {
        secondaryBlocks.push((colX, startY) => {
            let cy = startY;
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(120, 128, 140);
            pdf.text('VEHICLE DETAILS', colX, cy);
            cy += lineH;

            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont);
            pdf.setTextColor(55, 65, 81);
            if (doc.saleCategory) {
                pdf.text(txt(doc.saleCategory.toUpperCase()), colX, cy);
                cy += lineH - 0.3;
            }
            if (doc.vehicleSummary) {
                const vLines = pdf.splitTextToSize(txt(doc.vehicleSummary), partyColW);
                for (const ln of vLines) {
                    pdf.text(ln, colX, cy);
                    cy += lineH - 0.3;
                }
            }
            if (doc.vehicleNumber) {
                pdf.setFont('helvetica', 'bold');
                pdf.setTextColor(17, 24, 39);
                pdf.text(txt(doc.vehicleNumber), colX, cy);
                cy += lineH - 0.3;
            }
            if (doc.vehicleModel) {
                pdf.setFont('helvetica', 'normal');
                pdf.setTextColor(75, 85, 99);
                pdf.text(txt(doc.vehicleModel), colX, cy);
                cy += lineH - 0.3;
            }
            return cy;
        });
    }

    const row1RightY = secondaryBlocks[0] ? secondaryBlocks[0](partyRightX, y) : y;
    y = Math.max(billedY, row1RightY) + 4;

    if (secondaryBlocks.length > 1) {
        const row2LeftY = secondaryBlocks[1](margin, y);
        const row2RightY = secondaryBlocks[2] ? secondaryBlocks[2](partyRightX, y) : y;
        y = Math.max(row2LeftY, row2RightY) + 4;
    }

    // ── Dynamic Table Columns ──
    interface ColDef {
        key: 'desc' | 'hsn' | 'qty' | 'rate' | 'disc' | 'net';
        label: string;
        width: number;
        align: 'left' | 'center' | 'right';
    }

    const hsnW = fields.showHsnSac ? (isA5 ? 16 : 22) : 0;
    const qtyW = isA5 ? 10 : 13;
    const rateW = isA5 ? 21 : 27;
    const discW = fields.showItemDiscount ? (isA5 ? 19 : 24) : 0;
    const netW = isA5 ? 24 : 30;
    const descW = contentWidth - hsnW - qtyW - rateW - discW - netW;

    const cols: ColDef[] = [
        { key: 'desc', label: 'ITEM DESCRIPTION', width: descW, align: 'left' },
        ...(fields.showHsnSac ? [{ key: 'hsn' as const, label: 'HSN/SAC', width: hsnW, align: 'center' as const }] : []),
        { key: 'qty', label: 'QTY', width: qtyW, align: 'center' },
        { key: 'rate', label: 'RATE', width: rateW, align: 'right' },
        ...(fields.showItemDiscount ? [{ key: 'disc' as const, label: 'DISCOUNT', width: discW, align: 'right' as const }] : []),
        { key: 'net', label: 'NET AMOUNT', width: netW, align: 'right' },
    ];

    const colPositions: { col: ColDef; x: number }[] = [];
    let cx = margin;
    for (const col of cols) {
        colPositions.push({ col, x: cx });
        cx += col.width;
    }

    const drawTableHeader = () => {
        const headerH = isA5 ? 6.5 : 7.5;
        if (isCompactModern) {
            pdf.setFillColor(accentR, accentG, accentB);
            pdf.rect(margin, y, contentWidth, headerH, 'F');
            pdf.setTextColor(255, 255, 255);
        } else {
            pdf.setFillColor(245, 247, 250);
            pdf.rect(margin, y, contentWidth, headerH, 'F');
            pdf.setDrawColor(accentR, accentG, accentB);
            pdf.setLineWidth(0.5);
            pdf.line(margin, y + headerH, margin + contentWidth, y + headerH);
            pdf.setTextColor(31, 41, 55);
        }

        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        for (const { col, x } of colPositions) {
            const textX = col.align === 'left'
                ? x + 1.5
                : col.align === 'center'
                    ? x + col.width / 2
                    : x + col.width - 1.5;
            pdf.text(col.label, textX, y + headerH - 2.2, { align: col.align });
        }
        y += headerH + 1.5;
    };

    drawTableHeader();

    // Table Rows with automatic pagination & repeated table headers
    for (let idx = 0; idx < doc.items.length; idx++) {
        const item = doc.items[idx];
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(baseFont);
        const nameLines = pdf.splitTextToSize(txt(item.name), descW - 3);

        const subLines: string[] = [];
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont - 0.5);
        if (item.specs) subLines.push(...pdf.splitTextToSize(txt(item.specs), descW - 3));
        if (fields.showSerialNumbers && item.serialNumbers) {
            subLines.push(...pdf.splitTextToSize(txt(`SN: ${item.serialNumbers}`), descW - 3));
        }
        if (item.buybackDetails) {
            subLines.push(...pdf.splitTextToSize(txt(`Old Battery: ${item.buybackDetails}`), descW - 3));
        }
        if (item.notes) {
            subLines.push(...pdf.splitTextToSize(txt(`Note: ${item.notes}`), descW - 3));
        }

        const rowH = Math.max(
            lineH + 2.2,
            nameLines.length * (lineH - 0.3) + subLines.length * (lineH - 0.8) + 2.8
        );

        ensureSpace(rowH + 2, drawTableHeader);

        if (isCompactModern && idx % 2 === 1) {
            pdf.setFillColor(249, 250, 251);
            pdf.rect(margin, y - 0.8, contentWidth, rowH, 'F');
        }

        let itemTextY = y + 3;
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(baseFont);
        pdf.setTextColor(17, 24, 39);
        for (const ln of nameLines) {
            pdf.text(ln, margin + 1.5, itemTextY);
            itemTextY += lineH - 0.3;
        }
        if (subLines.length > 0) {
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(100, 110, 125);
            for (const sl of subLines) {
                pdf.text(sl, margin + 1.5, itemTextY);
                itemTextY += lineH - 0.8;
            }
        }

        // Other columns aligned to top of row
        const topRowY = y + 3;
        for (const { col, x } of colPositions) {
            if (col.key === 'desc') continue;
            const textX = col.align === 'center' ? x + col.width / 2 : x + col.width - 1.5;
            pdf.setFont('helvetica', col.key === 'net' ? 'bold' : 'normal');
            pdf.setFontSize(col.key === 'hsn' ? smallFont - 0.3 : baseFont);
            pdf.setTextColor(col.key === 'disc' && item.discountAmount > 0 ? 200 : 31, col.key === 'disc' && item.discountAmount > 0 ? 35 : 41, col.key === 'disc' && item.discountAmount > 0 ? 35 : 55);

            let cellText = '';
            if (col.key === 'hsn') cellText = txt(item.hsnCode || '-');
            if (col.key === 'qty') cellText = String(item.quantity);
            if (col.key === 'rate') cellText = cur(item.unitPrice);
            if (col.key === 'disc') {
                cellText = item.discountAmount > 0 ? `-${cur(item.discountAmount)}` : '-';
            }
            if (col.key === 'net') {
                cellText = `${item.isBuyback ? '-' : ''}${cur(Math.abs(item.netAmount))}`;
            }
            pdf.text(cellText, textX, topRowY, { align: col.align });
        }

        y += rowH;
        pdf.setDrawColor(229, 231, 235);
        pdf.setLineWidth(0.2);
        pdf.line(margin, y - 0.8, margin + contentWidth, y - 0.8);
    }

    // ── Totals & Mandatory GST Breakup ──
    y += 4;
    const totalsBoxW = contentWidth * (isA5 ? 0.56 : 0.48);
    const totalsX = margin + contentWidth - totalsBoxW;

    const addTotalRow = (label: string, value: string, bold = false, color: [number, number, number] = [55, 65, 81], fontSize = baseFont) => {
        ensureSpace(lineH + 1);
        pdf.setFont('helvetica', bold ? 'bold' : 'normal');
        pdf.setFontSize(fontSize);
        pdf.setTextColor(color[0], color[1], color[2]);
        pdf.text(txt(label), totalsX, y);
        pdf.text(txt(value), margin + contentWidth, y, { align: 'right' });
        y += lineH;
    };

    if (doc.kind !== 'service') {
        addTotalRow(
            doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Items Total' : 'Items Total (Incl. GST)') : 'Gross Subtotal',
            cur(doc.itemsTotal)
        );
        if (doc.totalItemDiscount > 0) {
            addTotalRow('Item Discounts', `- ${cur(doc.totalItemDiscount)}`, false, [200, 35, 35]);
        }
        addTotalRow(
            doc.priceIncludesTax ? (doc.taxRegime === 'Composition' ? 'Subtotal' : 'Subtotal (Incl. GST)') : 'Net Subtotal',
            cur(doc.netSubtotal),
            true,
            [17, 24, 39]
        );
    }
    if (doc.additionalCharges) {
        addTotalRow(doc.additionalCharges.description, `+ ${cur(doc.additionalCharges.amount)}`);
    }
    if (doc.clubBuybackDiscount) {
        if (doc.buybackTotal < 0 || doc.overallDiscountAmount > 0) {
            addTotalRow('Buyback & Discount', `- ${cur(Math.abs(doc.buybackTotal) + doc.overallDiscountAmount)}`, false, [200, 35, 35]);
        }
    } else {
        if (doc.buybackTotal < 0) {
            addTotalRow('Buyback Credit', `- ${cur(Math.abs(doc.buybackTotal))}`, false, [22, 130, 65]);
        }
        if (doc.overallDiscountAmount > 0) {
            addTotalRow('Overall Discount', `- ${cur(doc.overallDiscountAmount)}`, false, [200, 35, 35]);
        }
    }
    if (doc.pointsValue > 0) {
        addTotalRow(`Loyalty Points (${doc.redeemedPoints})`, `- ${cur(doc.pointsValue)}`, false, [37, 99, 235]);
    }

    if (doc.priceIncludesTax && doc.taxRegime === 'Regular' && doc.taxAmount !== 0) {
        addTotalRow('Taxable Value', cur(doc.taxableValue));
    }

    if (doc.taxRegime === 'Regular' && doc.taxAmount > 0) {
        if (doc.placeOfSupplyLabel) {
            addTotalRow('Place of Supply', doc.placeOfSupplyLabel, false, [100, 110, 125], smallFont);
        }
        const prefix = doc.priceIncludesTax ? '' : '+ ';
        for (const row of doc.gstRows) {
            addTotalRow(row.label, `${prefix}${cur(row.amount)}`);
        }
    } else if (doc.kind !== 'service' && doc.taxRegime !== 'Composition') {
        addTotalRow('Tax', cur(0));
    }

    // Grand Total line
    ensureSpace(12);
    pdf.setDrawColor(accentR, accentG, accentB);
    pdf.setLineWidth(0.6);
    pdf.line(totalsX, y - 1.5, margin + contentWidth, y - 1.5);
    y += 2;
    addTotalRow('Total', cur(doc.total), true, [17, 24, 39], isA5 ? 10.5 : 12);

    if (fields.showAmountInWords) {
        pdf.setFont('helvetica', 'italic');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        const wordLines = pdf.splitTextToSize(txt(`(${doc.amountInWords})`), totalsBoxW);
        for (const wl of wordLines) {
            ensureSpace(lineH);
            pdf.text(wl, margin + contentWidth, y - 0.5, { align: 'right' });
            y += lineH - 0.6;
        }
    }

    // ── Footer Section: Bank Details, UPI QR, Payments, Balance Due, Signatory ──
    y += 4;
    const footerLeftW = contentWidth * 0.58;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(smallFont);
    const noteLines: string[] = doc.notes ? pdf.splitTextToSize(txt(doc.notes), footerLeftW) : [];
    // Reserve the whole block up front: both footer columns share one start line,
    // so they cannot be broken independently without losing content off the page.
    const estimatedFooterH = 9
        + (fields.showUpiQr && options.qrDataUrl ? (isA5 ? 22 : 26) : 0)
        + (showBankBlock ? lineH * 7 : 0)
        + (noteLines.length > 0 ? lineH * Math.min(noteLines.length + 1, 12) : 0)
        + (doc.kind !== 'quotation' && doc.kind !== 'service' ? lineH * (doc.payments.length + 2) : 0);
    ensureSpace(Math.min(Math.max(36, estimatedFooterH), pageHeight - margin - bottomMargin));
    pdf.setDrawColor(229, 231, 235);
    pdf.setLineWidth(0.3);
    pdf.line(margin, y, margin + contentWidth, y);
    y += 5;

    const footerStartY = y;
    let fLeftY = footerStartY;
    let fRightY = footerStartY;

    // UPI QR
    if (fields.showUpiQr && options.qrDataUrl) {
        const qrSize = isA5 ? 18 : 22;
        if (safeAddImage(pdf, options.qrDataUrl, margin, fLeftY, qrSize, qrSize)) {
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(smallFont);
            pdf.setTextColor(17, 24, 39);
            pdf.text('Scan to Pay', margin + qrSize + 3, fLeftY + 5);
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(smallFont - 0.5);
            pdf.setTextColor(75, 85, 99);
            if (firm.financials.upiId) {
                pdf.text(txt(`UPI: ${firm.financials.upiId}`), margin + qrSize + 3, fLeftY + 9.5);
            }
            pdf.text(txt(`Amount: ${cur(doc.amountPayable)}`), margin + qrSize + 3, fLeftY + 13.5);
            fLeftY += qrSize + 4;
        }
    }

    // Bank Details
    if (showBankBlock) {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        pdf.text('BANK DETAILS', margin, fLeftY);
        fLeftY += lineH - 0.4;

        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont);
        pdf.setTextColor(31, 41, 55);
        const bankRows = [
            template.bankDetails.bankName ? `Bank: ${template.bankDetails.bankName}` : '',
            template.bankDetails.accountHolderName ? `A/C Holder: ${template.bankDetails.accountHolderName}` : '',
            template.bankDetails.accountNumber ? `A/C No: ${template.bankDetails.accountNumber}` : '',
            template.bankDetails.ifscCode ? `IFSC: ${template.bankDetails.ifscCode}` : '',
            template.bankDetails.branchName ? `Branch: ${template.bankDetails.branchName}` : '',
        ].filter(Boolean);

        for (const br of bankRows) {
            const bLines = pdf.splitTextToSize(txt(br), footerLeftW);
            for (const bl of bLines) {
                pdf.text(bl, margin, fLeftY);
                fLeftY += lineH - 0.6;
            }
        }
        fLeftY += 2;
    }

    // Notes
    if (doc.notes) {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        pdf.text('NOTES', margin, fLeftY);
        fLeftY += lineH - 0.4;
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont);
        pdf.setTextColor(55, 65, 81);
        for (const nl of noteLines) {
            if (fLeftY > pageHeight - bottomMargin) {
                pdf.addPage([pageWidth, pageHeight], 'p');
                fLeftY = margin + lineH;
                fRightY = margin + lineH;
            }
            pdf.text(nl, margin, fLeftY);
            fLeftY += lineH - 0.6;
        }
        fLeftY += 2;
    }

    // Payment Details
    if (doc.kind !== 'quotation' && doc.kind !== 'service') {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        pdf.text('PAYMENT DETAILS', margin, fLeftY);
        fLeftY += lineH - 0.4;
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont);
        pdf.setTextColor(55, 65, 81);
        if (doc.payments.length > 0) {
            for (const p of doc.payments) {
                pdf.text(txt(`Paid via ${p.method}: ${cur(p.amount)}${p.referenceNumber ? ` (Ref: ${p.referenceNumber})` : ''}`), margin, fLeftY);
                fLeftY += lineH - 0.5;
            }
        } else {
            pdf.text('No payment recorded.', margin, fLeftY);
            fLeftY += lineH - 0.5;
        }
    }

    // Right Column: Balance Due & Authorized Signatory
    if (doc.kind !== 'quotation' && doc.kind !== 'service') {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        pdf.text('BALANCE DUE', rightColX, fRightY, { align: 'right' });
        fRightY += lineH;

        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(isA5 ? 10 : 11.5);
        if (doc.balanceDue <= 0) {
            pdf.setTextColor(22, 130, 65);
        } else {
            pdf.setTextColor(200, 35, 35);
        }
        pdf.text(cur(doc.balanceDue), rightColX, fRightY, { align: 'right' });
        fRightY += lineH + 2;
    }

    if (fields.showSignature) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont - 0.3);
        pdf.setTextColor(100, 110, 125);
        pdf.text(txt(`For ${firm.shopDetails.name}`), rightColX, fRightY, { align: 'right' });
        fRightY += 3;

        const sigH = isA5 ? 10 : 13;
        const sigW = isA5 ? 28 : 34;
        if (!safeAddImage(pdf, template.signatoryImage, rightColX - sigW, fRightY, sigW, sigH)) {
            pdf.setDrawColor(156, 163, 175);
            pdf.setLineWidth(0.3);
            pdf.line(rightColX - sigW, fRightY + sigH - 2, rightColX, fRightY + sigH - 2);
        }
        fRightY += sigH + 2.5;

        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont);
        pdf.setTextColor(31, 41, 55);
        pdf.text(txt(template.signatoryLabel), rightColX, fRightY, { align: 'right' });
        fRightY += lineH;
    }

    y = Math.max(fLeftY, fRightY) + 4;

    // Terms & Conditions
    if (fields.showTerms) {
        const termLines = pdf.splitTextToSize(termsText, contentWidth);
        ensureSpace(termLines.length * (lineH - 0.6) + 8);
        pdf.setDrawColor(229, 231, 235);
        pdf.setLineWidth(0.2);
        pdf.line(margin, y, margin + contentWidth, y);
        y += 4;
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(smallFont - 0.5);
        pdf.setTextColor(100, 110, 125);
        pdf.text('TERMS & CONDITIONS:', margin, y);
        y += lineH - 0.5;
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(smallFont - 0.5);
        for (const tl of termLines) {
            ensureSpace(lineH);
            pdf.text(tl, margin, y);
            y += lineH - 0.8;
        }
        y += 2;
    }

    ensureSpace(6);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(baseFont);
    pdf.setTextColor(31, 41, 55);
    pdf.text('Thank you for your business!', pageWidth / 2, y + 2, { align: 'center' });

    // Page Numbers on Sheet PDFs (per copy)
    const copyEndPage = pdf.getNumberOfPages();
    const copyPageCount = copyEndPage - copyStartPage + 1;
    for (let pageNum = copyStartPage; pageNum <= copyEndPage; pageNum++) {
        pdf.setPage(pageNum);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7);
        pdf.setTextColor(140, 145, 155);
        pdf.text(`Page ${pageNum - copyStartPage + 1} of ${copyPageCount}`, pageWidth - margin, pageHeight - 5, { align: 'right' });
    }
}

/**
 * Programmatically builds a crisp vector jsPDF document for A4, A5, 80mm, or 58mm paper
 * with selectable text, automatic page breaks, repeated table headers, optional multi-copy
 * CGST Rule 48 output, and safe INR formatting. Stamps every page when cancelled.
 */
export function generateInvoicePdf(
    doc: InvoiceDocumentData,
    firm: Firm,
    templateInput?: Partial<InvoiceTemplateConfig>,
    options: GenerateInvoicePdfOptions = {}
): jsPDF {
    const template = resolveInvoiceTemplate(templateInput ?? firm.invoiceTemplate);
    const paperSize = options.paperSize ?? template.paperSize;
    const meta = PAPER_SIZE_META[paperSize];
    const pageWidth = meta.widthMm;
    const pageHeight = meta.heightMm ?? 297;

    const pdf = new jsPDF({
        orientation: 'p',
        unit: 'mm',
        format: [pageWidth, pageHeight],
        compress: true,
    });

    const eligibleForCopyLabels = supportsGstCopyLabels(doc, paperSize);
    const copyDocs: InvoiceDocumentData[] =
        options.copyTypes && options.copyTypes.length > 0 && eligibleForCopyLabels
            ? options.copyTypes.map(ct => ({
                  ...doc,
                  copyLabel: INVOICE_COPY_LABELS[ct],
              }))
            : [doc];

    copyDocs.forEach((copyDoc, index) => {
        drawSingleCopyIntoPdf(
            pdf,
            copyDoc,
            firm,
            template,
            { paperSize, qrDataUrl: options.qrDataUrl },
            index === 0
        );
    });

    const { cancellation } = doc;
    if (!cancellation) return pdf;
    const note = sanitizePdfText(formatCancellationNote(cancellation));
    for (let page = 1; page <= pdf.getNumberOfPages(); page++) {
        pdf.setPage(page);
        const w = pdf.internal.pageSize.getWidth();
        const h = pdf.internal.pageSize.getHeight();
        pdf.setTextColor(200, 30, 30);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(w * 0.3);
        pdf.saveGraphicsState();
        pdf.setGState(pdf.GState({ opacity: 0.2 }));
        pdf.text('CANCELLED', w / 2, h / 2, { align: 'center' });
        pdf.restoreGraphicsState();
        const noteSize = Math.max(6, w * 0.04);
        pdf.setFontSize(noteSize);
        const lines: string[] = pdf.splitTextToSize(note, w * 0.7);
        // Grows upwards from the bottom-left margin, clear of totals and the page number.
        pdf.text(lines, w * 0.06, h - 3 - (lines.length - 1) * noteSize * 0.41);
    }
    return pdf;
}

export interface InvoicePdfFile {
    pdf: jsPDF;
    file: File;
    filename: string;
}

/** Builds the canonical invoice/receipt PDF used by both download and sharing. */
export async function createInvoicePdfFile(
    doc: InvoiceDocumentData,
    firm: Firm,
    templateInput?: Partial<InvoiceTemplateConfig>,
    options: { paperSize?: InvoicePaperSize; filename?: string; copyTypes?: SingleInvoiceCopyType[] } = {}
): Promise<InvoicePdfFile> {
    const template = resolveInvoiceTemplate(templateInput ?? firm.invoiceTemplate);
    let qrDataUrl: string | null = null;
    if (template.fields.showUpiQr) {
        const uri = buildInvoiceUpiLink(doc, firm);
        if (uri) qrDataUrl = await generateUpiQrDataUrl({ uri }).catch(() => null);
    }

    const pdf = generateInvoicePdf(doc, firm, template, {
        paperSize: options.paperSize,
        qrDataUrl,
        copyTypes: options.copyTypes,
    });
    const safeDocNum = doc.documentNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = (options.filename || `invoice-${safeDocNum}.pdf`).replace(/[\\/:*?"<>|]/g, '_');
    const file = new File([pdf.output('blob')], filename, { type: 'application/pdf' });
    return { pdf, file, filename };
}
