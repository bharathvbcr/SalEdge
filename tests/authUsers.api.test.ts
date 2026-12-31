import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';

describe('auth lifecycle and user management (in-process API)', () => {
    let app: TestAppHandle;
    let adminToken: string;
    let adminId: number;
    let staffId: number;

    before(async () => {
        app = await startTestApp({ allowRegistration: false });
        const adminLogin = await app.login('admin', 'admin123');
        adminToken = adminLogin.token;
        adminId = adminLogin.user.id;
        const staffLogin = await app.login('staff', 'staff123');
        staffId = staffLogin.user.id;
    });

    after(async () => {
        await app.close();
    });

    describe('auth login, me, and change-password', () => {
        it('rejects missing credentials with 400 and invalid credentials with 401', async () => {
            const missing = await app.request('/api/auth/login', {
                method: 'POST',
                body: { username: 'admin' },
            });
            assert.equal(missing.status, 400);

            const wrong = await app.request('/api/auth/login', {
                method: 'POST',
                body: { username: 'admin', password: 'wrong-password' },
            });
            assert.equal(wrong.status, 401);
        });

        it('returns authenticated profile and registration status from GET /api/auth/me', async () => {
            const res = await app.request('/api/auth/me', { token: adminToken });
            assert.equal(res.status, 200);
            assert.equal(res.json.user.username, 'admin');
            assert.equal(res.json.user.role, 'admin');
            assert.equal(res.json.user.mustChangePassword, false);
            assert.equal(res.json.allowRegistration, false);
        });

        it('limits un-rotated seeded accounts to the password-change flow', async () => {
            const fresh = await startTestApp({ seededPasswordsRotated: false });
            try {
                const login = await fresh.login('admin', 'admin123');
                assert.equal(login.mustChangePassword, true);

                const me = await fresh.request('/api/auth/me', { token: login.token });
                assert.equal(me.status, 200);
                assert.equal(me.json.user.mustChangePassword, true);

                const blocked = await fresh.request('/api/data', { token: login.token });
                assert.equal(blocked.status, 403);
                assert.equal(blocked.json.code, 'PASSWORD_CHANGE_REQUIRED');
            } finally {
                await fresh.close();
            }
        });

        it('validates and executes POST /api/auth/change-password and clears mustChangePassword', async () => {
            const created = await app.request('/api/users', {
                method: 'POST',
                token: adminToken,
                body: { username: 'pwuser', password: 'initialPassword', displayName: 'PW User', role: 'staff' },
            });
            assert.equal(created.status, 201);

            const login = await app.login('pwuser', 'initialPassword');

            const shortPw = await app.request('/api/auth/change-password', {
                method: 'POST',
                token: login.token,
                body: { currentPassword: 'initialPassword', newPassword: 'short' },
            });
            assert.equal(shortPw.status, 400);

            const samePw = await app.request('/api/auth/change-password', {
                method: 'POST',
                token: login.token,
                body: { currentPassword: 'initialPassword', newPassword: 'initialPassword' },
            });
            assert.equal(samePw.status, 400);

            const wrongCurrent = await app.request('/api/auth/change-password', {
                method: 'POST',
                token: login.token,
                body: { currentPassword: 'wrongPassword', newPassword: 'newSecurePassword1' },
            });
            assert.equal(wrongCurrent.status, 401);

            const ok = await app.request('/api/auth/change-password', {
                method: 'POST',
                token: login.token,
                body: { currentPassword: 'initialPassword', newPassword: 'newSecurePassword1' },
            });
            assert.equal(ok.status, 200);
            assert.equal(ok.json.ok, true);
            assert.equal(ok.json.user.mustChangePassword, false);

            const oldLogin = await app.request('/api/auth/login', {
                method: 'POST',
                body: { username: 'pwuser', password: 'initialPassword' },
            });
            assert.equal(oldLogin.status, 401);

            const newLogin = await app.login('pwuser', 'newSecurePassword1');
            assert.equal(newLogin.user.username, 'pwuser');
            assert.equal(newLogin.mustChangePassword, false);
        });

        it('transparently upgrades legacy bcrypt hashes to scrypt on login', async () => {
            const legacyHash = bcrypt.hashSync('legacyPass123', 4);
            const user = app.db.createUser('legacyuser', 'placeholder', 'Legacy User', 'staff');
            app.db.updateUserPassword(user.id, legacyHash);

            const login = await app.login('legacyuser', 'legacyPass123');
            assert.equal(login.user.username, 'legacyuser');

            const updated = app.db.getUserById(user.id)!;
            assert.ok(updated.password_hash.startsWith('scrypt$'), 'password hash should be upgraded to scrypt');
        });
    });

    describe('registration rules', () => {
        it('blocks /api/auth/register with 403 when disabled and users already exist', async () => {
            const res = await app.request('/api/auth/register', {
                method: 'POST',
                body: { username: 'blocked', password: 'password123' },
            });
            assert.equal(res.status, 403);
        });

        it('allows first-user bootstrap as admin even when allowRegistration is false', async () => {
            const emptyApp = await startTestApp({ seedUsers: false, allowRegistration: false });
            try {
                const first = await emptyApp.request('/api/auth/register', {
                    method: 'POST',
                    body: { username: 'Founder', password: 'password123', displayName: 'Shop Owner' },
                });
                assert.equal(first.status, 201);
                assert.equal(first.json.user.username, 'founder');
                assert.equal(first.json.user.role, 'admin');
                assert.ok(first.json.token);

                const second = await emptyApp.request('/api/auth/register', {
                    method: 'POST',
                    body: { username: 'seconduser', password: 'password123' },
                });
                assert.equal(second.status, 403);
            } finally {
                await emptyApp.close();
            }
        });

        it('validates and registers staff accounts when allowRegistration is true', async () => {
            const openApp = await startTestApp({ allowRegistration: true });
            try {
                const bad = await openApp.request('/api/auth/register', {
                    method: 'POST',
                    body: { username: 'shortpw', password: '123' },
                });
                assert.equal(bad.status, 400);

                const dup = await openApp.request('/api/auth/register', {
                    method: 'POST',
                    body: { username: 'admin', password: 'password123' },
                });
                assert.equal(dup.status, 409);

                // Requesting role=admin without an admin session must still create staff
                const ok = await openApp.request('/api/auth/register', {
                    method: 'POST',
                    body: { username: 'NewStaff', password: 'password123', role: 'admin' },
                });
                assert.equal(ok.status, 201);
                assert.equal(ok.json.user.username, 'newstaff');
                assert.equal(ok.json.user.role, 'staff');
            } finally {
                await openApp.close();
            }
        });
    });

    describe('admin user management (/api/users)', () => {
        it('lists users, validates creation, and rejects duplicate usernames with 409', async () => {
            const list = await app.request('/api/users', { token: adminToken });
            assert.equal(list.status, 200);
            assert.ok(Array.isArray(list.json.users));
            assert.ok(list.json.users.some((u: { username: string }) => u.username === 'admin'));

            const invalid = await app.request('/api/users', {
                method: 'POST',
                token: adminToken,
                body: { username: 'bob', password: '123' },
            });
            assert.equal(invalid.status, 400);

            const created = await app.request('/api/users', {
                method: 'POST',
                token: adminToken,
                body: { username: 'Alice', password: 'password123', displayName: 'Alice Manager', role: 'admin' },
            });
            assert.equal(created.status, 201);
            assert.equal(created.json.user.username, 'alice');
            assert.equal(created.json.user.role, 'admin');
            assert.equal(created.json.user.isActive, true);

            const duplicate = await app.request('/api/users', {
                method: 'POST',
                token: adminToken,
                body: { username: 'alice', password: 'password123' },
            });
            assert.equal(duplicate.status, 409);
        });

        it('enforces invalid ID (400), unknown ID (404), and self-deactivation guard (400)', async () => {
            const badId = await app.request('/api/users/not-a-number', {
                method: 'PATCH',
                token: adminToken,
                body: { displayName: 'X' },
            });
            assert.equal(badId.status, 400);

            const unknown = await app.request('/api/users/999999', {
                method: 'PATCH',
                token: adminToken,
                body: { displayName: 'Ghost' },
            });
            assert.equal(unknown.status, 404);

            const selfDeactivate = await app.request(`/api/users/${adminId}`, {
                method: 'PATCH',
                token: adminToken,
                body: { isActive: false },
            });
            assert.equal(selfDeactivate.status, 400);
            assert.equal(selfDeactivate.json.error, 'You cannot deactivate your own account');
        });

        it('updates another user role, password (forcing reset), and deactivates/invalidates their token', async () => {
            const staffBefore = await app.login('staff', 'staff123');

            const promoted = await app.request(`/api/users/${staffId}`, {
                method: 'PATCH',
                token: adminToken,
                body: { displayName: 'Senior Staff', role: 'admin', password: 'resetPassword99' },
            });
            assert.equal(promoted.status, 200);
            assert.equal(promoted.json.user.displayName, 'Senior Staff');
            assert.equal(promoted.json.user.role, 'admin');

            const relogin = await app.login('staff', 'resetPassword99');
            assert.equal(relogin.mustChangePassword, true);

            const deactivated = await app.request(`/api/users/${staffId}`, {
                method: 'PATCH',
                token: adminToken,
                body: { isActive: false },
            });
            assert.equal(deactivated.status, 200);
            assert.equal(deactivated.json.user.isActive, false);

            // The password reset revoked the old session outright.
            const rejected = await app.request('/api/auth/me', { token: staffBefore.token });
            assert.equal(rejected.status, 401);
            assert.equal(rejected.json.error, 'Invalid or expired session');
            // Deactivation also ends the session opened after the reset.
            const reloginRejected = await app.request('/api/auth/me', { token: relogin.token });
            assert.equal(reloginRejected.status, 401);
        });
    });
});
