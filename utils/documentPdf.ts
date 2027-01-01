import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas';
import { Customer, Firm, InvoicePaperSize, InvoiceTemplateConfig, PaymentVoucher } from '../types.ts';
import type { PartyLedgerEntry } from './partyLedger.ts';
import { createInvoicePdfFile } from './invoicePdfGenerator.ts';
import { hasUnsupportedPdfText, InvoiceDocumentData, PAPER_SIZE_META, sanitizePdfText } from './invoiceTemplate.ts';

export interface GeneratedPdfResult {
    pdf: jsPDF;
    file: File;
    filename: string;
}

function pdfToFile(pdf: jsPDF, filename: string): File {
    const blob = pdf.output('blob');
    return new File([blob], filename, { type: 'application/pdf' });
}

export function createLedgerPdf(
    customer: Customer,
    statementData: Pick<PartyLedgerEntry, 'date' | 'description' | 'debit' | 'credit' | 'balance'>[],
    firm?: Firm
): GeneratedPdfResult {
    const pdf = new jsPDF('p', 'mm', 'a4');
    const margin = 14;
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const currency = firm?.financials.currencySymbol || 'Rs.';
    const safeCurrency = sanitizePdfText(currency).trim();
    let y = margin;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(15);
    pdf.text(sanitizePdfText(firm?.shopDetails.name || 'SalEdge'), margin, y);
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    if (firm?.shopDetails.address) {
        const addrLines = pdf.splitTextToSize(sanitizePdfText(firm.shopDetails.address), pageWidth - margin * 2);
        pdf.text(addrLines, margin, y);
        y += addrLines.length * 4 + 2;
    }
    if (firm?.shopDetails.phone) {
        pdf.text(`Phone: ${firm.shopDetails.phone}`, margin, y);
        y += 5;
    }

    pdf.setDrawColor(200, 200, 200);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 7;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.text('STATEMENT OF ACCOUNT (LEDGER)', margin, y);
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(10);
    pdf.text(sanitizePdfText(`Customer: ${customer.name}`), margin, y);
    pdf.text(`Date: ${new Date().toLocaleDateString('en-IN')}`, pageWidth - margin, y, { align: 'right' });
    y += 5;
    if (customer.phone) {
        pdf.text(`Phone: ${customer.phone}`, margin, y);
    }
    pdf.text(`Closing Balance Due: ${safeCurrency} ${customer.totalDue.toFixed(2)}`, pageWidth - margin, y, { align: 'right' });
    y += 8;

    // Table header
    const colDate = margin;
    const colDesc = margin + 26;
    const colDebit = pageWidth - margin - 52;
    const colCredit = pageWidth - margin - 26;
    const colBal = pageWidth - margin;

    const drawHeader = () => {
        pdf.setFillColor(243, 244, 246);
        pdf.rect(margin, y - 4, pageWidth - margin * 2, 7, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(9);
        pdf.text('Date', colDate + 1, y);
        pdf.text('Description', colDesc, y);
        pdf.text('Debit', colDebit, y, { align: 'right' });
        pdf.text('Credit', colCredit, y, { align: 'right' });
        pdf.text('Balance', colBal - 1, y, { align: 'right' });
        y += 6;
        pdf.setFont('helvetica', 'normal');
    };

    drawHeader();

    for (const row of statementData) {
        const descLines = pdf.splitTextToSize(sanitizePdfText(row.description), colDebit - colDesc - 18);
        const rowHeight = Math.max(6, descLines.length * 4.5 + 2);
        if (y + rowHeight > pageHeight - 22) {
            pdf.addPage();
            y = margin;
            drawHeader();
        }
        pdf.setFontSize(8.5);
        pdf.text(new Date(row.date).toLocaleDateString('en-IN'), colDate + 1, y);
        pdf.text(descLines, colDesc, y);
        pdf.text(row.debit > 0 ? row.debit.toFixed(2) : '-', colDebit, y, { align: 'right' });
        pdf.text(row.credit > 0 ? row.credit.toFixed(2) : '-', colCredit, y, { align: 'right' });
        pdf.text(row.balance.toFixed(2), colBal - 1, y, { align: 'right' });
        y += rowHeight;
    }

    y += 4;
    pdf.setDrawColor(180, 180, 180);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    const closingBalance = statementData.length > 0
        ? statementData[statementData.length - 1].balance
        : customer.totalDue;
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text(
        `Closing Balance: ${safeCurrency} ${closingBalance.toFixed(2)}`,
        pageWidth - margin,
        y,
        { align: 'right' }
    );

    const safeName = customer.name.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'customer';
    const filename = `ledger-${safeName}.pdf`;
    return { pdf, file: pdfToFile(pdf, filename), filename };
}

export interface PaymentReceiptPdfOptions {
    partyPhone?: string;
    partyAddress?: string;
    partyGstin?: string;
}

/**
 * Generates an A4 Payment Receipt (for customer Receipt vouchers) or Payment
 * Voucher (for supplier Payment vouchers) including bill-by-bill allocations.
 */
export function createPaymentReceiptPdf(
    voucher: PaymentVoucher,
    firm?: Firm,
    options?: PaymentReceiptPdfOptions,
): GeneratedPdfResult {
    const pdf = new jsPDF('p', 'mm', 'a4');
    const margin = 14;
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const currency = firm?.financials.currencySymbol || 'Rs.';
    const safeCurrency = sanitizePdfText(currency).trim() || 'Rs.';
    let y = margin;

    // Shop header
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(15);
    pdf.text(sanitizePdfText(firm?.shopDetails.name || 'SalEdge'), margin, y);
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    if (firm?.shopDetails.address) {
        const addrLines = pdf.splitTextToSize(sanitizePdfText(firm.shopDetails.address), pageWidth - margin * 2);
        pdf.text(addrLines, margin, y);
        y += addrLines.length * 4 + 1;
    }
    const shopMeta = [
        firm?.shopDetails.phone ? `Phone: ${firm.shopDetails.phone}` : '',
        firm?.shopDetails.gstin ? `GSTIN: ${firm.shopDetails.gstin}` : '',
    ].filter(Boolean).join('  |  ');
    if (shopMeta) {
        pdf.text(sanitizePdfText(shopMeta), margin, y);
        y += 5;
    }

    pdf.setDrawColor(200, 200, 200);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 8;

    // Document title & voucher meta
    const docTitle = voucher.type === 'Receipt' ? 'PAYMENT RECEIPT' : 'PAYMENT VOUCHER';
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(13);
    pdf.text(docTitle, margin, y);
    pdf.setFontSize(10);
    pdf.text(`Voucher #: ${sanitizePdfText(voucher.id)}`, pageWidth - margin, y, { align: 'right' });
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9.5);
    const formattedDate = Number.isNaN(Date.parse(voucher.date))
        ? voucher.date
        : new Date(voucher.date).toLocaleDateString('en-IN');
    pdf.text(`Date: ${sanitizePdfText(formattedDate)}`, pageWidth - margin, y, { align: 'right' });

    const partyLabel = voucher.type === 'Receipt' ? 'Received From' : 'Paid To';
    pdf.setFont('helvetica', 'bold');
    pdf.text(sanitizePdfText(`${partyLabel}: ${voucher.partyName}`), margin, y);
    y += 5;

    pdf.setFont('helvetica', 'normal');
    if (options?.partyPhone) {
        pdf.text(`Phone: ${sanitizePdfText(options.partyPhone)}`, margin, y);
        y += 4.5;
    }
    if (options?.partyGstin) {
        pdf.text(`GSTIN: ${sanitizePdfText(options.partyGstin)}`, margin, y);
        y += 4.5;
    }
    if (options?.partyAddress) {
        const partyAddrLines = pdf.splitTextToSize(sanitizePdfText(options.partyAddress), pageWidth - margin * 2 - 40);
        pdf.text(partyAddrLines, margin, y);
        y += partyAddrLines.length * 4 + 1;
    }

    y += 3;

    // Payment summary box
    pdf.setFillColor(243, 244, 246);
    pdf.rect(margin, y, pageWidth - margin * 2, 16, 'F');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text(
        `Amount ${voucher.type === 'Receipt' ? 'Received' : 'Paid'}: ${safeCurrency} ${voucher.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        margin + 4,
        y + 6.5,
    );
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    const methodLine = [
        `Payment Mode: ${voucher.method}`,
        voucher.referenceNumber ? `Ref No.: ${voucher.referenceNumber}` : '',
    ].filter(Boolean).join('   |   ');
    pdf.text(sanitizePdfText(methodLine), margin + 4, y + 12.5);
    y += 22;

    // Bill-by-bill allocations table
    const allocations = Array.isArray(voucher.allocations) && voucher.allocations.length > 0
        ? voucher.allocations
        : [{ type: 'On Account' as const, amount: voucher.amount }];

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text('Settlement Breakdown', margin, y);
    y += 5;

    const colType = margin;
    const colRef = margin + 42;
    const colAmt = pageWidth - margin;

    const drawAllocHeader = () => {
        pdf.setFillColor(243, 244, 246);
        pdf.rect(margin, y - 4, pageWidth - margin * 2, 7, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(9);
        pdf.text('Allocation Type', colType + 2, y);
        pdf.text('Bill Reference', colRef, y);
        pdf.text('Amount', colAmt - 2, y, { align: 'right' });
        y += 6;
        pdf.setFont('helvetica', 'normal');
    };

    drawAllocHeader();

    for (const alloc of allocations) {
        if (y + 7 > pageHeight - 30) {
            pdf.addPage();
            y = margin;
            drawAllocHeader();
        }
        const refLabel = alloc.type === 'Against Bill'
            ? `${alloc.billType === 'Purchase' ? 'Purchase' : 'Invoice'} #${alloc.billNumber || alloc.billId || '-'}`
            : '-';
        pdf.setFontSize(9);
        pdf.text(sanitizePdfText(alloc.type), colType + 2, y);
        pdf.text(sanitizePdfText(refLabel), colRef, y);
        pdf.text(
            `${safeCurrency} ${alloc.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            colAmt - 2,
            y,
            { align: 'right' },
        );
        y += 6;
    }

    pdf.setDrawColor(180, 180, 180);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text(
        `Total: ${safeCurrency} ${voucher.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        colAmt - 2,
        y,
        { align: 'right' },
    );
    y += 8;

    if (voucher.notes) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(9);
        const noteLines = pdf.splitTextToSize(sanitizePdfText(`Notes: ${voucher.notes}`), pageWidth - margin * 2);
        pdf.text(noteLines, margin, y);
        y += noteLines.length * 4.5 + 6;
    }

    // Footer signature line
    const sigY = Math.max(y + 16, pageHeight - 34);
    pdf.setDrawColor(180, 180, 180);
    pdf.line(pageWidth - margin - 55, sigY, pageWidth - margin, sigY);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    pdf.text('Authorized Signatory', pageWidth - margin - 27.5, sigY + 4.5, { align: 'center' });
    pdf.text('Computer-generated payment receipt.', margin, sigY + 4.5);

    const safeParty = voucher.partyName.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'party';
    const prefix = voucher.type === 'Receipt' ? 'receipt' : 'payment';
    const filename = `${prefix}-${voucher.id.toLowerCase()}-${safeParty}.pdf`;
    return { pdf, file: pdfToFile(pdf, filename), filename };
}

/**
 * Rasterises an on-screen receipt. Used only when the vector engine cannot draw
 * the text (its built-in fonts have no Indic glyphs); tall documents are sliced
 * across pages instead of running off the first one.
 */
export async function createElementPdfFile(
    element: HTMLElement,
    filename: string,
    paperSize: InvoicePaperSize = 'a4'
): Promise<GeneratedPdfResult> {
    const canvas = await html2canvas(element, {
        scale: 2,
        backgroundColor: '#ffffff',
        useCORS: true,
        onclone: (clonedDoc) => {
            const hiddenElements = clonedDoc.querySelectorAll('.print-hidden');
            hiddenElements.forEach((el) => {
                (el as HTMLElement).style.display = 'none';
            });
        },
    });
    const imgData = canvas.toDataURL('image/png');
    const { widthMm: pdfWidthMm, heightMm, marginMm: margin, isThermal } = PAPER_SIZE_META[paperSize];
    const contentWidth = pdfWidthMm - margin * 2;
    const contentHeight = (canvas.height * contentWidth) / canvas.width;
    // Thermal rolls are continuous, so the page simply grows to fit.
    const pageHeight = Math.max(heightMm ?? contentHeight + margin * 2, pdfWidthMm);
    const pdf = new jsPDF({ orientation: 'p', unit: 'mm', format: [pdfWidthMm, pageHeight] });
    const usable = pageHeight - margin * 2;
    for (let offset = 0; offset < contentHeight - 0.5; offset += usable) {
        if (offset > 0) pdf.addPage([pdfWidthMm, pageHeight], 'p');
        pdf.addImage(imgData, 'PNG', margin, margin - offset, contentWidth, contentHeight, 'receipt');
        pdf.setFillColor(255, 255, 255);
        pdf.rect(0, 0, pdfWidthMm, margin, 'F');
        pdf.rect(0, margin + usable, pdfWidthMm, margin, 'F');
    }
    return { pdf, file: pdfToFile(pdf, filename), filename };
}

/** The one PDF behind both "Download" and "Share" for bills and service receipts. */
export async function createReceiptPdfFile(
    doc: InvoiceDocumentData,
    firm: Firm,
    template: InvoiceTemplateConfig,
    options: { paperSize: InvoicePaperSize; filename: string }
): Promise<GeneratedPdfResult> {
    if (hasUnsupportedPdfText({ doc, shopDetails: firm.shopDetails, template })) {
        const element = document.getElementById('receipt-content');
        if (element) return createElementPdfFile(element, options.filename, options.paperSize);
    }
    return createInvoicePdfFile(doc, firm, template, options);
}
