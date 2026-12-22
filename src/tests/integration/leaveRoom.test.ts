import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { createFakeSocket, createTestStudentGroup, createTestUser } from './helpers.js';

const leave = (user: Awaited<ReturnType<typeof createTestUser>>, roomId: string) => {
    const fake = createFakeSocket();
    return new Promise<boolean>((resolve) => {
        onLeaveRoom(user, fake.socket as any)(roomId, resolve);
    }).then((left) => ({ ...fake, left }));
};

describe('LEAVE_ROOM', () => {
    it('lets students leave a group they are not a member of', async () => {
        const student = await createTestUser(Role.STUDENT);
        const classmate = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [classmate.id]);

        const result = await leave(student, group.id);
        expect(result.left).toBe(true);
        expect(result.socket.leave).toHaveBeenCalledWith(group.id);
    });

    it('keeps students in their own groups', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [student.id]);

        const result = await leave(student, group.id);
        expect(result.left).toBe(false);
        expect(result.socket.leave).not.toHaveBeenCalled();
    });

    it('acknowledges false for students when a query fails', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], []);
        const spy = vi.spyOn(prisma.userStudentGroup, 'findMany').mockRejectedValueOnce(new Error('db down'));

        const result = await leave(student, group.id);
        expect(result.left).toBe(false);
        expect(result.socket.leave).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});
