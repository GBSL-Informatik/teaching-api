import { describe, expect, it, vi } from 'vitest';
import { auth } from '../../auth.js';
import User, { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoRoom } from '../../routes/socketEvents.js';
import { notify } from '../../socketIoServer.js';
import { API_URL, agentAs, createTestStudentGroup, createTestUser } from './helpers.js';

const addAccount = (userId: string, providerId: string, password?: string) =>
    prisma.account.create({
        data: { userId, providerId, accountId: userId, password }
    });

describe('User.canManagePassword', () => {
    it('allows admins to manage any user', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);

        expect(await User.canManagePassword(admin, teacher.id)).toBe(true);
        expect(await User.canManagePassword(admin, student.id)).toBe(true);
    });

    it('allows teachers to manage students of groups they administrate', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);

        expect(await User.canManagePassword(teacher, student.id)).toBe(true);
    });

    it('rejects teachers for students of groups they do not administrate', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const otherTeacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        const unrelatedStudent = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('member only', [otherTeacher.id], [teacher.id, student.id]);
        await createTestStudentGroup('own', [teacher.id], []);

        expect(await User.canManagePassword(teacher, student.id)).toBe(false);
        expect(await User.canManagePassword(teacher, unrelatedStudent.id)).toBe(false);
    });

    it('rejects teachers for teachers and admins, even in their own groups', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const otherTeacher = await createTestUser(Role.TEACHER);
        const admin = await createTestUser(Role.ADMIN);
        await createTestStudentGroup('class', [teacher.id], [otherTeacher.id, admin.id]);

        expect(await User.canManagePassword(teacher, otherTeacher.id)).toBe(false);
        expect(await User.canManagePassword(teacher, admin.id)).toBe(false);
        expect(await User.canManagePassword(teacher, teacher.id)).toBe(false);
    });

    it('rejects students and missing actors', async () => {
        const student = await createTestUser(Role.STUDENT);
        const otherStudent = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [student.id], [otherStudent.id]);

        expect(await User.canManagePassword(student, otherStudent.id)).toBe(false);
        expect(await User.canManagePassword(null, otherStudent.id)).toBe(false);
    });
});

describe('POST /admin/users/:id/linkUserPassword', () => {
    it('lets a teacher link a password to a student of their group', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);

        const res = await agentAs(teacher.id)
            .post(`${API_URL}/admin/users/${student.id}/linkUserPassword`)
            .send({ pw: 'a-secure-password' });

        expect(res.status).toBe(201);
        expect(auth.api.setUserPassword).toHaveBeenCalledWith(
            expect.objectContaining({ body: { newPassword: 'a-secure-password', userId: student.id } })
        );
        const accounts = await prisma.account.findMany({ where: { userId: student.id } });
        expect(accounts.map((a) => a.providerId)).toEqual(['credential']);
    });

    it('rejects a teacher for a student outside their groups', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);

        const res = await agentAs(teacher.id)
            .post(`${API_URL}/admin/users/${student.id}/linkUserPassword`)
            .send({ pw: 'a-secure-password' });

        expect(res.status).toBe(403);
        expect(await prisma.account.count({ where: { userId: student.id } })).toBe(0);
    });

    it('rejects a teacher for an admin', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const admin = await createTestUser(Role.ADMIN);
        await createTestStudentGroup('class', [teacher.id], [admin.id]);

        const res = await agentAs(teacher.id)
            .post(`${API_URL}/admin/users/${admin.id}/linkUserPassword`)
            .send({ pw: 'a-secure-password' });

        expect(res.status).toBe(403);
        expect(await prisma.account.count({ where: { userId: admin.id } })).toBe(0);
    });

    it('removes the credential account when setting the password fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);
        vi.mocked(auth.api.setUserPassword).mockRejectedValueOnce(new Error('password too short'));

        const res = await agentAs(teacher.id)
            .post(`${API_URL}/admin/users/${student.id}/linkUserPassword`)
            .send({ pw: 'short' });

        expect(res.status).toBe(403);
        expect(await prisma.account.count({ where: { userId: student.id } })).toBe(0);
    });

    it('lets an admin link a password to a teacher', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const teacher = await createTestUser(Role.TEACHER);

        const res = await agentAs(admin.id)
            .post(`${API_URL}/admin/users/${teacher.id}/linkUserPassword`)
            .send({ pw: 'a-secure-password' });

        expect(res.status).toBe(201);
    });
});

describe('POST /admin/users/:id/revokeUserPassword', () => {
    it('lets a teacher revoke the password of a student of their group', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);
        await addAccount(student.id, 'microsoft');
        await addAccount(student.id, 'credential', 'hash');

        const res = await agentAs(teacher.id).post(`${API_URL}/admin/users/${student.id}/revokeUserPassword`);

        expect(res.status).toBe(204);
        const accounts = await prisma.account.findMany({ where: { userId: student.id } });
        expect(accounts.map((a) => a.providerId)).toEqual(['microsoft']);
    });

    it('notifies the acting teacher, who is not in the admin room', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await createTestStudentGroup('class', [teacher.id], [student.id]);
        await addAccount(student.id, 'microsoft');
        await addAccount(student.id, 'credential', 'hash');
        vi.mocked(notify).mockClear();

        await agentAs(teacher.id).post(`${API_URL}/admin/users/${student.id}/revokeUserPassword`);

        expect(notify).toHaveBeenCalledTimes(1);
        expect(vi.mocked(notify).mock.calls[0][0].to).toEqual([IoRoom.ADMIN, student.id, teacher.id]);
    });

    it('rejects a teacher for a student outside their groups', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const student = await createTestUser(Role.STUDENT);
        await addAccount(student.id, 'microsoft');
        await addAccount(student.id, 'credential', 'hash');

        const res = await agentAs(teacher.id).post(`${API_URL}/admin/users/${student.id}/revokeUserPassword`);

        expect(res.status).toBe(403);
        expect(await prisma.account.count({ where: { userId: student.id } })).toBe(2);
    });

    it('rejects a teacher for another teacher', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const otherTeacher = await createTestUser(Role.TEACHER);
        await createTestStudentGroup('class', [teacher.id], [otherTeacher.id]);
        await addAccount(otherTeacher.id, 'microsoft');
        await addAccount(otherTeacher.id, 'credential', 'hash');

        const res = await agentAs(teacher.id).post(
            `${API_URL}/admin/users/${otherTeacher.id}/revokeUserPassword`
        );

        expect(res.status).toBe(403);
        expect(await prisma.account.count({ where: { userId: otherTeacher.id } })).toBe(2);
    });
});
