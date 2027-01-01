import type { Expense, PaymentVoucher, Purchase, Supplier, Transaction } from '../../../types.js';
import { roundPaise } from '../../../indianGST.js';
import { escapeXml } from '../../../utils/exportEscaping.js';
import {
    isCompositionFirmId,
    resolveOutwardTaxSplit,
    resolvePurchaseTaxSplit,
    type Gstr3bLookupContext,
} from '../../../utils/gstReports.js';
import { parseDateValue } from '../../../utils/partyLedger.js';
import { isExcludedFromTotals, toLocalDateKey } from '../../../utils/transactionStatus.js';

export interface TallyBillAllocation {
    name: string;
    billType: 'Agst Ref' | 'Advance' | 'On Account';
    /** Matches the parent party ledger entry sign convention. */
    amount: number;
}

export interface TallyLedgerEntry {
    ledgerName: string;
    /** TallyPrime sign convention: negative = Debit (ISDEEMEDPOSITIVE=Yes), positive = Credit (ISDEEMEDPOSITIVE=No). */
    amount: number;
    billAllocations?: TallyBillAllocation[];
}

export interface TallyVoucherSpec {
    voucherType: 'Sales' | 'Credit Note' | 'Purchase' | 'Receipt' | 'Payment' | 'Contra';
    date: string; // YYYYMMDD
    voucherNumber: string;
    partyLedgerName: string;
    narration: string;
    entries: TallyLedgerEntry[];
}

function formatTallyDate(dateStr: string): string {
    return toLocalDateKey(parseDateValue(dateStr) ?? new Date()).replace(/-/g, '');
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

/** Money received from (Receipt) or paid to (Payment) a party through cash or bank. */
function buildSettlementVoucher(
    voucherType: 'Receipt' | 'Payment',
    amount: number,
    method: string | undefined,
    partyLedger: string,
    meta: Pick<TallyVoucherSpec, 'date' | 'voucherNumber' | 'narration'>,
    partyBillAllocations?: TallyBillAllocation[],
): TallyVoucherSpec | null {
    const value = roundPaise(amount);
    if (value <= 0) return null;
    const moneyLedger = ledgerNameForMethod(method);
    const [debit, credit] = voucherType === 'Receipt' ? [moneyLedger, partyLedger] : [partyLedger, moneyLedger];
    const hasAllocations = Boolean(partyBillAllocations && partyBillAllocations.length > 0);
    const voucher: TallyVoucherSpec = {
        ...meta,
        voucherType,
        partyLedgerName: partyLedger,
        entries: [
            {
                ledgerName: debit,
                amount: -value,
                ...(hasAllocations && debit === partyLedger ? { billAllocations: partyBillAllocations } : {}),
            },
            {
                ledgerName: credit,
                amount: value,
                ...(hasAllocations && credit === partyLedger ? { billAllocations: partyBillAllocations } : {}),
            },
        ],
    };
    validateVoucherBalance(voucher);
    return voucher;
}

function salePartyLedger(t: Transaction): string {
    return t.customerName && t.customerName !== 'Walk-in' ? t.customerName : 'Walk-in Customer';
}

/** Amounts settled on the bill itself; without these every paid bill stays outstanding in Tally. */
function buildSalePaymentVouchers(t: Transaction): TallyVoucherSpec[] {
    if (isExcludedFromTotals(t)) return [];
    const ref = t.invoiceNumber || t.id;
    const isReturn = t.type === 'Return';
    return (t.payments ?? [])
        .map((p, idx) => buildSettlementVoucher(isReturn ? 'Payment' : 'Receipt', p.amount, p.method, salePartyLedger(t), {
            date: formatTallyDate(t.date),
            voucherNumber: `${ref}/P${idx + 1}`,
            narration: isReturn ? `Refund against Credit Note #${ref}` : `Received against Invoice #${ref}`,
        }))
        .filter((v): v is TallyVoucherSpec => v !== null);
}

function buildSaleOrReturnVoucher(t: Transaction): TallyVoucherSpec | null {
    if (isExcludedFromTotals(t)) return null;
    const total = roundPaise(t.total);
    if (total <= 0) return null;

    const split = resolveOutwardTaxSplit(t);
    const cgst = roundPaise(split.cgst);
    const sgst = roundPaise(split.sgst);
    const igst = roundPaise(split.igst);

    const reconciledTax = roundPaise(cgst + sgst + igst);
    const taxable = roundPaise(total - reconciledTax);

    const isReturn = t.type === 'Return';
    const partyLedger = salePartyLedger(t);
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

function supplierLedger(p: Purchase, supplierMap: Map<string, Supplier>): string {
    return supplierMap.get(p.supplierId)?.name || 'Sundry Creditors';
}

function buildPurchaseVoucher(
    p: Purchase,
    supplierMap: Map<string, Supplier>,
    lookup: Gstr3bLookupContext
): TallyVoucherSpec | null {
    // An order is not a purchase until the goods and the bill are received.
    if (p.status !== 'Received') return null;
    const total = roundPaise(p.totalAmount);
    if (total <= 0) return null;

    // Composition firms cannot claim ITC (s.10(4)), so the tax is part of the cost.
    const { cgst, sgst, igst } = isCompositionFirmId(p.firmId, lookup)
        ? { cgst: 0, sgst: 0, igst: 0 }
        : resolvePurchaseTaxSplit(p, lookup);
    const taxable = roundPaise(total - cgst - sgst - igst);

    const supplierName = supplierLedger(p, supplierMap);
    const entries: TallyLedgerEntry[] = [
        // Purchase: Supplier Credit (+total), Purchase & Input GST Debit (-taxable, -tax)
        { ledgerName: supplierName, amount: total },
    ];
    if (taxable !== 0) entries.push({ ledgerName: 'Purchase Account', amount: -taxable });
    if (cgst !== 0) entries.push({ ledgerName: 'Input CGST', amount: -cgst });
    if (sgst !== 0) entries.push({ ledgerName: 'Input SGST', amount: -sgst });
    if (igst !== 0) entries.push({ ledgerName: 'Input IGST', amount: -igst });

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
    const meta = {
        date: formatTallyDate(v.date),
        voucherNumber: v.referenceNumber || v.id,
        narration: [v.notes, v.referenceNumber ? `Ref: ${v.referenceNumber}` : ''].filter(Boolean).join(' | ') || `${v.type} Voucher`,
    };
    if (v.type !== 'Contra') {
        // Party ledger sign: Receipt credits party (+), Payment debits party (-).
        const partySign = v.type === 'Receipt' ? 1 : -1;
        const billAllocations: TallyBillAllocation[] | undefined =
            Array.isArray(v.allocations) && v.allocations.length > 0
                ? v.allocations
                    .filter(a => Number.isFinite(a.amount) && a.amount > 0)
                    .map(a => {
                        const signedAmount = roundPaise(a.amount) * partySign;
                        if (a.type === 'Against Bill') {
                            return {
                                name: a.billNumber || a.billId || v.id,
                                billType: 'Agst Ref' as const,
                                amount: signedAmount,
                            };
                        }
                        if (a.type === 'Advance') {
                            return {
                                name: v.referenceNumber || v.id,
                                billType: 'Advance' as const,
                                amount: signedAmount,
                            };
                        }
                        return {
                            name: '',
                            billType: 'On Account' as const,
                            amount: signedAmount,
                        };
                    })
                : undefined;
        return buildSettlementVoucher(v.type, v.amount, v.method, v.partyName || 'Suspense Account', meta, billAllocations);
    }

    const amount = roundPaise(v.amount);
    if (amount <= 0) return null;
    // Same rule as computeCashMovements: Cash = drawer deposited into the bank,
    // any other method = bank withdrawal into the drawer.
    const isDeposit = !v.method || v.method === 'Cash';
    const bankLedger = ledgerNameForMethod(isDeposit ? 'Bank Transfer' : v.method);
    const [debit, credit] = isDeposit ? [bankLedger, 'Cash'] : ['Cash', bankLedger];
    const voucher: TallyVoucherSpec = {
        ...meta,
        voucherType: 'Contra',
        partyLedgerName: debit,
        entries: [
            { ledgerName: debit, amount: -amount },
            { ledgerName: credit, amount },
        ],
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
            const billsXml = entry.billAllocations?.length
                ? '\n' + entry.billAllocations
                    .map(b =>
                        `            <BILLALLOCATIONS.LIST>\n` +
                        (b.name ? `              <NAME>${escapeXml(b.name)}</NAME>\n` : '') +
                        `              <BILLTYPE>${escapeXml(b.billType)}</BILLTYPE>\n` +
                        `              <AMOUNT>${b.amount.toFixed(2)}</AMOUNT>\n` +
                        `            </BILLALLOCATIONS.LIST>`
                    )
                    .join('\n')
                : '';
            return (
                `          <ALLLEDGERENTRIES.LIST>\n` +
                `            <LEDGERNAME>${escapeXml(entry.ledgerName)}</LEDGERNAME>\n` +
                `            <ISDEEMEDPOSITIVE>${isDeemedPositive}</ISDEEMEDPOSITIVE>\n` +
                `            <AMOUNT>${entry.amount.toFixed(2)}</AMOUNT>${billsXml}\n` +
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
    /** Supplier/firm GSTINs and regimes, for legacy purchases without stored tax splits. */
    gstLookup: Gstr3bLookupContext;
}

export function buildTallyPrimeXml(input: BuildTallyXmlInput): { xml: string; voucherCount: number } {
    const supplierMap = new Map<string, Supplier>();
    for (const s of input.suppliers) supplierMap.set(s.id, s);

    const vouchers: TallyVoucherSpec[] = [];

    for (const t of input.transactions) {
        const v = buildSaleOrReturnVoucher(t);
        if (v) vouchers.push(v);
        vouchers.push(...buildSalePaymentVouchers(t));
    }
    for (const p of input.purchases) {
        const v = buildPurchaseVoucher(p, supplierMap, input.gstLookup);
        if (v) vouchers.push(v);
        const ref = p.supplierInvoiceNumber || p.id;
        const paid = buildSettlementVoucher('Payment', p.paidAmount, p.paymentMethod ?? 'Bank Transfer', supplierLedger(p, supplierMap), {
            date: formatTallyDate(p.date),
            voucherNumber: `${ref}/P1`,
            narration: `Paid against Purchase Bill #${ref}`,
        });
        if (paid) vouchers.push(paid);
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
