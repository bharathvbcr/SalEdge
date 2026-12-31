import jsPDF from 'jspdf';
import { ServiceJob, WarrantyClaim, WarrantyLog, Firm } from '../types.ts';

export interface WarrantyClaimPdfLine {
    text: string;
    size?: number;
    bold?: boolean;
    gapAfter?: number;
}

const formatDate = (iso?: string): string => {
    if (!iso) return 'N/A';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-IN');
};

/**
 * Pure line-builder for warranty/RMA claim PDFs so both unit tests and jsPDF
 * rendering stay in sync on every required field.
 */
export function buildWarrantyClaimPdfLines(params: {
    claim?: WarrantyClaim;
    job?: ServiceJob;
    warrantyLog?: WarrantyLog;
    firm: Firm;
}): WarrantyClaimPdfLine[] {
    const { claim, job, warrantyLog, firm } = params;
    const currency = firm.financials.currencySymbol || 'Rs.';
    const lines: WarrantyClaimPdfLine[] = [
        { text: firm.shopDetails.name, size: 16, bold: true },
        { text: 'WARRANTY / RMA CLAIM DOCUMENT', size: 12, bold: true },
        { text: `Generated: ${new Date().toLocaleString('en-IN')}`, size: 9, gapAfter: 4 },
    ];

    if (claim) {
        lines.push({ text: 'RMA Claim Summary', size: 11, bold: true });
        lines.push({ text: `Claim ID: ${claim.id}` });
        lines.push({ text: `Claim Type: ${claim.claimType}` });
        lines.push({ text: `Status: ${claim.status}` });
        lines.push({ text: `Customer: ${claim.customerName} (${claim.customerPhone || 'N/A'})` });
        if (claim.vehicleModel || claim.vehicleNumber) {
            lines.push({ text: `Vehicle: ${[claim.vehicleModel, claim.vehicleNumber].filter(Boolean).join(' ')}` });
        }
        if (claim.replacementSerialNumber) {
            lines.push({ text: `Replacement Serial No: ${claim.replacementSerialNumber}`, bold: true });
        }
        if (claim.proRata) {
            lines.push({ text: 'Pro-Rata Breakdown', size: 11, bold: true });
            lines.push({
                text: `Usage: ${claim.proRata.elapsedMonths} / ${claim.proRata.totalMonths} months (${claim.proRata.slabLabel || claim.proRata.mode})`,
            });
            lines.push({
                text: `Basis Price: ${currency}${claim.proRata.basisPrice.toLocaleString('en-IN')} | Discount: ${claim.proRata.discountPercent}% | Customer Payable: ${currency}${claim.proRata.customerPayable.toLocaleString('en-IN')}`,
            });
            if (claim.proRata.overrideReason) {
                lines.push({ text: `Override Note: ${claim.proRata.overrideReason}` });
            }
            if (claim.proRata.transactionId) {
                lines.push({ text: `Pro-Rata Invoice Ref: ${claim.proRata.transactionId}` });
            }
        }
        lines.push({ text: 'OEM Dispatch & Outcome', size: 11, bold: true });
        lines.push({ text: `Company / OEM: ${claim.companyName || 'N/A'}` });
        lines.push({ text: `OEM Ticket No: ${claim.oemTicketNumber || 'N/A'}` });
        if (claim.sentDate) lines.push({ text: `Sent Date: ${formatDate(claim.sentDate)}` });
        if (claim.receivedDate) lines.push({ text: `Received Date: ${formatDate(claim.receivedDate)}` });
        if (claim.approvalOutcome) lines.push({ text: `OEM Outcome: ${claim.approvalOutcome}` });
        if (claim.oemRemarks) lines.push({ text: `OEM Remarks: ${claim.oemRemarks}` });
        if (claim.settlement) {
            lines.push({
                text: `Settlement: ${claim.settlement.type} (${formatDate(claim.settlement.date)})${claim.settlementReference ? ` — Ref: ${claim.settlementReference}` : ''}`,
            });
        }
        lines[lines.length - 1].gapAfter = 4;
    }

    if (job) {
        lines.push({ text: 'Service Job Details', size: 11, bold: true });
        lines.push({ text: `Job ID: ${job.id}` });
        lines.push({ text: `Customer: ${job.customerName} (${job.customerPhone})` });
        lines.push({ text: `Vehicle: ${job.vehicleDetails}` });
        lines.push({ text: `Issue: ${job.issueDescription}` });
        lines.push({ text: `Status: ${job.status}`, gapAfter: 4 });

        if (!claim && job.warrantyClaim) {
            lines.push({ text: 'Warranty Claim Details', size: 11, bold: true });
            if (job.warrantyClaim.claimType) lines.push({ text: `Claim Type: ${job.warrantyClaim.claimType}` });
            lines.push({ text: `Company: ${job.warrantyClaim.companyName || 'N/A'}` });
            lines.push({ text: `Ticket No: ${job.warrantyClaim.ticketNumber || 'N/A'}` });
            if (job.warrantyClaim.sentDate) lines.push({ text: `Sent Date: ${formatDate(job.warrantyClaim.sentDate)}` });
            if (job.warrantyClaim.receivedDate) lines.push({ text: `Received Date: ${formatDate(job.warrantyClaim.receivedDate)}` });
            if (job.warrantyClaim.oemApprovalStatus) lines.push({ text: `OEM Outcome: ${job.warrantyClaim.oemApprovalStatus}` });
            if (job.warrantyClaim.replacementSerialNumber) lines.push({ text: `Replacement Serial No: ${job.warrantyClaim.replacementSerialNumber}` });
            if (job.warrantyClaim.companyRemarks) lines.push({ text: `OEM Remarks: ${job.warrantyClaim.companyRemarks}` });
            lines[lines.length - 1].gapAfter = 4;
        }
    }

    if (warrantyLog) {
        lines.push({ text: 'Original Warranty Record', size: 11, bold: true });
        lines.push({ text: `Product: ${warrantyLog.productName}` });
        if (warrantyLog.saleCategory) lines.push({ text: `Category: ${warrantyLog.saleCategory}` });
        if (warrantyLog.vehicleModel || warrantyLog.vehicleNumber) {
            lines.push({ text: `Vehicle: ${[warrantyLog.vehicleModel, warrantyLog.vehicleNumber].filter(Boolean).join(' ')}` });
        }
        lines.push({ text: `Original Serial No: ${warrantyLog.serialNumber}` });
        if (warrantyLog.replacedBySerialNumber) {
            lines.push({ text: `Replaced By Serial No: ${warrantyLog.replacedBySerialNumber}` });
        }
        lines.push({ text: `Sale Date: ${formatDate(warrantyLog.saleDate)}` });
        lines.push({ text: `Invoice Ref: ${warrantyLog.transactionId}` });
        lines.push({ text: `Guarantee Until: ${formatDate(warrantyLog.guaranteeEndDate)}` });
        lines.push({ text: `Warranty Until: ${formatDate(warrantyLog.warrantyEndDate)}` });
    }

    return lines;
}

function renderLinesToPdf(lines: WarrantyClaimPdfLine[], firm: Firm, filename: string): void {
    const pdf = new jsPDF('p', 'mm', 'a4');
    const margin = 15;
    let y = margin;

    pdf.setDrawColor(211, 47, 47);
    pdf.setLineWidth(0.5);
    pdf.line(margin, y, 195, y);
    y += 8;

    for (const line of lines) {
        const size = line.size ?? 10;
        if (y > 275) {
            pdf.addPage();
            y = margin;
        }
        pdf.setFontSize(size);
        pdf.setFont('helvetica', line.bold ? 'bold' : 'normal');
        const wrapped = pdf.splitTextToSize(line.text, 180) as string[];
        for (const chunk of wrapped) {
            pdf.text(chunk, margin, y);
            y += size * 0.5 + 2.5;
        }
        if (line.gapAfter) y += line.gapAfter;
    }

    y += 8;
    if (y > 275) {
        pdf.addPage();
        y = margin;
    }
    pdf.setFontSize(10);
    pdf.setFont('helvetica', 'normal');
    pdf.text('Authorized Signature: _________________________', margin, y);
    y += 8;
    pdf.setFontSize(9);
    pdf.text(`For ${firm.shopDetails.name}`, margin, y);

    pdf.save(filename);
}

export function generateRmaClaimPdf(
    claim: WarrantyClaim,
    warrantyLog: WarrantyLog | undefined,
    firm: Firm,
    job?: ServiceJob
): void {
    const lines = buildWarrantyClaimPdfLines({ claim, job, warrantyLog, firm });
    renderLinesToPdf(lines, firm, `warranty-claim-${claim.id}.pdf`);
}

export function generateWarrantyClaimPdf(
    job: ServiceJob,
    warrantyLog: WarrantyLog | undefined,
    firm: Firm,
    claim?: WarrantyClaim
): void {
    const lines = buildWarrantyClaimPdfLines({ claim, job, warrantyLog, firm });
    renderLinesToPdf(lines, firm, `warranty-claim-${claim?.id || job.id}.pdf`);
}
