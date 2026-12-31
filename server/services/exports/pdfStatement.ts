import { jsPDF } from 'jspdf';
import type { Firm } from '../../../types.js';
import type { PartyStatementResult } from '../../../utils/partyLedger.js';
import { parseDateValue } from '../../../utils/partyLedger.js';
import { toLocalDateKey } from '../../../utils/transactionStatus.js';

function sanitizePdfText(input: string): string {
    // Built-in jsPDF Helvetica uses WinAnsi encoding and cannot render ₹ (U+20B9).
    return input
        .replace(/\u20B9/g, 'Rs. ')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\u2013|\u2014/g, '-')
        .replace(/[^\x20-\x7E]/g, ' ');
}

function formatMoney(amount: number, currencySymbol: string): string {
    const prefix = sanitizePdfText(currencySymbol);
    const sign = amount < 0 ? '-' : '';
    const abs = Math.abs(amount).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
    return `${sign}${prefix}${abs}`;
}

function formatDateShort(dateStr: string): string {
    const dt = parseDateValue(dateStr);
    if (!dt) return sanitizePdfText(dateStr).slice(0, 12);
    const dd = String(dt.getDate()).padStart(2, '0');
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const yyyy = dt.getFullYear();
    return `${dd}-${mm}-${yyyy}`;
}

export function generatePartyStatementPdf(
    statement: PartyStatementResult,
    firm?: Firm | null
): Buffer {
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageWidth = 210;
    const pageHeight = 297;
    const margin = 14;
    const contentWidth = pageWidth - margin * 2;
    const currency = statement.currencySymbol || firm?.financials.currencySymbol || 'Rs. ';

    let y = margin;

    // Header band
    pdf.setDrawColor(211, 47, 47);
    pdf.setLineWidth(0.7);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    const firmName = sanitizePdfText(firm?.shopDetails.name || statement.firmName || 'SalEdge');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(15);
    pdf.text(firmName, margin, y);

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text(
        `${statement.partyType.toUpperCase()} STATEMENT OF ACCOUNT`,
        pageWidth - margin,
        y,
        { align: 'right' }
    );
    y += 5;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    const firmDetailsParts = [
        firm?.shopDetails.address,
        firm?.shopDetails.phone ? `Ph: ${firm.shopDetails.phone}` : '',
        firm?.shopDetails.gstin ? `GSTIN: ${firm.shopDetails.gstin}` : '',
    ].filter(Boolean);
    if (firmDetailsParts.length > 0) {
        pdf.text(sanitizePdfText(firmDetailsParts.join(' | ')).slice(0, 110), margin, y);
        y += 5;
    }

    const periodLabel = statement.from || statement.to
        ? `Period: ${statement.from ? formatDateShort(statement.from) : 'Beginning'} to ${statement.to ? formatDateShort(statement.to) : 'Present'}`
        : 'Period: All Time';
    pdf.text(periodLabel, pageWidth - margin, y - 4, { align: 'right' });

    y += 2;
    pdf.setDrawColor(220, 220, 220);
    pdf.setLineWidth(0.3);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 6;

    // Party info box
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text(`${statement.partyType}: ${sanitizePdfText(statement.partyName)}`, margin, y);
    y += 4.5;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    const partyMeta = [
        statement.partyPhone ? `Phone: ${statement.partyPhone}` : '',
        statement.partyGstin ? `GSTIN: ${statement.partyGstin}` : '',
        statement.partyAddress ? `Address: ${statement.partyAddress}` : '',
    ].filter(Boolean);
    if (partyMeta.length > 0) {
        pdf.text(sanitizePdfText(partyMeta.join(' | ')).slice(0, 115), margin, y);
        y += 5;
    }

    // Summary boxes
    const boxY = y + 1;
    const boxH = 14;
    const boxW = contentWidth / 4;
    const summaryItems = [
        { label: 'Opening Balance', value: formatMoney(statement.openingBalance, currency) },
        { label: 'Total Debit', value: formatMoney(statement.totalDebit, currency) },
        { label: 'Total Credit', value: formatMoney(statement.totalCredit, currency) },
        { label: 'Closing Balance', value: formatMoney(statement.closingBalance, currency) },
    ];

    summaryItems.forEach((item, idx) => {
        const bx = margin + idx * boxW;
        pdf.setFillColor(246, 247, 249);
        pdf.setDrawColor(225, 228, 232);
        pdf.rect(bx, boxY, boxW - 2, boxH, 'FD');
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7.5);
        pdf.setTextColor(100, 100, 100);
        pdf.text(item.label, bx + 2.5, boxY + 5);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(9.5);
        pdf.setTextColor(20, 20, 20);
        pdf.text(item.value, bx + 2.5, boxY + 11);
    });
    pdf.setTextColor(0, 0, 0);
    y = boxY + boxH + 7;

    // Column definitions
    const colDate = margin;
    const colDesc = margin + 24;
    const colDebit = pageWidth - margin - 54;
    const colCredit = pageWidth - margin - 27;
    const colBal = pageWidth - margin;

    const drawTableHeader = () => {
        pdf.setFillColor(236, 239, 244);
        pdf.rect(margin, y - 4, contentWidth, 7, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8.5);
        pdf.text('Date', colDate + 1.5, y);
        pdf.text('Description', colDesc, y);
        pdf.text('Debit', colDebit, y, { align: 'right' });
        pdf.text('Credit', colCredit, y, { align: 'right' });
        pdf.text('Balance', colBal - 1, y, { align: 'right' });
        y += 5.5;
    };

    const ensureSpace = (neededMm: number) => {
        if (y + neededMm > pageHeight - margin - 8) {
            pdf.addPage();
            y = margin + 4;
            drawTableHeader();
        }
    };

    drawTableHeader();

    // Opening balance row
    pdf.setFont('helvetica', 'italic');
    pdf.setFontSize(8.5);
    pdf.text(statement.from ? formatDateShort(statement.from) : '-', colDate + 1.5, y);
    pdf.text('Opening Balance b/f', colDesc, y);
    pdf.text('-', colDebit, y, { align: 'right' });
    pdf.text('-', colCredit, y, { align: 'right' });
    pdf.text(formatMoney(statement.openingBalance, currency), colBal - 1, y, { align: 'right' });
    y += 5.5;

    // Entries
    pdf.setFont('helvetica', 'normal');
    for (const entry of statement.entries) {
        const desc = sanitizePdfText(entry.description);
        const wrapped = pdf.splitTextToSize(desc, 82) as string[];
        const rowHeight = Math.max(5.5, wrapped.length * 4.2 + 1.5);
        ensureSpace(rowHeight);

        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(8.3);
        pdf.text(formatDateShort(entry.date), colDate + 1.5, y);
        pdf.text(wrapped, colDesc, y);
        pdf.text(entry.debit > 0 ? formatMoney(entry.debit, '') : '-', colDebit, y, { align: 'right' });
        pdf.text(entry.credit > 0 ? formatMoney(entry.credit, '') : '-', colCredit, y, { align: 'right' });
        pdf.setFont('helvetica', 'bold');
        pdf.text(formatMoney(entry.balance, ''), colBal - 1, y, { align: 'right' });

        y += rowHeight;
        pdf.setDrawColor(238, 238, 238);
        pdf.setLineWidth(0.2);
        pdf.line(margin, y - 1.5, pageWidth - margin, y - 1.5);
    }

    // Closing balance footer row
    ensureSpace(12);
    y += 2;
    pdf.setFillColor(246, 247, 249);
    pdf.rect(margin, y - 4, contentWidth, 7.5, 'F');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.8);
    pdf.text('Closing Balance c/f', colDesc, y + 0.5);
    pdf.text(formatMoney(statement.totalDebit, ''), colDebit, y + 0.5, { align: 'right' });
    pdf.text(formatMoney(statement.totalCredit, ''), colCredit, y + 0.5, { align: 'right' });
    pdf.text(formatMoney(statement.closingBalance, currency), colBal - 1, y + 0.5, { align: 'right' });

    // Footer note
    const pageCount = pdf.getNumberOfPages();
    for (let i = 1; i <= pageCount; i++) {
        pdf.setPage(i);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7.5);
        pdf.setTextColor(120, 120, 120);
        pdf.text(
            `Generated by SalEdge on ${toLocalDateKey()} | Page ${i} of ${pageCount}`,
            pageWidth / 2,
            pageHeight - 8,
            { align: 'center' }
        );
    }

    const arrayBuffer = pdf.output('arraybuffer');
    return Buffer.from(arrayBuffer);
}
