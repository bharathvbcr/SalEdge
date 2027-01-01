import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';
import { Customer, Firm, InvoicePaperSize, InvoiceTemplateConfig, SingleInvoiceCopyType } from '../types.ts';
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
    options: { paperSize: InvoicePaperSize; filename: string; copyTypes?: SingleInvoiceCopyType[] }
): Promise<GeneratedPdfResult> {
    if (hasUnsupportedPdfText({ doc, shopDetails: firm.shopDetails, template })) {
        const element = document.getElementById('receipt-content');
        if (element) return createElementPdfFile(element, options.filename, options.paperSize);
    }
    return createInvoicePdfFile(doc, firm, template, options);
}
