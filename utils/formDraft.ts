export interface FormDraftStore<T> {
    save: (draft: T) => void;
    load: () => T | null;
    clear: () => void;
    has: () => boolean;
    loadValidated: () => T | null;
    isValid: (draft: unknown) => draft is T;
}

function getStorage(): Storage | null {
    try {
        if (typeof sessionStorage === 'undefined') return null;
        return sessionStorage;
    } catch {
        return null;
    }
}

export function createFormDraftStore<T>(
    key: string,
    validator: (draft: unknown) => draft is T
): FormDraftStore<T> {
    const save = (draft: T) => {
        const storage = getStorage();
        if (!storage) return;
        try {
            storage.setItem(key, JSON.stringify(draft));
        } catch {
            /* ignore storage quota / private mode errors */
        }
    };

    const load = (): T | null => {
        const storage = getStorage();
        if (!storage) return null;
        try {
            const raw = storage.getItem(key);
            return raw ? (JSON.parse(raw) as T) : null;
        } catch {
            return null;
        }
    };

    const clear = () => {
        const storage = getStorage();
        if (!storage) return;
        try {
            storage.removeItem(key);
        } catch {
            /* ignore */
        }
    };

    const loadValidated = (): T | null => {
        const draft = load();
        if (!draft) return null;
        if (!validator(draft)) {
            clear();
            return null;
        }
        return draft;
    };

    const has = (): boolean => {
        const draft = load();
        return !!draft && validator(draft);
    };

    return {
        save,
        load,
        clear,
        has,
        loadValidated,
        isValid: validator,
    };
}
