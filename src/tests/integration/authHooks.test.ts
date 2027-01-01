import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoEvent } from '../../routes/socketEventTypes.js';
import { notify } from '../../socketIoServer.js';
import { createTestStudentGroup, createTestUser } from './helpers.js';

/** ./setup.ts mocks the auth module for all other tests, but its hooks only run in the real better-auth instance. */
const { auth } = await vi.importActual<typeof import('../../auth.js')>('../../auth.js');

const PASSWORD = 'a-secure-password';

const signInAs = async (role: Role) => {
    const user = await createTestUser(role);
    const context = await auth.$context;
    await prisma.account.create({
        data: {
            id: randomUUID(),
            userId: user.id,
            accountId: user.id,
            providerId: 'credential',
            password: await context.password.hash(PASSWORD)
        }
    });
    const { headers } = await auth.api.signInEmail({
        body: { email: user.email, password: PASSWORD },
        returnHeaders: true
    });
    const cookie = headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
    return { user, headers: new Headers({ cookie }) };
};

const setPassword = (headers: Headers, userId: string) =>
    auth.api.setUserPassword({ body: { userId, newPassword: 'another-password' }, headers });

const credentialPassword = async (userId: string) => {
    const account = await prisma.account.findFirst({ where: { userId, providerId: 'credential' } });
    return account?.password;
};

const addCredentialAccount = (userId: string) =>
    prisma.account.create({
        data: { id: randomUUID(), userId, accountId: userId, providerId: 'credential', password: 'hash' }
    });

describe('better-auth /admin/set-user-password', () => {
    it('lets a teacher set the password of a student of their group', async () => {
        const { user: teacher, headers } = await signInAs(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);
        await addCredentialAccount(student.id);

        const result = await setPassword(headers, student.id);

        expect(result.status).toBe(true);
        expect(await credentialPassword(student.id)).not.toBe('hash');
    });

    it('rejects a teacher for a student outside their groups', async () => {
        const { headers } = await signInAs(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await addCredentialAccount(student.id);

        await expect(setPassword(headers, student.id)).rejects.toMatchObject({ status: 'FORBIDDEN' });
        expect(await credentialPassword(student.id)).toBe('hash');
    });

    it('rejects a teacher for an admin of their group', async () => {
        const { user: teacher, headers } = await signInAs(Role.TEACHER);
        const admin = await createTestUser(Role.ADMIN);
        await createTestStudentGroup('class', [teacher.id], [admin.id]);
        await addCredentialAccount(admin.id);

        await expect(setPassword(headers, admin.id)).rejects.toMatchObject({ status: 'FORBIDDEN' });
        expect(await credentialPassword(admin.id)).toBe('hash');
    });

    it('lets an admin set the password of a teacher', async () => {
        const { headers } = await signInAs(Role.ADMIN);
        const teacher = await createTestUser(Role.TEACHER);
        await addCredentialAccount(teacher.id);

        const result = await setPassword(headers, teacher.id);

        expect(result.status).toBe(true);
        expect(await credentialPassword(teacher.id)).not.toBe('hash');
    });
});

/** The users whose pages were told to reload, in the shape the frontend reads the action */
const reloadedUserIds = () => {
    return vi
        .mocked(notify)
        .mock.calls.map(([notification]) => notification)
        .filter((n) => n.event === IoEvent.ACTION)
        .map((n) => {
            expect(n.message).toEqual({ type: 'nav-reload' });
            return n.to;
        })
        .flat();
};

describe('better-auth reloads', () => {
    it('reloads the pages of a user whose role an admin sets', async () => {
        const { headers } = await signInAs(Role.ADMIN);
        const student = await createTestUser(Role.STUDENT);

        await auth.api.setRole({ body: { userId: student.id, role: Role.TEACHER }, headers });

        expect(reloadedUserIds()).toEqual([student.id]);
    });

    it('reloads nothing when the role change is rejected', async () => {
        const { headers } = await signInAs(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);

        await expect(
            auth.api.setRole({ body: { userId: student.id, role: Role.TEACHER }, headers })
        ).rejects.toMatchObject({ status: 'FORBIDDEN' });
        expect(reloadedUserIds()).toEqual([]);
    });

    it.each<[string, object, boolean]>([
        ['with a role', { role: Role.TEACHER }, true],
        ['without a role', { name: 'Renamed' }, false]
    ])('reloads the pages of a user updated %s', async (_name, data, reloads) => {
        const { headers } = await signInAs(Role.ADMIN);
        const student = await createTestUser(Role.STUDENT);

        await auth.api.adminUpdateUser({ body: { userId: student.id, data }, headers });

        expect(reloadedUserIds()).toEqual(reloads ? [student.id] : []);
    });

    it('reloads the pages of a banned user', async () => {
        const { headers } = await signInAs(Role.ADMIN);
        const student = await createTestUser(Role.STUDENT);

        await auth.api.banUser({ body: { userId: student.id }, headers });

        expect(reloadedUserIds()).toEqual([student.id]);
    });
});
