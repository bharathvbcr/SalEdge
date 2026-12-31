/** Cells starting with one of these are evaluated as formulas by Excel, LibreOffice and Sheets. */
const FORMULA_TRIGGER = /^[=+\-@\t\r\n]/;
/** Plain signed numbers and +91-style phone numbers are data, not formulas. */
const PLAIN_NUMBER = /^[+-]?[\d][\d. ]*$/;

/**
 * Serializes one CSV cell: RFC 4180 quoting plus a leading apostrophe on text
 * that a spreadsheet would otherwise run as a formula. The one CSV escaper for
 * every export; importers undo the prefix with `stripFormulaGuard`.
 */
export function escapeCsvCell(value: unknown): string {
    let str = value == null ? '' : String(value);
    if (FORMULA_TRIGGER.test(str) && !PLAIN_NUMBER.test(str)) str = `'${str}`;
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Restores text that `escapeCsvCell` guarded, so exported CSVs re-import unchanged. */
export function stripFormulaGuard(cell: string): string {
    return cell.startsWith("'") && FORMULA_TRIGGER.test(cell.slice(1)) ? cell.slice(1) : cell;
}

export function toCsv(rows: Record<string, unknown>[], explicitHeaders?: string[]): string {
    const headers = explicitHeaders ?? (rows.length > 0 ? Object.keys(rows[0]) : []);
    if (headers.length === 0) return '';
    return [
        headers.map(escapeCsvCell).join(','),
        ...rows.map(row => headers.map(h => escapeCsvCell(row[h])).join(',')),
    ].join('\n');
}

/** Escapes text for XML/HTML and drops characters that are illegal in XML 1.0. */
export function escapeXml(value: unknown): string {
    return String(value ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
        // Unpaired surrogates make the whole file unparseable.
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}
