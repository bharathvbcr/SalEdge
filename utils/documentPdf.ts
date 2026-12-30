import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';
import { Customer, Firm, ServiceJob } from '../types.ts';

export interface LedgerEntry {
    date: string;
    description: string;
    debit: number;
    credit: number;
    balance: number;
    ref?: string;
}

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
    statementData: LedgerEntry[],
    firm?: Firm
): GeneratedPdfResult {
    const pdf = new jsPDF('p', 'mm', 'a4');
    const margin = 14;
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const currency = firm?.financials.currencySymbol || 'Rs.';
    const safeCurrency = currency === '₹' ? 'Rs.' : currency;
    let y = margin;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(15);
    pdf.text(firm?.shopDetails.name || 'SalEdge', margin, y);
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    if (firm?.shopDetails.address) {
        const addrLines = pdf.splitTextToSize(firm.shopDetails.address, pageWidth - margin * 2);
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
    pdf.text(`Customer: ${customer.name}`, margin, y);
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
        const descLines = pdf.splitTextToSize(row.description, colDebit - colDesc - 18);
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

export function createServiceReceiptPdf(
    job: ServiceJob,
    firm?: Firm
): GeneratedPdfResult {
    const pdf = new jsPDF('p', 'mm', 'a5');
    const margin = 12;
    const pageWidth = pdf.internal.pageSize.getWidth();
    const safeCurrency = (firm?.financials.currencySymbol || 'Rs.') === '₹' ? 'Rs.' : (firm?.financials.currencySymbol || 'Rs.');
    let y = margin;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(14);
    pdf.text(firm?.shopDetails.name || 'SalEdge', pageWidth / 2, y, { align: 'center' });
    y += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    if (firm?.shopDetails.address) {
        const addrLines = pdf.splitTextToSize(firm.shopDetails.address, pageWidth - margin * 2);
        pdf.text(addrLines, pageWidth / 2, y, { align: 'center' });
        y += addrLines.length * 4 + 2;
    }
    if (firm?.shopDetails.phone) {
        pdf.text(`Ph: ${firm.shopDetails.phone}`, pageWidth / 2, y, { align: 'center' });
        y += 5;
    }

    pdf.setDrawColor(180, 180, 180);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text('SERVICE RECEIPT', pageWidth / 2, y, { align: 'center' });
    y += 8;

    pdf.setFontSize(9.5);
    const addRow = (label: string, value: string) => {
        pdf.setFont('helvetica', 'bold');
        pdf.text(`${label}:`, margin, y);
        pdf.setFont('helvetica', 'normal');
        const valLines = pdf.splitTextToSize(value || '-', pageWidth - margin * 2 - 32);
        pdf.text(valLines, margin + 32, y);
        y += Math.max(5.5, valLines.length * 4.5 + 1);
    };

    addRow('Job ID', job.id);
    addRow('Date', new Date().toLocaleDateString('en-IN'));
    addRow('Customer', job.customerName);
    addRow('Phone', job.customerPhone || '-');
    addRow('Vehicle', job.vehicleDetails || '-');
    addRow('Status', job.status);

    y += 3;
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    pdf.setFont('helvetica', 'bold');
    pdf.text('Service Description', margin, y);
    pdf.text('Amount', pageWidth - margin, y, { align: 'right' });
    y += 6;

    pdf.setFont('helvetica', 'normal');
    const issueLines = pdf.splitTextToSize(job.issueDescription || 'Service', pageWidth - margin * 2 - 30);
    pdf.text(issueLines, margin, y);
    pdf.text(
        `${safeCurrency} ${(job.chargeAmount ?? 0).toFixed(2)}`,
        pageWidth - margin,
        y,
        { align: 'right' }
    );
    y += Math.max(6, issueLines.length * 4.5 + 2);

    if (job.notes) {
        pdf.setFontSize(8.5);
        const noteLines = pdf.splitTextToSize(`Notes: ${job.notes}`, pageWidth - margin * 2);
        pdf.text(noteLines, margin, y);
        y += noteLines.length * 4 + 3;
    }

    y += 2;
    pdf.line(margin, y, pageWidth - margin, y);
    y += 7;

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text('Total', margin, y);
    pdf.text(
        `${safeCurrency} ${(job.chargeAmount ?? 0).toFixed(2)}`,
        pageWidth - margin,
        y,
        { align: 'right' }
    );

    const filename = `service-receipt-${job.id}.pdf`;
    return { pdf, file: pdfToFile(pdf, filename), filename };
}

export async function createElementPdfFile(
    element: HTMLElement,
    filename: string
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
    const pdf = new jsPDF('p', 'mm', 'a4');
    const pdfWidth = pdf.internal.pageSize.getWidth();
    const margin = 10;
    const contentWidth = pdfWidth - margin * 2;
    const contentHeight = (canvas.height * contentWidth) / canvas.width;
    pdf.addImage(imgData, 'PNG', margin, margin, contentWidth, contentHeight);
    return { pdf, file: pdfToFile(pdf, filename), filename };
}
