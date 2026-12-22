import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { Access } from '../../../prisma/generated/enums.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onJoinRoom from '../../routes/event-handlers/joinRoom.handler.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { IoClientEvent, IoEvent, StreamedDynamicDocument } from '../../routes/socketEventTypes.js';
import { createTestStudentGroup, createTestUser } from './helpers.js';

type Listener = (payload: StreamedDynamicDocument) => void;

/**
 * Records what the handlers do with the socket: joined rooms, STREAM_UPDATE listeners and relayed updates.
 */
const createFakeSocket = () => {
    const listeners = new Set<Listener>();
    const emit = vi.fn();
    const socket = {
        id: randomUUID(),
        join: vi.fn(),
        leave: vi.fn(),
        on: vi.fn((_event: string, listener: Listener) => listeners.add(listener)),
        off: vi.fn((_event: string, listener: Listener) => listeners.delete(listener)),
        to: () => ({ except: () => ({ emit }) })
    };
    const streamUpdate = (roomId: string) => {
        listeners.forEach((listener) => listener({ id: randomUUID(), data: {}, roomId }));
    };
    return { socket, emit, streamUpdate };
};

const join = (user: Awaited<ReturnType<typeof createTestUser>>, roomId: string) => {
    const fake = createFakeSocket();
    return joinWith(fake, user, roomId).then((joined) => ({ ...fake, joined }));
};

const joinWith = (
    fake: ReturnType<typeof createFakeSocket>,
    user: Awaited<ReturnType<typeof createTestUser>>,
    roomId: string
) => {
    return new Promise<boolean>((resolve) => {
        onJoinRoom(user, fake.socket as any)(roomId, resolve);
    });
};

const leaveWith = (
    fake: ReturnType<typeof createFakeSocket>,
    user: Awaited<ReturnType<typeof createTestUser>>,
    roomId: string
) => {
    return new Promise<boolean>((resolve) => {
        onLeaveRoom(user, fake.socket as any)(roomId, resolve);
    });
};

const createDocumentRoot = (
    access: Access,
    permissions: { userId?: string; groupId?: string; access: Access } = { access }
) => {
    return prisma.documentRoot.create({
        data: {
            id: randomUUID(),
            access,
            rootUserPermissions: permissions.userId
                ? { create: { userId: permissions.userId, access: permissions.access } }
                : undefined,
            rootGroupPermissions: permissions.groupId
                ? { create: { studentGroupId: permissions.groupId, access: permissions.access } }
                : undefined
        }
    });
};

const expectStreaming = (result: Awaited<ReturnType<typeof join>>, roomId: string, streams: boolean) => {
    result.streamUpdate(roomId);
    expect(result.emit).toHaveBeenCalledTimes(streams ? 1 : 0);
};

describe('JOIN_ROOM', () => {
    describe('student group', () => {
        it('lets members and admins join, without registering a dynamic stream', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            const admin = await createTestUser(Role.ADMIN);
            const group = await createTestStudentGroup('class', [teacher.id], [student.id]);
            await prisma.studentGroup.update({ where: { id: group.id }, data: { canPresent: true } });

            for (const user of [student, teacher, admin]) {
                const result = await join(user, group.id);
                expect(result.joined).toBe(true);
                expect(result.socket.join).toHaveBeenCalledWith(group.id);
                // group streams are relayed by STREAM_UPDATE itself, a second listener would relay them twice
                expectStreaming(result, group.id, false);
            }
        });

        it('rejects students and teachers who are not members', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            const group = await createTestStudentGroup('class', [], []);

            for (const user of [student, teacher]) {
                const result = await join(user, group.id);
                expect(result.joined).toBe(false);
                expect(result.socket.join).not.toHaveBeenCalled();
            }
        });
    });

    describe('user', () => {
        it('lets teachers join users of a group they administrate, and admins any user', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            const admin = await createTestUser(Role.ADMIN);
            await createTestStudentGroup('class', [teacher.id], [student.id]);

            for (const user of [teacher, admin]) {
                const result = await join(user, student.id);
                expect(result.joined).toBe(true);
                expectStreaming(result, student.id, false);
            }
        });

        it('rejects teachers who do not administrate the user', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            const otherTeacher = await createTestUser(Role.TEACHER);
            await createTestStudentGroup('class', [otherTeacher.id], [student.id, teacher.id]);

            const result = await join(teacher, student.id);
            expect(result.joined).toBe(false);
            expect(result.socket.join).not.toHaveBeenCalled();
        });

        it('rejects students, also for classmates', async () => {
            const student = await createTestUser(Role.STUDENT);
            const classmate = await createTestUser(Role.STUDENT);
            await createTestStudentGroup('class', [], [student.id, classmate.id]);

            const result = await join(student, classmate.id);
            expect(result.joined).toBe(false);
        });
    });

    describe('document root', () => {
        it('lets teachers with write access join and stream', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);

            const result = await join(teacher, root.id);
            expect(result.joined).toBe(true);
            expectStreaming(result, root.id, true);
        });

        it('lets teachers with read access join, but not stream', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RO_DocumentRoot);

            const result = await join(teacher, root.id);
            expect(result.joined).toBe(true);
            expectStreaming(result, root.id, false);
        });

        it('counts the permissions of the groups of the teacher', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const group = await createTestStudentGroup('teachers', [], [teacher.id]);
            const root = await createDocumentRoot(Access.None_DocumentRoot, {
                groupId: group.id,
                access: Access.RW_StudentGroup
            });

            const result = await join(teacher, root.id);
            expect(result.joined).toBe(true);
            expectStreaming(result, root.id, true);
        });

        it('rejects teachers whose user permission denies access', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot, {
                userId: teacher.id,
                access: Access.None_User
            });

            const result = await join(teacher, root.id);
            expect(result.joined).toBe(false);
        });

        it('ignores the permissions of the students a teacher administrates', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const student = await createTestUser(Role.STUDENT);
            await createTestStudentGroup('class', [teacher.id], [student.id]);
            const root = await createDocumentRoot(Access.None_DocumentRoot, {
                userId: student.id,
                access: Access.RW_User
            });

            const result = await join(teacher, root.id);
            expect(result.joined).toBe(false);
        });

        it('rejects students, also with write access', async () => {
            const student = await createTestUser(Role.STUDENT);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);

            const result = await join(student, root.id);
            expect(result.joined).toBe(false);
        });

        it('lets admins join and stream without permissions', async () => {
            const admin = await createTestUser(Role.ADMIN);
            const root = await createDocumentRoot(Access.None_DocumentRoot);

            const result = await join(admin, root.id);
            expect(result.joined).toBe(true);
            expectStreaming(result, root.id, true);
        });

        it('relays an update once after joining twice, and none after leaving', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);
            const fake = createFakeSocket();

            await joinWith(fake, teacher, root.id);
            await joinWith(fake, teacher, root.id);
            fake.streamUpdate(root.id);
            expect(fake.emit).toHaveBeenCalledTimes(1);
            expect(fake.emit).toHaveBeenCalledWith(IoEvent.CHANGED_DOCUMENT, expect.anything());

            await leaveWith(fake, teacher, root.id);
            fake.streamUpdate(root.id);
            expect(fake.emit).toHaveBeenCalledTimes(1);
            expect(fake.socket.off).toHaveBeenCalledWith(IoClientEvent.STREAM_UPDATE, expect.any(Function));
        });
    });

    describe('unknown room', () => {
        it('rejects students and teachers', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);

            for (const user of [student, teacher]) {
                const result = await join(user, randomUUID());
                expect(result.joined).toBe(false);
                expect(result.socket.join).not.toHaveBeenCalled();
            }
        });

        it('lets admins join, without streaming', async () => {
            const admin = await createTestUser(Role.ADMIN);
            const roomId = randomUUID();

            const result = await join(admin, roomId);
            expect(result.joined).toBe(true);
            expectStreaming(result, roomId, false);
        });
    });

    it('acknowledges false when a query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const spy = vi.spyOn(prisma.studentGroup, 'findUnique').mockRejectedValueOnce(new Error('db down'));

        const result = await join(teacher, randomUUID());
        expect(result.joined).toBe(false);
        expect(result.socket.join).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});
