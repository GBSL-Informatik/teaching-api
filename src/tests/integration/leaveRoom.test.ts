import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { streamRoomOf } from '../../routes/socketRooms.js';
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

    it('does not leave the stream room of an activity, which the server manages', async () => {
        const teacher = await createTestUser(Role.TEACHER);

        const result = await leave(teacher, streamRoomOf(randomUUID()));
        expect(result.left).toBe(false);
        expect(result.leave).not.toHaveBeenCalled();
    });

    it('acknowledges false for students when a query fails', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], []);
        vi.spyOn(prisma.userStudentGroup, 'findMany').mockRejectedValueOnce(new Error('db down'));

        const result = await leave(student, group.id);
        expect(result.left).toBe(false);
        expect(result.leave).not.toHaveBeenCalled();
    });

    it('ignores a request without a callback', async () => {
        const user = await createTestUser(Role.STUDENT);
        const classmate = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [classmate.id]);
        const fake = createFakeSocket();

        await sendAnything(onLeaveRoom(user, fake.socket), group.id);
        expect(fake.leave).not.toHaveBeenCalled();
    });
});
