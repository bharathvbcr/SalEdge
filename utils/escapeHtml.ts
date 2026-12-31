const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape user-entered text before it is written into a print document. */
export function escapeHtml(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, ch => ENTITIES[ch]);
}
