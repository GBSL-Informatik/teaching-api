import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Access } from '../../../prisma/generated/enums.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onJoinRoom from '../../routes/event-handlers/joinRoom.handler.js';
import { streamRoomOf } from '../../routes/event-handlers/streamUpdate.handler.js';
import { IoEvent, RecordType } from '../../routes/socketEventTypes.js';
import { IoRoom } from '../../routes/socketEvents.js';
import { joinRoom, leaveRoom, notify } from '../../socketIoServer.js';
import { API_URL, agentAs, createFakeSocket, createTestStudentGroup, createTestUser } from './helpers.js';

const LIST_ID = randomUUID();
const SHARED_ACCESSES = [Access.None_DocumentRoot, Access.RO_DocumentRoot, Access.RW_DocumentRoot];

type Who =
    'owner' | 'admin' | 'otherTeacher' | 'rwMember' | 'roMember' | 'noneByUser' | 'noneByGroup' | 'stranger';

const MANAGERS: Who[] = ['owner', 'admin'];
const MEMBERS: Who[] = ['rwMember', 'roMember'];
const WITHOUT_ACCESS: Who[] = ['otherTeacher', 'noneByUser', 'noneByGroup', 'stranger'];

/**
 * A room of `owner` with: `rwMember` (user permission RW), `roMember` (group permission RO),
 * `noneByUser` (group permission RO, user permission None), `noneByGroup` (group permission None).
 * `otherTeacher` administrates a group of their own, without a permission.
 */
const createScene = async (sharedAccess: Access = Access.RO_DocumentRoot) => {
    const people: Record<Who, User> = {
        owner: await createTestUser(Role.TEACHER),
        admin: await createTestUser(Role.ADMIN),
        otherTeacher: await createTestUser(Role.TEACHER),
        rwMember: await createTestUser(),
        roMember: await createTestUser(),
        noneByUser: await createTestUser(),
        noneByGroup: await createTestUser(),
        stranger: await createTestUser()
    };
    const res = await agentAs(people.owner.id)
        .post(`${API_URL}/rooms`)
        .send({ listId: LIST_ID, type: 'simple_chat', name: 'Chat', sharedAccess });
    expect(res.status).toBe(201);
    const roomId: string = res.body.room.id;

    const klass = await createTestStudentGroup(
        'class',
        [people.owner.id],
        [people.roMember.id, people.noneByUser.id]
    );
    const noneGroup = await createTestStudentGroup('none', [], [people.noneByGroup.id]);
    const otherClass = await createTestStudentGroup(
        'other class',
        [people.otherTeacher.id],
        [people.stranger.id]
    );
    await prisma.rootGroupPermission.createMany({
        data: [
            { documentRootId: roomId, studentGroupId: klass.id, access: Access.RO_StudentGroup },
            { documentRootId: roomId, studentGroupId: noneGroup.id, access: Access.None_StudentGroup }
        ]
    });
    await prisma.rootUserPermission.createMany({
        data: [
            { documentRootId: roomId, userId: people.rwMember.id, access: Access.RW_User },
            { documentRootId: roomId, userId: people.noneByUser.id, access: Access.None_User }
        ]
    });
    vi.mocked(notify).mockClear();
    return { people, roomId, klass, otherClass };
};

/** The receivers, and for rooms `canManage`, of each notification of this event and record type */
const eventsOf = (event: IoEvent, type: RecordType = RecordType.Room) => {
    return vi
        .mocked(notify)
        .mock.calls.map(([notification]) => notification)
        .filter((n) => n.event === event && 'type' in n.message && n.message.type === type)
        .map((n) => {
            const record = 'record' in n.message ? n.message.record : undefined;
            const canManage = record && 'canManage' in record ? record.canManage : undefined;
            return { to: [n.to].flat().sort(), canManage };
        });
};

const sorted = (...ids: string[]) => [...ids].sort();

type RootPermissions = { userPermissions: { access: Access }[]; groupPermissions: { access: Access }[] };

/** The accesses of the permissions of a root, user permissions first */
const accessesOfRoot = (root: RootPermissions) => ({
    user: root.userPermissions.map((p) => p.access).sort(),
    group: root.groupPermissions.map((p) => p.access).sort()
});

/** The accesses of the permissions of the scene, see `createScene` */
const accessesOf = ({ withNone }: { withNone: boolean }) => ({
    user: withNone ? [Access.None_User, Access.RW_User, Access.RW_User] : [Access.RW_User, Access.RW_User],
    group: withNone ? [Access.None_StudentGroup, Access.RO_StudentGroup] : [Access.RO_StudentGroup]
});

/** The accesses of the permissions in the changed root that reached this user */
const changedRootFor = (userId: string) => {
    const notification = vi
        .mocked(notify)
        .mock.calls.map(([n]) => n)
        .find((n) => n.event === IoEvent.CHANGED_RECORD && [n.to].flat().includes(userId));
    if (!notification || !('record' in notification.message)) {
        return undefined;
    }
    return accessesOfRoot(notification.message.record as RootPermissions);
};

const joinAs = async (user: User, roomId: string) => {
    const fake = createFakeSocket();
    const joined = await new Promise<boolean>((resolve) => onJoinRoom(user, fake.socket)(roomId, resolve));
    fake.streamUpdate(roomId);
    return { joined, streams: fake.emit.mock.calls.length > 0, fake };
};

const createDocument = (authorId: string, documentRootId: string) => {
    return prisma.document.create({
        data: { authorId, documentRootId, type: 'message', data: { text: 'hi' } }
    });
};

beforeEach(() => {
    vi.mocked(notify).mockClear();
});

describe('POST /rooms', () => {
    it('creates the root with access None, the given shared access and write access for the owner only', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const id = randomUUID();

        const res = await agentAs(teacher.id).post(`${API_URL}/rooms`).send({
            id,
            listId: LIST_ID,
            type: 'turtle',
            name: 'Turtle',
            sharedAccess: Access.None_DocumentRoot
        });

        expect(res.status).toBe(201);
        expect(res.body.room).toMatchObject({
            id,
            listId: LIST_ID,
            type: 'turtle',
            name: 'Turtle',
            ownerId: teacher.id,
            canManage: true
        });
        expect(res.body.documentRoot).toMatchObject({
            id,
            access: Access.None_DocumentRoot,
            sharedAccess: Access.None_DocumentRoot,
            groupPermissions: [],
            documents: []
        });
        expect(res.body.documentRoot.userPermissions).toEqual([
            { id: expect.any(String), access: Access.RW_User, userId: teacher.id }
        ]);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            { to: sorted(teacher.id, IoRoom.ADMIN), canManage: true }
        ]);
    });

    it('rejects students', async () => {
        const student = await createTestUser();
        const res = await agentAs(student.id).post(`${API_URL}/rooms`).send({
            listId: LIST_ID,
            type: 'simple_chat',
            name: 'Chat',
            sharedAccess: Access.RO_DocumentRoot
        });
        expect(res.status).toBe(403);
    });

    it.each([
        { name: 'an empty name', body: { name: ' ' } },
        { name: 'an empty type', body: { type: '' } },
        { name: 'no listId', body: { listId: undefined } },
        { name: 'a user access as shared access', body: { sharedAccess: Access.RW_User } }
    ])('rejects $name', async ({ body }) => {
        const teacher = await createTestUser(Role.TEACHER);
        const res = await agentAs(teacher.id)
            .post(`${API_URL}/rooms`)
            .send({
                listId: LIST_ID,
                type: 'simple_chat',
                name: 'Chat',
                sharedAccess: Access.RO_DocumentRoot,
                ...body
            });
        expect(res.status).toBe(400);
        expect(await prisma.room.count()).toBe(0);
    });

    // the root exists, so its creation fails: neither a room nor a permission of the teacher may remain (R1)
    it('fails completely for the id of an existing document root', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const existing = await prisma.documentRoot.create({
            data: { id: randomUUID(), access: Access.None_DocumentRoot }
        });

        const res = await agentAs(teacher.id).post(`${API_URL}/rooms`).send({
            id: existing.id,
            listId: LIST_ID,
            type: 'simple_chat',
            name: 'Chat',
            sharedAccess: Access.RO_DocumentRoot
        });

        expect(res.status).toBe(400);
        expect(await prisma.room.count()).toBe(0);
        expect(await prisma.rootUserPermission.count({ where: { documentRootId: existing.id } })).toBe(0);
    });
});

describe('Finding rooms', () => {
    const CASES = SHARED_ACCESSES.flatMap((sharedAccess) =>
        [...MANAGERS, ...MEMBERS, ...WITHOUT_ACCESS].map((who) => ({ sharedAccess, who }))
    );

    it.each(CASES)(
        '$who finds the room with shared $sharedAccess as allowed',
        async ({ sharedAccess, who }) => {
            const { people, roomId } = await createScene(sharedAccess);
            const agent = agentAs(people[who].id);

            const one = await agent.get(`${API_URL}/rooms/${roomId}`);
            const list = await agent.get(`${API_URL}/rooms?listId=${LIST_ID}`);

            if (WITHOUT_ACCESS.includes(who)) {
                expect(one.status).toBe(404);
                expect(list.body).toEqual([]);
                return;
            }
            const canManage = MANAGERS.includes(who);
            expect(one.status).toBe(200);
            expect(one.body).toMatchObject({ id: roomId, name: 'Chat', canManage });
            expect(list.body).toEqual([one.body]);
        }
    );

    it('answers 404 for a room that does not exist', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const res = await agentAs(admin.id).get(`${API_URL}/rooms/${randomUUID()}`);
        expect(res.status).toBe(404);
    });

    it('requires a listId', async () => {
        const student = await createTestUser();
        const res = await agentAs(student.id).get(`${API_URL}/rooms`);
        expect(res.status).toBe(400);
    });
});

describe('PUT /rooms/:id', () => {
    const CASES = [
        ...MANAGERS.map((who) => ({ who, status: 200 })),
        ...MEMBERS.map((who) => ({ who, status: 403 })),
        ...WITHOUT_ACCESS.map((who) => ({ who, status: 404 }))
    ];

    it.each(CASES)('answers $status to $who renaming the room', async ({ who, status }) => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people[who].id).put(`${API_URL}/rooms/${roomId}`).send({ name: 'Renamed' });

        expect(res.status).toBe(status);
        const room = await prisma.room.findUniqueOrThrow({ where: { id: roomId } });
        expect(room.name).toBe(status === 200 ? 'Renamed' : 'Chat');
    });

    it('sends the change to the managers and to the members, but not to group rooms', async () => {
        const { people, roomId } = await createScene();

        await agentAs(people.owner.id).put(`${API_URL}/rooms/${roomId}`).send({ name: 'Renamed' });

        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: sorted(people.owner.id, IoRoom.ADMIN), canManage: true },
            { to: sorted(people.rwMember.id, people.roMember.id), canManage: false }
        ]);
    });

    it('lets admins change the owner, who gets write access', async () => {
        const { people, roomId } = await createScene();
        const newOwner = await createTestUser(Role.TEACHER);

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/rooms/${roomId}`)
            .send({ ownerId: newOwner.id });

        expect(res.status).toBe(200);
        expect(res.body.ownerId).toBe(newOwner.id);
        const permissions = await prisma.rootUserPermission.findMany({
            where: { documentRootId: roomId, userId: newOwner.id }
        });
        expect(permissions.map((p) => p.access)).toEqual([Access.RW_User]);
    });

    it('ignores a new owner sent by the owner', async () => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/rooms/${roomId}`)
            .send({ ownerId: people.otherTeacher.id });

        expect(res.status).toBe(200);
        expect(res.body.ownerId).toBe(people.owner.id);
    });

    it('rejects a student as owner', async () => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/rooms/${roomId}`)
            .send({ ownerId: people.rwMember.id });

        expect(res.status).toBe(400);
    });
});

describe('DELETE /rooms/:id', () => {
    const CASES = [
        ...MANAGERS.map((who) => ({ who, status: 200 })),
        ...MEMBERS.map((who) => ({ who, status: 403 })),
        ...WITHOUT_ACCESS.map((who) => ({ who, status: 404 }))
    ];

    it.each(CASES)('answers $status to $who', async ({ who, status }) => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people[who].id).delete(`${API_URL}/rooms/${roomId}`);

        expect(res.status).toBe(status);
        expect(await prisma.room.count()).toBe(status === 200 ? 0 : 1);
    });

    it('deletes the root, its permissions and the documents of all people, and tells everyone in the room', async () => {
        const { people, roomId } = await createScene();
        await createDocument(people.owner.id, roomId);
        await createDocument(people.rwMember.id, roomId);

        const res = await agentAs(people.owner.id).delete(`${API_URL}/rooms/${roomId}`);

        expect(res.status).toBe(200);
        expect(await prisma.documentRoot.count({ where: { id: roomId } })).toBe(0);
        expect(await prisma.document.count()).toBe(0);
        expect(await prisma.rootUserPermission.count()).toBe(0);
        expect(await prisma.rootGroupPermission.count()).toBe(0);

        const everyone = sorted(people.owner.id, IoRoom.ADMIN, people.rwMember.id, people.roMember.id);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([{ to: everyone, canManage: undefined }]);
        expect(eventsOf(IoEvent.DELETED_RECORD, RecordType.DocumentRoot)).toEqual([
            { to: everyone, canManage: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith(roomId, streamRoomOf(roomId));
        expect(leaveRoom).toHaveBeenCalledWith(roomId, roomId);
    });
});

describe('Deleting the owner', () => {
    it('keeps the room without owner, managed by admins', async () => {
        const { people, roomId } = await createScene();

        await prisma.user.delete({ where: { id: people.owner.id } });

        const res = await agentAs(people.admin.id).get(`${API_URL}/rooms/${roomId}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ownerId: null, canManage: true });
    });
});

describe('Access to the root of a room', () => {
    it('lets only managers add permissions, also for groups a teacher administrates', async () => {
        const { people, roomId, otherClass } = await createScene();
        const body = { documentRootId: roomId, groupId: otherClass.id, access: Access.RW_StudentGroup };

        const res = await agentAs(people.otherTeacher.id).post(`${API_URL}/permissions/group`).send(body);

        expect(res.status).toBe(403);
        expect(await prisma.rootGroupPermission.count({ where: { studentGroupId: otherClass.id } })).toBe(0);
    });

    it('lets only managers change the access of the root', async () => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people.otherTeacher.id)
            .put(`${API_URL}/documentRoots/${roomId}`)
            .send({ access: Access.RW_DocumentRoot });

        expect(res.status).toBe(403);
        const root = await prisma.documentRoot.findUniqueOrThrow({ where: { id: roomId } });
        expect(root.access).toBe(Access.None_DocumentRoot);
    });

    it.each([
        { who: 'owner' as Who, found: true },
        { who: 'otherTeacher' as Who, found: false }
    ])('gives the permissions of the root to managers only: $who', async ({ who, found }) => {
        const { people, roomId } = await createScene();
        // otherTeacher's student, so that a teacher without the room check would see this permission
        await prisma.rootUserPermission.create({
            data: { documentRootId: roomId, userId: people.stranger.id, access: Access.RO_User }
        });

        const res = await agentAs(people[who].id)
            .post(`${API_URL}/documentRoots/permissions`)
            .send({ documentRootIds: [roomId] });

        expect(res.status).toBe(200);
        expect(res.body.map((p: { id: string }) => p.id)).toEqual(found ? [roomId] : []);
    });
});

describe('Gaining and losing access', () => {
    it('sends the room to a person who gains access by a user permission', async () => {
        const { people, roomId } = await createScene();
        const student = await createTestUser();
        // teachers only give permissions to students of groups they administrate
        await createTestStudentGroup('group', [people.owner.id], [student.id]);

        const res = await agentAs(people.owner.id)
            .post(`${API_URL}/permissions/user`)
            .send({ documentRootId: roomId, userId: student.id, access: Access.RO_User });

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([{ to: [student.id], canManage: false }]);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([]);
    });

    it('deletes the room for a person who loses access by a user permission, and removes them from the room', async () => {
        const { people, roomId } = await createScene();
        const permission = await prisma.rootUserPermission.findFirstOrThrow({
            where: { documentRootId: roomId, userId: people.rwMember.id }
        });

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/permissions/user/${permission.id}`)
            .send({ access: Access.None_User });

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.rwMember.id], canManage: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.rwMember.id], roomId);
    });

    it('deletes the room for the members of a group whose permission is deleted', async () => {
        const { people, roomId, klass } = await createScene();
        const permission = await prisma.rootGroupPermission.findFirstOrThrow({
            where: { documentRootId: roomId, studentGroupId: klass.id }
        });

        const res = await agentAs(people.owner.id).delete(`${API_URL}/permissions/group/${permission.id}`);

        expect(res.status).toBe(200);
        // noneByUser had no access before, the owner manages the room anyway
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.roMember.id], roomId);
    });

    it('sends the room to everyone who gains access by the access of the root, and the root to all who have access', async () => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/documentRoots/${roomId}`)
            .send({ access: Access.RO_DocumentRoot });

        expect(res.status).toBe(204);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            { to: sorted(people.otherTeacher.id, people.stranger.id), canManage: false }
        ]);
        const members = sorted(
            people.rwMember.id,
            people.roMember.id,
            people.otherTeacher.id,
            people.stranger.id
        );
        expect(eventsOf(IoEvent.CHANGED_RECORD, RecordType.DocumentRoot)).toEqual([
            { to: sorted(IoRoom.ADMIN, people.owner.id), canManage: undefined },
            { to: members, canManage: undefined }
        ]);
        expect(changedRootFor(people.rwMember.id)).toEqual(accessesOf({ withNone: false }));
        expect(changedRootFor(people.owner.id)).toEqual(accessesOf({ withNone: true }));
    });

    // the stream of a member is stopped, but they keep receiving
    it('starts the stream of a member who gains write access, without a new room record', async () => {
        const { people, roomId } = await createScene(Access.RW_DocumentRoot);

        const res = await agentAs(people.admin.id)
            .post(`${API_URL}/permissions/user`)
            .send({ documentRootId: roomId, userId: people.roMember.id, access: Access.RW_User });

        expect(res.status).toBe(200);
        expect(vi.mocked(joinRoom).mock.calls).toEqual([[[people.roMember.id], streamRoomOf(roomId)]]);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([]);
    });

    it('stops the stream of a member whose write access is withdrawn', async () => {
        const { people, roomId } = await createScene(Access.RW_DocumentRoot);
        const permission = await prisma.rootUserPermission.findFirstOrThrow({
            where: { documentRootId: roomId, userId: people.rwMember.id }
        });

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/permissions/user/${permission.id}`)
            .send({ access: Access.RO_User });

        expect(res.status).toBe(200);
        expect(vi.mocked(leaveRoom).mock.calls).toEqual([
            [[people.rwMember.id], streamRoomOf(roomId)],
            [[], roomId]
        ]);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([]);
    });
});

describe('GET /rooms/:id/permissions', () => {
    it.each([
        ...MANAGERS.map((who) => ({ who, status: 200, withNone: true })),
        ...MEMBERS.map((who) => ({ who, status: 200, withNone: false })),
        ...WITHOUT_ACCESS.map((who) => ({ who, status: 404, withNone: false }))
    ])('answers $status to $who, with access None: $withNone', async ({ who, status, withNone }) => {
        const { people, roomId } = await createScene();

        const res = await agentAs(people[who].id).get(`${API_URL}/rooms/${roomId}/permissions`);

        expect(res.status).toBe(status);
        if (status === 200) {
            expect(accessesOfRoot(res.body)).toEqual(accessesOf({ withNone }));
        }
    });
});

describe('JOIN_ROOM for rooms', () => {
    const expected = (who: Who, sharedAccess: Access) => {
        if (MANAGERS.includes(who)) {
            return { joined: true, streams: true };
        }
        if (WITHOUT_ACCESS.includes(who) || sharedAccess === Access.None_DocumentRoot) {
            return { joined: false, streams: false };
        }
        const writes = who === 'rwMember' && sharedAccess === Access.RW_DocumentRoot;
        return { joined: true, streams: writes };
    };
    const CASES = SHARED_ACCESSES.flatMap((sharedAccess) =>
        [...MANAGERS, ...MEMBERS, ...WITHOUT_ACCESS].map((who) => ({
            sharedAccess,
            who,
            ...expected(who, sharedAccess)
        }))
    );

    it.each(CASES)(
        '$who with shared $sharedAccess: joins $joined, streams $streams',
        async ({ sharedAccess, who, joined, streams }) => {
            const { people, roomId } = await createScene(sharedAccess);

            const result = await joinAs(people[who], roomId);

            expect(result.joined).toBe(joined);
            expect(result.streams).toBe(streams);
        }
    );

    // the server adds the sockets of a member who gains write access to the stream room
    it('starts streaming without a new JOIN_ROOM once the socket is in the stream room', async () => {
        const { people, roomId } = await createScene(Access.RW_DocumentRoot);
        const { fake, streams } = await joinAs(people.roMember, roomId);
        expect(streams).toBe(false);

        fake.socket.join(streamRoomOf(roomId));
        fake.streamUpdate(roomId);

        expect(fake.emit).toHaveBeenCalledOnce();
    });

    // after an upgrade, also the sockets of the member that were not in the room are in the stream room
    it('does not let a socket without write access stream after joining with a leftover stream room', async () => {
        const { people, roomId } = await createScene(Access.RW_DocumentRoot);
        const fake = createFakeSocket();
        fake.socket.join(streamRoomOf(roomId));

        await new Promise<boolean>((resolve) => onJoinRoom(people.roMember, fake.socket)(roomId, resolve));
        fake.streamUpdate(roomId);

        expect(fake.emit).not.toHaveBeenCalled();
    });

    it('stops streaming once the socket was removed from the stream room', async () => {
        const { people, roomId } = await createScene(Access.RW_DocumentRoot);
        const { fake } = await joinAs(people.rwMember, roomId);
        fake.emit.mockClear();

        fake.socket.leave(streamRoomOf(roomId));
        fake.streamUpdate(roomId);

        expect(fake.emit).not.toHaveBeenCalled();
    });
});

describe('Deleting documents of others (D6)', () => {
    it.each([
        { who: 'owner' as Who, sharedAccess: Access.None_DocumentRoot, status: 204 },
        { who: 'admin' as Who, sharedAccess: Access.None_DocumentRoot, status: 204 },
        { who: 'rwMember' as Who, sharedAccess: Access.RW_DocumentRoot, status: 204 },
        { who: 'rwMember' as Who, sharedAccess: Access.RO_DocumentRoot, status: 403 },
        { who: 'roMember' as Who, sharedAccess: Access.RW_DocumentRoot, status: 403 },
        { who: 'noneByUser' as Who, sharedAccess: Access.RW_DocumentRoot, status: 404 }
    ])(
        'answers $status to $who in a room with shared $sharedAccess',
        async ({ who, sharedAccess, status }) => {
            const { people, roomId } = await createScene(sharedAccess);
            const author = await createTestUser();
            await prisma.rootUserPermission.create({
                data: { documentRootId: roomId, userId: author.id, access: Access.RW_User }
            });
            const document = await createDocument(author.id, roomId);

            const res = await agentAs(people[who].id).delete(`${API_URL}/documents/${document.id}`);

            expect(res.status).toBe(status);
            expect(await prisma.document.count({ where: { id: document.id } })).toBe(status === 204 ? 0 : 1);
        }
    );

    it('keeps the rule for document roots without a room: only the author deletes', async () => {
        const reader = await createTestUser();
        const author = await createTestUser();
        const root = await prisma.documentRoot.create({
            data: { id: randomUUID(), access: Access.RW_DocumentRoot, sharedAccess: Access.RW_DocumentRoot }
        });
        const document = await createDocument(author.id, root.id);

        const res = await agentAs(reader.id).delete(`${API_URL}/documents/${document.id}`);

        expect(res.status).toBe(403);
    });
});
