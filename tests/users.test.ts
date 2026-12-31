/**
 * User update handler and DB-layer guard tests against an isolated temp SQLite file.
 * Dynamic imports are used so server/db.ts picks up DATABASE_PATH after it is set.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';

const TMP_DB = path.join(os.tmpdir(), `saledge-userstest-${process.pid}.sqlite`);
process.env.DATABASE_PATH = TMP_DB;

for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
}

const {
    initDb,
    closeDb,
    createUser,
    getUserById,
    updateUser,
    UserUpdateError,
} = await import('../server/db.ts');
const { updateUserHandler } = await import('../server/routes/users.ts');
const { verifyPasswordValue } = await import('../server/passwords.ts');

initDb();

after(() => {
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
    }
});

interface FakeRes {
    statusCode: number;
    body?: unknown;
    status(code: number): FakeRes;
    json(payload: unknown): FakeRes;
}

function fakeRes(): FakeRes {
    return {
        statusCode: 200,
        body: undefined,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
}

function fakeReq(params: {
    id: number | string;
    body?: Record<string, unknown>;
    actorId?: number;
}): Request {
    return {
        params: { id: String(params.id) },
        body: params.body ?? {},
        user: params.actorId !== undefined
            ? { userId: params.actorId, username: 'admin', role: 'admin', displayName: 'Admin' }
            : undefined,
    } as unknown as Request;
}

describe('user update guards (updateUserHandler + updateUser)', () => {
    const admin1 = createUser('admin1', 'secret123', 'Primary Admin', 'admin');
    const staff1 = createUser('staff1', 'staff123', 'Staff One', 'staff');

    it('rejects short and empty passwords with HTTP 400 in updateUserHandler', () => {
        const beforeHash = getUserById(staff1.id)!.password_hash;

        for (const badPassword of ['', '1', '12345']) {
            const res = fakeRes();
            updateUserHandler(
                fakeReq({ id: staff1.id, body: { password: badPassword }, actorId: admin1.id }),
                res as unknown as Response
            );
            assert.equal(res.statusCode, 400, `password "${badPassword}" must return 400`);
            assert.match((res.body as { error: string }).error, /at least 6/i);
        }

        assert.equal(getUserById(staff1.id)!.password_hash, beforeHash);
    });

    it('rejects short and empty passwords directly in updateUser before hashing', () => {
        const beforeHash = getUserById(staff1.id)!.password_hash;

        for (const badPassword of ['', 'short']) {
            assert.throws(
                () => updateUser(staff1.id, { password: badPassword }),
                (err: unknown) => err instanceof UserUpdateError && err.code === 'INVALID_PASSWORD'
            );
        }

        assert.equal(getUserById(staff1.id)!.password_hash, beforeHash);
    });

    it('accepts valid 6+ char passwords and sets must_change_password', () => {
        const res = fakeRes();
        updateUserHandler(
            fakeReq({ id: staff1.id, body: { password: 'newpass1' }, actorId: admin1.id }),
            res as unknown as Response
        );
        assert.equal(res.statusCode, 200);
        const updated = getUserById(staff1.id)!;
        assert.equal(verifyPasswordValue('newpass1', updated.password_hash), true);
        assert.equal(updated.must_change_password, 1);
    });

    it('blocks self-demotion and self-deactivation in updateUserHandler', () => {
        const admin2 = createUser('admin2', 'secret456', 'Second Admin', 'admin');

        const demoteRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin1.id, body: { role: 'staff' }, actorId: admin1.id }),
            demoteRes as unknown as Response
        );
        assert.equal(demoteRes.statusCode, 400);
        assert.match((demoteRes.body as { error: string }).error, /demote your own/i);
        assert.equal(getUserById(admin1.id)!.role, 'admin');

        const deactivateRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin1.id, body: { isActive: false }, actorId: admin1.id }),
            deactivateRes as unknown as Response
        );
        assert.equal(deactivateRes.statusCode, 400);
        assert.match((deactivateRes.body as { error: string }).error, /deactivate your own/i);
        assert.equal(getUserById(admin1.id)!.is_active, 1);

        // Clean up admin2 by demoting it (valid since admin1 is active).
        const cleanupRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin2.id, body: { role: 'staff' }, actorId: admin1.id }),
            cleanupRes as unknown as Response
        );
        assert.equal(cleanupRes.statusCode, 200);
        assert.equal(getUserById(admin2.id)!.role, 'staff');
    });

    it('protects the last active admin from demotion or deactivation', () => {
        // Add an inactive admin to verify inactive admins do not count as active admins.
        const inactiveAdmin = createUser('inactive_admin', 'secret789', 'Inactive Admin', 'admin');
        updateUser(inactiveAdmin.id, { isActive: false });
        assert.equal(getUserById(inactiveAdmin.id)!.is_active, 0);

        // Direct DB calls must refuse demoting or deactivating admin1 (the only active admin).
        assert.throws(
            () => updateUser(admin1.id, { role: 'staff' }),
            (err: unknown) => err instanceof UserUpdateError && err.code === 'LAST_ACTIVE_ADMIN'
        );
        assert.throws(
            () => updateUser(admin1.id, { isActive: false }),
            (err: unknown) => err instanceof UserUpdateError && err.code === 'LAST_ACTIVE_ADMIN'
        );

        // Handler calls from another actor ID must also return HTTP 400 (not 500).
        const demoteRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin1.id, body: { role: 'staff' }, actorId: inactiveAdmin.id }),
            demoteRes as unknown as Response
        );
        assert.equal(demoteRes.statusCode, 400);
        assert.match((demoteRes.body as { error: string }).error, /last active admin/i);

        const deactivateRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin1.id, body: { isActive: false }, actorId: inactiveAdmin.id }),
            deactivateRes as unknown as Response
        );
        assert.equal(deactivateRes.statusCode, 400);
        assert.match((deactivateRes.body as { error: string }).error, /last active admin/i);

        // Updating non-privilege fields on the last active admin still succeeds.
        const renameRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin1.id, body: { displayName: 'Primary Admin Updated' }, actorId: admin1.id }),
            renameRes as unknown as Response
        );
        assert.equal(renameRes.statusCode, 200);
        assert.equal(getUserById(admin1.id)!.display_name, 'Primary Admin Updated');
    });

    it('allows demoting or deactivating an admin when another active admin exists', () => {
        const admin3 = createUser('admin3', 'secret333', 'Third Admin', 'admin');

        const demoteRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin3.id, body: { role: 'staff' }, actorId: admin1.id }),
            demoteRes as unknown as Response
        );
        assert.equal(demoteRes.statusCode, 200);
        assert.equal(getUserById(admin3.id)!.role, 'staff');

        // Re-promote admin3, then deactivate it while admin1 remains active.
        updateUser(admin3.id, { role: 'admin' });
        const deactivateRes = fakeRes();
        updateUserHandler(
            fakeReq({ id: admin3.id, body: { isActive: false }, actorId: admin1.id }),
            deactivateRes as unknown as Response
        );
        assert.equal(deactivateRes.statusCode, 200);
        assert.equal(getUserById(admin3.id)!.is_active, 0);
    });
});
