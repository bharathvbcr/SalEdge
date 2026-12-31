import assert from 'node:assert/strict';

/** Signs in a seeded account, replacing its default password as the server demands. Returns the session token. */
export async function signIn(base: string, username: string, defaultPassword: string): Promise<string> {
    const send = async (path: string, body: unknown, token?: string) => {
        const res = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, `${path} for ${username} must succeed`);
        return ((await res.json()) as { token: string }).token;
    };
    const token = await send('/api/auth/login', { username, password: defaultPassword });
    return send('/api/auth/change-password', {
        currentPassword: defaultPassword,
        newPassword: `Rotated-${username}-Password!1`,
    }, token);
}

/**
 * `fetch` that fills in the current version(s) on a collection PUT or import
 * that names none, the way a client that has just loaded the data would.
 */
export async function versionedFetch(url: string, options: RequestInit = {}): Promise<Response> {
    const { pathname, origin } = new URL(url);
    const isPut = options.method === 'PUT' && pathname.startsWith('/api/data/');
    const isImport = options.method === 'POST' && pathname === '/api/data/import';
    if ((!isPut && !isImport) || typeof options.body !== 'string') return fetch(url, options);

    const body = JSON.parse(options.body) as Record<string, unknown>;
    const read = (path: string) => fetch(`${origin}${path}`, { headers: options.headers });
    if (isPut && body.version === undefined) {
        const current = await read(pathname);
        if (current.ok) body.version = ((await current.json()) as { version: number }).version;
        else if (current.status === 404) body.version = 0;
    } else if (isImport && body.expectedVersions === undefined) {
        const all = (await (await read('/api/data')).json()) as { __versions?: Record<string, number> };
        body.expectedVersions = Object.fromEntries(Object.keys(body).map(key => [key, all.__versions?.[key] ?? 0]));
    }
    return fetch(url, { ...options, body: JSON.stringify(body) });
}
