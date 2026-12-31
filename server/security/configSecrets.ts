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
