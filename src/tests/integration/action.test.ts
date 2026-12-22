import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onAction from '../../routes/event-handlers/action.handler.js';
import { Action, IoEvent } from '../../routes/socketEventTypes.js';
import { createFakeSocket, createTestStudentGroup, createTestUser } from './helpers.js';

const action = { type: 'nav', url: '/' };

const sendAction = (user: Awaited<ReturnType<typeof createTestUser>>, request: Omit<Action, 'action'>) => {
    const fake = createFakeSocket();
    return new Promise<boolean>((resolve) => {
        onAction(user, fake.socket as any)({ ...request, action }, resolve);
    }).then((ok) => ({ ...fake, ok }));
};

describe('ACTION', () => {
    it('sends the action of a teacher to a group they administrate', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const group = await createTestStudentGroup('class', [teacher.id], []);

        const result = await sendAction(teacher, { roomIds: [group.id], userIds: [] });
        expect(result.ok).toBe(true);
        expect(result.emit).toHaveBeenCalledWith(IoEvent.ACTION, action);
    });

    it('acknowledges false when the room query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const spy = vi.spyOn(prisma.studentGroup, 'findMany').mockRejectedValueOnce(new Error('db down'));

        const result = await sendAction(teacher, { roomIds: [randomUUID()], userIds: [] });
        expect(result.ok).toBe(false);
        expect(result.emit).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    it('acknowledges false when the user query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const group = await createTestStudentGroup('class', [teacher.id], []);
        const spy = vi
            .spyOn(prisma.studentGroup, 'findMany')
            .mockResolvedValueOnce([{ id: group.id }] as any)
            .mockRejectedValueOnce(new Error('db down'));

        const result = await sendAction(teacher, { roomIds: [group.id], userIds: [randomUUID()] });
        expect(result.ok).toBe(false);
        expect(result.emit).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});
