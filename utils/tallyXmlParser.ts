export interface TallyStockItemRecord {
    name: string;
    brandName: string;
    category: string;
    hsnCode?: string;
    openingQty: number;
    openingRate: number;
    openingValue: number;
    mrp: number;
}

export interface TallyLedgerRecord {
    name: string;
    parent: string;
    partyType: 'customer' | 'supplier';
    gstin?: string;
    phone: string;
    email?: string;
    address?: string;
    openingBalance: number;
}

export interface TallyXmlParseResult {
    stockItems: TallyStockItemRecord[];
    customers: TallyLedgerRecord[];
    suppliers: TallyLedgerRecord[];
    skippedOtherLedgers: number;
    warnings: string[];
}

export interface XmlDomParserLike {
    parseFromString(str: string, type: DOMParserSupportedType): Document;
}

function getFirstChildText(el: Element, tagName: string): string {
    const upper = tagName.toUpperCase();
    for (let i = 0; i < el.children.length; i++) {
        const child = el.children[i];
        if (child.tagName.toUpperCase() === upper) {
            return (child.textContent ?? '').trim();
        }
    }
    const found = el.getElementsByTagName(tagName)[0] ?? el.getElementsByTagName(upper)[0];
    return found ? (found.textContent ?? '').trim() : '';
}

function getAllDescendantTexts(el: Element, tagName: string): string[] {
    const upper = tagName.toUpperCase();
    const nodes = Array.from(el.getElementsByTagName(tagName));
    const upperNodes = nodes.length > 0 ? nodes : Array.from(el.getElementsByTagName(upper));
    return upperNodes
        .map(n => (n.textContent ?? '').trim())
        .filter(Boolean);
}

function extractName(el: Element): string {
    const attrName = (el.getAttribute('NAME') ?? el.getAttribute('name') ?? '').trim();
    if (attrName) return attrName;
    const directName = getFirstChildText(el, 'NAME');
    if (directName) return directName;
    const langNames = getAllDescendantTexts(el, 'NAME');
    return langNames[0] ?? '';
}

function parseTallyQuantity(raw: string): number {
    if (!raw) return 0;
    const match = raw.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!match) return 0;
    const val = Number(match[0]);
    // Negative stock is an oversold item, not units on the shelf.
    return Number.isFinite(val) ? Math.max(0, val) : 0;
}

function parseTallyRate(raw: string): number {
    if (!raw) return 0;
    // Tally formats rates like "5500.00/Nos" or "5500.00"
    const beforeSlash = raw.split('/')[0] ?? raw;
    const match = beforeSlash.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!match) return 0;
    const val = Number(match[0]);
    return Number.isFinite(val) ? Math.max(0, Math.abs(val)) : 0;
}

/**
 * Parses Tally OPENINGBALANCE for Sundry Debtors & Sundry Creditors.
 *
 * TallyPrime XML sign convention:
 * - Negative numbers (e.g. "-15000.00") represent Debit (Dr) balances.
 * - Positive numbers (e.g. "15000.00") represent Credit (Cr) balances.
 * - Some exports append explicit "Dr" or "Cr" suffixes instead of signs.
 *
 * For Sundry Debtors (customers): Debit = customer owes us (positive receivable).
 * For Sundry Creditors (suppliers): Credit = we owe supplier (positive payable).
 */
function parseTallyPartyBalance(raw: string, partyType: 'customer' | 'supplier'): number {
    if (!raw || !raw.trim()) return 0;
    const trimmed = raw.trim();
    const hasDr = /\bdr\.?$/i.test(trimmed);
    const hasCr = /\bcr\.?$/i.test(trimmed);
    const match = trimmed.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!match) return 0;
    const num = Number(match[0]);
    if (!Number.isFinite(num) || num === 0) return 0;

    if (hasDr) {
        const abs = Math.abs(num);
        return partyType === 'customer' ? abs : -abs;
    }
    if (hasCr) {
        const abs = Math.abs(num);
        return partyType === 'supplier' ? abs : -abs;
    }

    // Standard Tally signed XML: negative = Dr, positive = Cr
    return partyType === 'customer' ? -num : num;
}

function classifyLedgerParent(parent: string): 'customer' | 'supplier' | null {
    const norm = parent.toLowerCase().trim();
    if (!norm) return null;
    if (norm === 'sundry debtors' || norm.includes('sundry debtor') || norm === 'debtors') {
        return 'customer';
    }
    if (norm === 'sundry creditors' || norm.includes('sundry creditor') || norm === 'creditors') {
        return 'supplier';
    }
    return null;
}

function splitBrandAndModel(fullName: string, parentGroup: string): { brandName: string; name: string } {
    const cleanFull = fullName.trim();
    const cleanParent = parentGroup.trim();
    if (cleanParent && cleanParent.toLowerCase() !== 'primary' && cleanParent.toLowerCase() !== 'stock') {
        if (cleanFull.toLowerCase().startsWith(cleanParent.toLowerCase() + ' ')) {
            return {
                brandName: cleanParent,
                name: cleanFull.slice(cleanParent.length).trim() || cleanFull,
            };
        }
        return { brandName: cleanParent, name: cleanFull };
    }
    const parts = cleanFull.split(/\s+/);
    if (parts.length >= 2) {
        return { brandName: parts[0], name: parts.slice(1).join(' ') };
    }
    return { brandName: 'General', name: cleanFull };
}

export function parseTallyMastersXml(
    xmlText: string,
    parser?: XmlDomParserLike
): TallyXmlParseResult {
    const trimmed = xmlText.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
        throw new Error('The uploaded XML file is empty.');
    }
    if (!trimmed.startsWith('<')) {
        throw new Error('Malformed XML: file does not start with an XML tag.');
    }

    const domParser: XmlDomParserLike =
        parser ?? (typeof DOMParser !== 'undefined' ? new DOMParser() : (() => {
            throw new Error('DOMParser is not available in this environment.');
        })());

    // Strip invalid XML 1.0 control characters (common in Tally exports, e.g. &#4;)
    const sanitizedXml = trimmed.replace(/&#(?:[0-8]|1[12]|1[4-9]|2\d|3[01]);/g, '');
    const doc = domParser.parseFromString(sanitizedXml, 'text/xml');

    const parseErrors = doc.getElementsByTagName('parsererror');
    if (parseErrors && parseErrors.length > 0) {
        const errMsg = (parseErrors[0].textContent ?? 'Invalid XML syntax').trim().slice(0, 200);
        throw new Error(`Malformed Tally XML: ${errMsg}`);
    }

    const stockItemNodes = Array.from(doc.getElementsByTagName('STOCKITEM'));
    const ledgerNodes = Array.from(doc.getElementsByTagName('LEDGER'));

    if (stockItemNodes.length === 0 && ledgerNodes.length === 0) {
        throw new Error(
            'No STOCKITEM or LEDGER nodes found. Please export TallyPrime Masters XML (Gateway of Tally → Display/Chart of Accounts → Export Masters in XML format).'
        );
    }

    const stockItems: TallyStockItemRecord[] = [];
    const customers: TallyLedgerRecord[] = [];
    const suppliers: TallyLedgerRecord[] = [];
    const warnings: string[] = [];
    let skippedOtherLedgers = 0;

    for (const node of stockItemNodes) {
        const rawName = extractName(node);
        if (!rawName) {
            warnings.push('Skipped a STOCKITEM node without a name.');
            continue;
        }
        const parent = getFirstChildText(node, 'PARENT');
        const category = getFirstChildText(node, 'CATEGORY') || parent || 'Battery';
        const hsnCandidates = getAllDescendantTexts(node, 'HSNCODE');
        const hsnCode = hsnCandidates[0] || undefined;

        const openingQty = parseTallyQuantity(getFirstChildText(node, 'OPENINGBALANCE'));
        const openingValue = parseTallyRate(getFirstChildText(node, 'OPENINGVALUE'));
        let openingRate = parseTallyRate(getFirstChildText(node, 'OPENINGRATE'));
        if (openingRate === 0 && openingQty > 0 && openingValue > 0) {
            openingRate = Math.round((openingValue / openingQty) * 100) / 100;
        }
        const mrpCandidates = getAllDescendantTexts(node, 'MRPRATE');
        const parsedMrp = mrpCandidates.length > 0 ? parseTallyRate(mrpCandidates[0]) : 0;
        const mrp = parsedMrp > 0 ? parsedMrp : openingRate;

        const { brandName, name } = splitBrandAndModel(rawName, parent);
        stockItems.push({
            name,
            brandName,
            category: category === 'Primary' ? 'Battery' : category,
            hsnCode,
            openingQty,
            openingRate,
            openingValue: openingValue > 0 ? openingValue : Math.round(openingQty * openingRate * 100) / 100,
            mrp,
        });
    }

    for (const node of ledgerNodes) {
        const name = extractName(node);
        if (!name) continue;
        const parent = getFirstChildText(node, 'PARENT');
        const partyType = classifyLedgerParent(parent);
        if (!partyType) {
            skippedOtherLedgers++;
            continue;
        }

        const gstin =
            getFirstChildText(node, 'PARTYGSTIN') ||
            getFirstChildText(node, 'GSTIN') ||
            undefined;
        const phone =
            getFirstChildText(node, 'LEDGERMOBILE') ||
            getFirstChildText(node, 'LEDGERPHONE') ||
            '';
        const email = getFirstChildText(node, 'EMAIL') || undefined;
        const addressLines = getAllDescendantTexts(node, 'ADDRESS');
        const address = addressLines.length > 0 ? addressLines.join(', ') : undefined;
        const openingBalance = parseTallyPartyBalance(
            getFirstChildText(node, 'OPENINGBALANCE'),
            partyType
        );

        const record: TallyLedgerRecord = {
            name,
            parent,
            partyType,
            gstin: gstin?.toUpperCase(),
            phone: phone.replace(/[^\d+-\s]/g, '').trim(),
            email,
            address,
            openingBalance,
        };

        if (partyType === 'customer') {
            customers.push(record);
        } else {
            suppliers.push(record);
        }
    }

    return {
        stockItems,
        customers,
        suppliers,
        skippedOtherLedgers,
        warnings,
    };
}
