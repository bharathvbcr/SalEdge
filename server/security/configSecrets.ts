import type Database from 'better-sqlite3';

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a Gemini key that older builds stored in the plaintext config collection. */
export function readConfigGeminiKey(value: unknown): string | undefined {
    if (!isPlainObject(value) || !isPlainObject(value.preferences)) return undefined;
    const aiSettings = value.preferences.aiSettings;
    const key = isPlainObject(aiSettings) ? aiSettings.geminiApiKey : undefined;
    return typeof key === 'string' && key.trim() ? key.trim() : undefined;
}

/** Credentials belong in the SecretStore: never persist or serve them inside config. */
export function stripConfigSecrets(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    const preferences = value.preferences;
    if (!isPlainObject(preferences)) return value;
    const aiSettings = preferences.aiSettings;
    if (!isPlainObject(aiSettings) || !('geminiApiKey' in aiSettings)) return value;

    const { geminiApiKey: _stripped, ...cleanAiSettings } = aiSettings;
    return {
        ...value,
        preferences: {
            ...preferences,
            aiSettings: cleanAiSettings,
        },
    };
}

/** Removes a config Gemini key from a stored config collection or `_snapshot_*` payload. */
function stripStoredSecrets(key: string, value: unknown): unknown {
    if (!key.startsWith('_snapshot_')) return stripConfigSecrets(value);
    const snapshot = value as { data?: Record<string, unknown> } | null;
    if (!snapshot?.data || !('config' in snapshot.data)) return value;
    return { ...snapshot, data: { ...snapshot.data, config: stripConfigSecrets(snapshot.data.config) } };
}

/** Deletes every plaintext credential from an open database handle. */
export function purgeSecrets(handle: Database.Database): void {
    const update = handle.prepare('UPDATE app_data SET value = ? WHERE key = ?');
    const purge = handle.transaction(() => {
        handle.prepare(`DELETE FROM app_data WHERE key = '_secrets'`).run();
        const rows = handle.prepare(`
            SELECT key, value FROM app_data
            WHERE (key IN ('config', 'live:config', 'demo:config') OR key LIKE '\\_snapshot\\_%' ESCAPE '\\') AND value LIKE '%geminiApiKey%'
        `).all() as { key: string; value: string }[];
        for (const row of rows) {
            update.run(JSON.stringify(stripStoredSecrets(row.key, JSON.parse(row.value))), row.key);
        }
    });
    purge();
}
