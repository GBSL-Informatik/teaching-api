import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Access } from '../../../prisma/generated/enums.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onJoinRoom from '../../routes/event-handlers/joinRoom.handler.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { IoEvent } from '../../routes/socketEventTypes.js';
import {
    createFakeSocket,
    createTestStudentGroup,
    createTestUser,
    FakeSocket,
    sendAnything
} from './helpers.js';

const joinWith = (fake: FakeSocket, user: User, roomId: string) => {
    return new Promise<boolean>((resolve) => onJoinRoom(user, fake.socket)(roomId, resolve));
};

const leaveWith = (fake: FakeSocket, user: User, roomId: string) => {
    return new Promise<boolean>((resolve) => onLeaveRoom(user, fake.socket)(roomId, resolve));
};

const join = async (user: User, roomId: string) => {
    const fake = createFakeSocket();
    const joined = await joinWith(fake, user, roomId);
    return { ...fake, joined };
};

const expectJoined = async (user: User, roomId: string, { streams }: { streams: boolean }) => {
    const result = await join(user, roomId);
    expect(result.joined).toBe(true);
    expect(result.join).toHaveBeenCalledWith(roomId);

    result.streamUpdate(roomId);
    if (streams) {
        expect(result.to).toHaveBeenCalledWith(roomId);
        expect(result.except).toHaveBeenCalledWith(result.id);
        expect(result.emit).toHaveBeenCalledOnce();
        expect(result.emit).toHaveBeenCalledWith(IoEvent.CHANGED_DOCUMENT, expect.anything());
    } else {
        expect(result.emit).not.toHaveBeenCalled();
    }
};

const expectRejected = async (user: User, roomId: string) => {
    const result = await join(user, roomId);
    expect(result.joined).toBe(false);
    expect(result.join).not.toHaveBeenCalled();
};

const createDocumentRoot = (
    access: Access,
    permission?: { userId?: string; groupId?: string; access: Access }
) => {
    return prisma.documentRoot.create({
        data: {
            id: randomUUID(),
            access,
            rootUserPermissions: permission?.userId
                ? { create: { userId: permission.userId, access: permission.access } }
                : undefined,
            rootGroupPermissions: permission?.groupId
                ? { create: { studentGroupId: permission.groupId, access: permission.access } }
                : undefined
        }
    });
};

describe('JOIN_ROOM', () => {
    describe('student group', () => {
        // group streams are relayed by STREAM_UPDATE itself, a second listener would relay them twice
        it.each([Role.STUDENT, Role.TEACHER])(
            'lets a %s member join, without a dynamic stream',
            async (role) => {
                const member = await createTestUser(role);
                const group = await createTestStudentGroup('class', [], [member.id]);
                await prisma.studentGroup.update({ where: { id: group.id }, data: { canPresent: true } });

                await expectJoined(member, group.id, { streams: false });
            }
        );

        it('lets admins join groups they are not a member of', async () => {
            const admin = await createTestUser(Role.ADMIN);
            const group = await createTestStudentGroup('class', [], []);

            await expectJoined(admin, group.id, { streams: false });
        });

        it.each([Role.STUDENT, Role.TEACHER])('rejects a %s who is not a member', async (role) => {
            const user = await createTestUser(role);
            const group = await createTestStudentGroup('class', [], []);

            await expectRejected(user, group.id);
        });
    });

    describe('user', () => {
        it('lets teachers join users of a group they administrate', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            await createTestStudentGroup('class', [teacher.id], [student.id]);

            await expectJoined(teacher, student.id, { streams: false });
        });

        it('lets admins join any user', async () => {
            const student = await createTestUser(Role.STUDENT);
            const admin = await createTestUser(Role.ADMIN);

            await expectJoined(admin, student.id, { streams: false });
        });

        it('rejects teachers who are only a member of the group of the user', async () => {
            const student = await createTestUser(Role.STUDENT);
            const teacher = await createTestUser(Role.TEACHER);
            const otherTeacher = await createTestUser(Role.TEACHER);
            await createTestStudentGroup('class', [otherTeacher.id], [student.id, teacher.id]);

            await expectRejected(teacher, student.id);
        });

        it('rejects students, also for classmates', async () => {
            const student = await createTestUser(Role.STUDENT);
            const classmate = await createTestUser(Role.STUDENT);
            await createTestStudentGroup('class', [], [student.id, classmate.id]);

            await expectRejected(student, classmate.id);
        });
    });

    describe('document root', () => {
        it('lets teachers with write access join and stream', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);

            await expectJoined(teacher, root.id, { streams: true });
        });

        it('lets teachers with read access join, but not stream', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RO_DocumentRoot);

            await expectJoined(teacher, root.id, { streams: false });
        });

        it('counts the permissions of the groups of the teacher', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const group = await createTestStudentGroup('teachers', [], [teacher.id]);
            const root = await createDocumentRoot(Access.None_DocumentRoot, {
                groupId: group.id,
                access: Access.RW_StudentGroup
            });

            await expectJoined(teacher, root.id, { streams: true });
        });

        it('rejects teachers whose user permission denies access', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot, {
                userId: teacher.id,
                access: Access.None_User
            });

            await expectRejected(teacher, root.id);
        });

        it('ignores the permissions of the students a teacher administrates', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const student = await createTestUser(Role.STUDENT);
            await createTestStudentGroup('class', [teacher.id], [student.id]);
            const root = await createDocumentRoot(Access.None_DocumentRoot, {
                userId: student.id,
                access: Access.RW_User
            });

            await expectRejected(teacher, root.id);
        });

        it('rejects students, also with write access', async () => {
            const student = await createTestUser(Role.STUDENT);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);

            await expectRejected(student, root.id);
        });

        it('lets admins join and stream without permissions', async () => {
            const admin = await createTestUser(Role.ADMIN);
            const root = await createDocumentRoot(Access.None_DocumentRoot);

            await expectJoined(admin, root.id, { streams: true });
        });

        it('relays an update once after joining twice, and none after leaving', async () => {
            const teacher = await createTestUser(Role.TEACHER);
            const root = await createDocumentRoot(Access.RW_DocumentRoot);
            const fake = createFakeSocket();

            await joinWith(fake, teacher, root.id);
            await joinWith(fake, teacher, root.id);
            fake.streamUpdate(root.id);
            expect(fake.emit).toHaveBeenCalledOnce();

            await leaveWith(fake, teacher, root.id);
            fake.streamUpdate(root.id);
            expect(fake.emit).toHaveBeenCalledOnce();
        });
    });

    describe('unknown room', () => {
        it.each([Role.STUDENT, Role.TEACHER])('rejects a %s', async (role) => {
            const user = await createTestUser(role);

            await expectRejected(user, randomUUID());
        });

        it('lets admins join, without streaming', async () => {
            const admin = await createTestUser(Role.ADMIN);

            await expectJoined(admin, randomUUID(), { streams: false });
        });
    });

    it('acknowledges false when a query fails', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        vi.spyOn(prisma.studentGroup, 'findUnique').mockRejectedValueOnce(new Error('db down'));

        await expectRejected(teacher, randomUUID());
    });

    it('ignores a request without a callback', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const fake = createFakeSocket();

        await sendAnything(onJoinRoom(admin, fake.socket), randomUUID());
        expect(fake.join).not.toHaveBeenCalled();
    });
});
