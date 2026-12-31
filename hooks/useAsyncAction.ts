import { useCallback, useRef, useState } from 'react';

/**
 * Runs one server action at a time, so a double tap cannot send it twice.
 * `run` resolves to undefined when another action is still in progress.
 */
export function useAsyncAction() {
    const running = useRef(false);
    const [busy, setBusy] = useState(false);

    const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
        if (running.current) return undefined;
        running.current = true;
        setBusy(true);
        try {
            return await action();
        } finally {
            running.current = false;
            setBusy(false);
        }
    }, []);

    return { busy, run };
}
