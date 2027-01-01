import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onAction from '../../routes/event-handlers/action.handler.js';
import { Action, IoEvent } from '../../routes/socketEventTypes.js';
import { createFakeSocket, createTestStudentGroup, createTestUser, sendAnything } from './helpers.js';

const action = { type: 'nav', url: '/' };

const sendAction = async (user: User, request: Omit<Action, 'action'>) => {
    const fake = createFakeSocket();
    const ok = await new Promise<boolean>((resolve) =>
        onAction(user, fake.socket)({ ...request, action }, resolve)
    );
    return { ...fake, ok };
};

const audienceOf = (result: Awaited<ReturnType<typeof sendAction>>) => {
    expect(result.to).toHaveBeenCalledOnce();
    expect(result.except).toHaveBeenCalledWith(result.id);
    expect(result.emit).toHaveBeenCalledWith(IoEvent.ACTION, action);
    return [result.to.mock.calls[0][0]].flat().sort();
};

/** a teacher with one administrated group and student, and a group and student of another teacher */
const createClasses = async () => {
    const teacher = await createTestUser(Role.TEACHER);
    const otherTeacher = await createTestUser(Role.TEACHER);
    const student = await createTestUser(Role.STUDENT);
    const otherStudent = await createTestUser(Role.STUDENT);
    const group = await createTestStudentGroup('class', [teacher.id], [student.id]);
    const otherGroup = await createTestStudentGroup('other class', [otherTeacher.id], [otherStudent.id]);
    return { teacher, student, otherStudent, group, otherGroup };
};

describe('ACTION', () => {
    it('sends the action of a teacher only to the groups they administrate', async () => {
        const { teacher, group, otherGroup } = await createClasses();

        const result = await sendAction(teacher, { roomIds: [group.id, otherGroup.id], userIds: [] });
        expect(result.ok).toBe(true);
        expect(audienceOf(result)).toEqual([group.id]);
    });

    it('sends the action of a teacher only to the users they administrate', async () => {
        const { teacher, student, otherStudent } = await createClasses();

        const result = await sendAction(teacher, { roomIds: [], userIds: [student.id, otherStudent.id] });
        expect(result.ok).toBe(true);
        expect(audienceOf(result)).toEqual([student.id]);
    });

    it('filters groups and users together', async () => {
        const { teacher, student, otherStudent, group, otherGroup } = await createClasses();

        const result = await sendAction(teacher, {
            roomIds: [group.id, otherGroup.id],
            userIds: [student.id, otherStudent.id]
        });
        expect(result.ok).toBe(true);
        expect(audienceOf(result)).toEqual([group.id, student.id].sort());
    });

    it('sends nothing when a teacher administrates none of the recipients', async () => {
        const { teacher, otherStudent, otherGroup } = await createClasses();

        const result = await sendAction(teacher, { roomIds: [otherGroup.id], userIds: [otherStudent.id] });
        expect(result.ok).toBe(true);
        expect(result.emit).not.toHaveBeenCalled();
    });

    it('sends the action of an admin to all recipients', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const { student, otherGroup } = await createClasses();

        const result = await sendAction(admin, { roomIds: [otherGroup.id], userIds: [student.id] });
        expect(result.ok).toBe(true);
        expect(audienceOf(result)).toEqual([otherGroup.id, student.id].sort());
    });

    it.each([Role.TEACHER, Role.ADMIN])('sends an action without recipients to nobody (%s)', async (role) => {
        const user = await createTestUser(role);

        const result = await sendAction(user, { roomIds: [], userIds: [] });
        expect(result.ok).toBe(true);
        expect(result.emit).not.toHaveBeenCalled();
    });

    it('acknowledges false when the group query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        vi.spyOn(prisma.studentGroup, 'findMany').mockRejectedValueOnce(new Error('db down'));

        const result = await sendAction(teacher, { roomIds: [randomUUID()], userIds: [] });
        expect(result.ok).toBe(false);
        expect(result.emit).not.toHaveBeenCalled();
    });

    it('acknowledges false when the user query after the group query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        // the first call resolves the groups, the second the users
        vi.spyOn(prisma.studentGroup, 'findMany')
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(new Error('db down'));

        const result = await sendAction(teacher, { roomIds: [randomUUID()], userIds: [randomUUID()] });
        expect(result.ok).toBe(false);
        expect(result.emit).not.toHaveBeenCalled();
    });
});

// admins send without a query, so nothing catches a malformed request for them
describe('ACTION with a malformed request', () => {
    it.each([
        { case: 'no request', request: null },
        { case: 'roomIds that are not a list', request: { action, roomIds: 'room', userIds: [] } },
        { case: 'userIds that are not a list', request: { action, roomIds: [], userIds: null } },
        { case: 'an id that is not a string', request: { action, roomIds: [{ id: 'room' }], userIds: [] } }
    ])('acknowledges false for $case', async ({ request }) => {
        const admin = await createTestUser(Role.ADMIN);
        const fake = createFakeSocket();

        const ok = await new Promise((resolve) =>
            sendAnything(onAction(admin, fake.socket), request, resolve)
        );
        expect(ok).toBe(false);
        expect(fake.emit).not.toHaveBeenCalled();
    });

    it('ignores a request without a callback', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const fake = createFakeSocket();

        sendAnything(onAction(admin, fake.socket), { action, roomIds: [randomUUID()], userIds: [] });
        expect(fake.emit).not.toHaveBeenCalled();
    });
});
