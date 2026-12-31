export interface ShortcutItem {
    keys: string;
    description: string;
}

export interface ShortcutGroup {
    id: string;
    title: string;
    shortcuts: readonly ShortcutItem[];
}

export const GLOBAL_SHORTCUTS: readonly ShortcutItem[] = [
    { keys: 'Ctrl+K / ⌘K', description: 'Open quick navigation palette' },
    { keys: '?', description: 'Open Support & Diagnostics' },
    { keys: 'Esc', description: 'Close active modal or dialog' },
] as const;

export const SALES_SHORTCUTS = [
    { keys: 'N', description: 'New sale' },
    { keys: '/', description: 'Focus item search' },
    { keys: 'Ctrl+Enter', description: 'Record sale' },
    { keys: 'Esc', description: 'Close / back step' },
    { keys: '1 / 2 / 3', description: 'Jump wizard step' },
] as const;

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
    {
        id: 'global',
        title: 'Global Navigation & Help',
        shortcuts: GLOBAL_SHORTCUTS,
    },
    {
        id: 'sales',
        title: 'Sales & Billing',
        shortcuts: SALES_SHORTCUTS,
    },
] as const;

export function isTypingTarget(target: EventTarget | null): boolean {
    if (!target || !(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}
