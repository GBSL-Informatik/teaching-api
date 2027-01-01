import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { createFakeSocket, createTestStudentGroup, createTestUser, sendAnything } from './helpers.js';

const leave = async (user: User, roomId: string) => {
    const fake = createFakeSocket();
    const left = await new Promise<boolean>((resolve) => onLeaveRoom(user, fake.socket)(roomId, resolve));
    return { ...fake, left };
};

describe('LEAVE_ROOM', () => {
    it('lets students leave a group they are not a member of', async () => {
        const student = await createTestUser(Role.STUDENT);
        const classmate = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [classmate.id]);

        const result = await leave(student, group.id);
        expect(result.left).toBe(true);
        expect(result.leave).toHaveBeenCalledWith(group.id);
    });

    it('keeps students in their own groups', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [student.id]);

        const result = await leave(student, group.id);
        expect(result.left).toBe(false);
        expect(result.leave).not.toHaveBeenCalled();
    });

    it('lets teachers leave their own groups', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const group = await createTestStudentGroup('class', [teacher.id], []);

        const result = await leave(teacher, group.id);
        expect(result.left).toBe(true);
        expect(result.leave).toHaveBeenCalledWith(group.id);
    });

    it('acknowledges false for students when a query fails', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], []);
        vi.spyOn(prisma.userStudentGroup, 'findMany').mockRejectedValueOnce(new Error('db down'));

        const result = await leave(student, group.id);
        expect(result.left).toBe(false);
        expect(result.leave).not.toHaveBeenCalled();
    });
});

describe('LEAVE_ROOM with malformed arguments', () => {
    it('ignores a request without a callback', async () => {
        const user = await createTestUser(Role.STUDENT);
        const classmate = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [classmate.id]);
        const fake = createFakeSocket();

        await sendAnything(onLeaveRoom(user, fake.socket), group.id);
        expect(fake.leave).not.toHaveBeenCalled();
    });

    it('acknowledges false for a room id that is not a string', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const fake = createFakeSocket();

        const left = await new Promise((resolve) =>
            sendAnything(onLeaveRoom(teacher, fake.socket), { id: randomUUID() }, resolve)
        );
        expect(left).toBe(false);
        expect(fake.leave).not.toHaveBeenCalled();
    });
});
