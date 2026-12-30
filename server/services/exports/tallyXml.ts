import type { Expense, PaymentVoucher, Purchase, Supplier, Transaction } from '../../../types.js';
import { roundPaise, splitTaxAmount } from '../../../indianGST.js';
import { parseDateValue } from '../../../utils/partyLedger.js';
import { isNonSaleTransaction } from '../../../utils/transactionStatus.js';

export interface TallyLedgerEntry {
    ledgerName: string;
    /** TallyPrime sign convention: negative = Debit (ISDEEMEDPOSITIVE=Yes), positive = Credit (ISDEEMEDPOSITIVE=No). */
    amount: number;
}

export interface TallyVoucherSpec {
    voucherType: 'Sales' | 'Credit Note' | 'Purchase' | 'Receipt' | 'Payment' | 'Contra';
    date: string; // YYYYMMDD
    voucherNumber: string;
    partyLedgerName: string;
    narration: string;
    entries: TallyLedgerEntry[];
}

export function escapeXml(value: unknown): string {
    return String(value ?? '')
        // Strip illegal XML 1.0 control characters
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function formatTallyDate(dateStr: string): string {
    const dt = parseDateValue(dateStr) ?? new Date();
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}${m}${d}`;
}

function ledgerNameForMethod(method?: string): string {
    if (!method || method === 'Cash') return 'Cash';
    return `Bank Account (${method})`;
}

/**
 * Verifies every TallyPrime voucher has exact debit-credit equilibrium
 * (sum of signed amounts === 0.00). Throws if unbalanced so malformed
 * vouchers can never be exported.
 */
export function validateVoucherBalance(voucher: TallyVoucherSpec): void {
    if (voucher.entries.length < 2) {
        throw new Error(`Tally voucher ${voucher.voucherNumber} has fewer than 2 ledger entries`);
    }
    const netPaise = voucher.entries.reduce((sum, e) => sum + Math.round(e.amount * 100), 0);
    if (netPaise !== 0) {
        throw new Error(
            `Tally voucher ${voucher.voucherNumber} (${voucher.voucherType}) is unbalanced by ${(netPaise / 100).toFixed(2)}`
        );
    }
}

function buildSaleOrReturnVoucher(t: Transaction): TallyVoucherSpec | null {
    if (isNonSaleTransaction(t)) return null;
    const total = roundPaise(t.total);
    if (total <= 0) return null;

    const taxAmount = roundPaise(t.taxAmount || 0);
    let cgst = 0;
    let sgst = 0;
    let igst = 0;

    if (taxAmount > 0) {
        if (t.isInterstate) {
            igst = roundPaise(t.totalIgst ?? taxAmount);
        } else if (t.totalCgst != null && t.totalSgst != null) {
            cgst = roundPaise(t.totalCgst);
            sgst = roundPaise(t.totalSgst);
        } else {
            const split = splitTaxAmount(taxAmount, false);
            cgst = roundPaise(split.cgst);
            sgst = roundPaise(split.sgst);
        }
    }

    const reconciledTax = roundPaise(cgst + sgst + igst);
    const taxable = roundPaise(total - reconciledTax);

    const isReturn = t.type === 'Return';
    const partyLedger = t.customerName && t.customerName !== 'Walk-in' ? t.customerName : 'Cash';
    const entries: TallyLedgerEntry[] = [];

    if (!isReturn) {
        // Sales: Party Debit (-total), Sales & Output GST Credit (+taxable, +tax)
        entries.push({ ledgerName: partyLedger, amount: -total });
        if (taxable !== 0) entries.push({ ledgerName: 'Sales Account', amount: taxable });
        if (cgst !== 0) entries.push({ ledgerName: 'Output CGST', amount: cgst });
        if (sgst !== 0) entries.push({ ledgerName: 'Output SGST', amount: sgst });
        if (igst !== 0) entries.push({ ledgerName: 'Output IGST', amount: igst });
    } else {
        // Credit Note: Party Credit (+total), Sales Return & Output GST Debit (-taxable, -tax)
        entries.push({ ledgerName: partyLedger, amount: total });
        if (taxable !== 0) entries.push({ ledgerName: 'Sales Return Account', amount: -taxable });
        if (cgst !== 0) entries.push({ ledgerName: 'Output CGST', amount: -cgst });
        if (sgst !== 0) entries.push({ ledgerName: 'Output SGST', amount: -sgst });
        if (igst !== 0) entries.push({ ledgerName: 'Output IGST', amount: -igst });
    }

    const voucher: TallyVoucherSpec = {
        voucherType: isReturn ? 'Credit Note' : 'Sales',
        date: formatTallyDate(t.date),
        voucherNumber: t.invoiceNumber || t.id,
        partyLedgerName: partyLedger,
        narration: t.notes || `${isReturn ? 'Credit Note' : 'Sales Invoice'} #${t.invoiceNumber || t.id}`,
        entries,
    };

    validateVoucherBalance(voucher);
    return voucher;
}

function buildPurchaseVoucher(p: Purchase, supplierMap: Map<string, Supplier>): TallyVoucherSpec | null {
    const total = roundPaise(p.totalAmount);
    if (total <= 0) return null;

    const totalTax = roundPaise(p.totalTax || 0);
    const split = totalTax > 0 ? splitTaxAmount(totalTax, false) : { cgst: 0, sgst: 0 };
    const cgst = roundPaise(split.cgst);
    const sgst = roundPaise(split.sgst);
    const taxable = roundPaise(total - cgst - sgst);

    const supplierName = supplierMap.get(p.supplierId)?.name || 'Sundry Creditors';
    const entries: TallyLedgerEntry[] = [
        // Purchase: Supplier Credit (+total), Purchase & Input GST Debit (-taxable, -tax)
        { ledgerName: supplierName, amount: total },
    ];
    if (taxable !== 0) entries.push({ ledgerName: 'Purchase Account', amount: -taxable });
    if (cgst !== 0) entries.push({ ledgerName: 'Input CGST', amount: -cgst });
    if (sgst !== 0) entries.push({ ledgerName: 'Input SGST', amount: -sgst });

    const voucher: TallyVoucherSpec = {
        voucherType: 'Purchase',
        date: formatTallyDate(p.date),
        voucherNumber: p.supplierInvoiceNumber || p.id,
        partyLedgerName: supplierName,
        narration: p.notes || `Purchase Bill #${p.supplierInvoiceNumber || p.id}`,
        entries,
    };

    validateVoucherBalance(voucher);
    return voucher;
}

function buildPaymentVoucherSpec(v: PaymentVoucher): TallyVoucherSpec | null {
    const amount = roundPaise(v.amount);
    if (amount <= 0) return null;

    const bankOrCash = ledgerNameForMethod(v.method);
    const partyLedger = v.partyName || 'Cash';
    let entries: TallyLedgerEntry[];

    if (v.type === 'Receipt') {
        entries = [
            { ledgerName: bankOrCash, amount: -amount },
            { ledgerName: partyLedger, amount: amount },
        ];
    } else if (v.type === 'Payment') {
        entries = [
            { ledgerName: partyLedger, amount: -amount },
            { ledgerName: bankOrCash, amount: amount },
        ];
    } else {
        // Contra
        entries = [
            { ledgerName: bankOrCash, amount: -amount },
            { ledgerName: partyLedger === bankOrCash ? 'Cash' : partyLedger, amount: amount },
        ];
    }

    const voucher: TallyVoucherSpec = {
        voucherType: v.type,
        date: formatTallyDate(v.date),
        voucherNumber: v.referenceNumber || v.id,
        partyLedgerName: partyLedger,
        narration: [v.notes, v.referenceNumber ? `Ref: ${v.referenceNumber}` : ''].filter(Boolean).join(' | ') || `${v.type} Voucher`,
        entries,
    };

    validateVoucherBalance(voucher);
    return voucher;
}

function buildExpenseVoucher(e: Expense): TallyVoucherSpec | null {
    const amount = roundPaise(e.amount);
    if (amount <= 0) return null;

    const expenseLedger = `Indirect Expenses - ${e.category}`;
    const bankOrCash = ledgerNameForMethod(e.method);

    const voucher: TallyVoucherSpec = {
        voucherType: 'Payment',
        date: formatTallyDate(e.date),
        voucherNumber: e.id,
        partyLedgerName: expenseLedger,
        narration: e.description || `Expense (${e.category})`,
        entries: [
            { ledgerName: expenseLedger, amount: -amount },
            { ledgerName: bankOrCash, amount: amount },
        ],
    };

    validateVoucherBalance(voucher);
    return voucher;
}

function serializeVoucher(v: TallyVoucherSpec): string {
    const entriesXml = v.entries
        .map(entry => {
            const isDeemedPositive = entry.amount < 0 ? 'Yes' : 'No';
            return (
                `          <ALLLEDGERENTRIES.LIST>\n` +
                `            <LEDGERNAME>${escapeXml(entry.ledgerName)}</LEDGERNAME>\n` +
                `            <ISDEEMEDPOSITIVE>${isDeemedPositive}</ISDEEMEDPOSITIVE>\n` +
                `            <AMOUNT>${entry.amount.toFixed(2)}</AMOUNT>\n` +
                `          </ALLLEDGERENTRIES.LIST>`
            );
        })
        .join('\n');

    return (
        `      <TALLYMESSAGE xmlns:UDF="TallyUDF">\n` +
        `        <VOUCHER VCHTYPE="${escapeXml(v.voucherType)}" ACTION="Create">\n` +
        `          <DATE>${escapeXml(v.date)}</DATE>\n` +
        `          <VOUCHERTYPENAME>${escapeXml(v.voucherType)}</VOUCHERTYPENAME>\n` +
        `          <VOUCHERNUMBER>${escapeXml(v.voucherNumber)}</VOUCHERNUMBER>\n` +
        `          <PARTYLEDGERNAME>${escapeXml(v.partyLedgerName)}</PARTYLEDGERNAME>\n` +
        `          <NARRATION>${escapeXml(v.narration)}</NARRATION>\n` +
        `${entriesXml}\n` +
        `        </VOUCHER>\n` +
        `      </TALLYMESSAGE>`
    );
}

export interface BuildTallyXmlInput {
    companyName: string;
    transactions: Transaction[];
    purchases: Purchase[];
    suppliers: Supplier[];
    paymentVouchers: PaymentVoucher[];
    expenses: Expense[];
}

export function buildTallyPrimeXml(input: BuildTallyXmlInput): { xml: string; voucherCount: number } {
    const supplierMap = new Map<string, Supplier>();
    for (const s of input.suppliers) supplierMap.set(s.id, s);

    const vouchers: TallyVoucherSpec[] = [];

    for (const t of input.transactions) {
        const v = buildSaleOrReturnVoucher(t);
        if (v) vouchers.push(v);
    }
    for (const p of input.purchases) {
        const v = buildPurchaseVoucher(p, supplierMap);
        if (v) vouchers.push(v);
    }
    for (const pv of input.paymentVouchers) {
        const v = buildPaymentVoucherSpec(pv);
        if (v) vouchers.push(v);
    }
    for (const e of input.expenses) {
        const v = buildExpenseVoucher(e);
        if (v) vouchers.push(v);
    }

    const messagesXml = vouchers.map(serializeVoucher).join('\n');

    const xml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<ENVELOPE>\n` +
        `  <HEADER>\n` +
        `    <TALLYREQUEST>Import Data</TALLYREQUEST>\n` +
        `  </HEADER>\n` +
        `  <BODY>\n` +
        `    <IMPORTDATA>\n` +
        `      <REQUESTDESC>\n` +
        `        <REPORTNAME>Vouchers</REPORTNAME>\n` +
        `        <STATICVARIABLES>\n` +
        `          <SVCURRENTCOMPANY>${escapeXml(input.companyName)}</SVCURRENTCOMPANY>\n` +
        `        </STATICVARIABLES>\n` +
        `      </REQUESTDESC>\n` +
        `      <REQUESTDATA>\n` +
        `${messagesXml}\n` +
        `      </REQUESTDATA>\n` +
        `    </IMPORTDATA>\n` +
        `  </BODY>\n` +
        `</ENVELOPE>\n`;

    return { xml, voucherCount: vouchers.length };
}
