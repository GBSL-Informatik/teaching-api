import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Access } from '../../../prisma/generated/enums.js';
import DocumentRoot, { type ApiDocumentRootWithoutDocuments } from '../../models/DocumentRoot.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onJoinRoom from '../../routes/event-handlers/joinRoom.handler.js';
import onLeaveRoom from '../../routes/event-handlers/leaveRoom.handler.js';
import { streamRoomOf } from '../../routes/event-handlers/streamUpdate.handler.js';
import { IoEvent, RecordType } from '../../routes/socketEventTypes.js';
import { joinRoom, leaveRoom, notify } from '../../socketIoServer.js';
import { HTTP404Error } from '../../utils/errors/Errors.js';
import { API_URL, agentAs, createFakeSocket, createTestStudentGroup, createTestUser } from './helpers.js';

const LIST_ID = randomUUID();
const SHARED_ACCESSES = [Access.None_DocumentRoot, Access.RO_DocumentRoot, Access.RW_DocumentRoot];

type Who =
    'owner' | 'admin' | 'otherTeacher' | 'rwMember' | 'roMember' | 'noneByUser' | 'noneByGroup' | 'stranger';

const MANAGERS: Who[] = ['owner', 'admin'];
/** The own access of the people who find the activity of `createScene` */
const OWN_ACCESS: Partial<Record<Who, Access>> = {
    // the user permission RW over the group permission RO of the group the owner administrates
    owner: Access.RW_DocumentRoot,
    // the access of the root, without a permission
    admin: Access.None_DocumentRoot,
    rwMember: Access.RW_DocumentRoot,
    roMember: Access.RO_DocumentRoot
};
const MEMBERS: Who[] = ['rwMember', 'roMember'];
const WITHOUT_ACCESS: Who[] = ['otherTeacher', 'noneByUser', 'noneByGroup', 'stranger'];

/**
 * An activity of `owner` with: `rwMember` (user permission RW), `roMember` (group permission RO),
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
        .post(`${API_URL}/activities`)
        .send({ listId: LIST_ID, type: 'simple_chat', name: 'Chat', sharedAccess });
    expect(res.status).toBe(201);
    const activityId: string = res.body.activity.id;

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
            { documentRootId: activityId, studentGroupId: klass.id, access: Access.RO_StudentGroup },
            { documentRootId: activityId, studentGroupId: noneGroup.id, access: Access.None_StudentGroup }
        ]
    });
    await prisma.rootUserPermission.createMany({
        data: [
            { documentRootId: activityId, userId: people.rwMember.id, access: Access.RW_User },
            { documentRootId: activityId, userId: people.noneByUser.id, access: Access.None_User }
        ]
    });
    vi.mocked(notify).mockClear();
    return { people, activityId, klass, otherClass };
};

/**
 * The receivers, and for activities `canManage` and `access`, of each notification of this event and record type.
 * Without the notifications for nobody, which `notify` skips.
 */
const eventsOf = (event: IoEvent, type: RecordType = RecordType.Activity) => {
    return vi
        .mocked(notify)
        .mock.calls.map(([notification]) => notification)
        .filter((n) => n.to.length > 0)
        .filter((n) => n.event === event && 'type' in n.message && n.message.type === type)
        .map((n) => {
            const record = 'record' in n.message ? n.message.record : undefined;
            const canManage = record && 'canManage' in record ? record.canManage : undefined;
            const access = record && 'canManage' in record ? record.access : undefined;
            return { to: [n.to].flat().sort(), canManage, access };
        });
};

const sorted = (...ids: string[]) => [...ids].sort();

/** The calls of `joinRoom` or `leaveRoom` that move someone, without those for nobody */
const roomChanges = (calls: [string | string[], string][]) => {
    return calls.filter(([from]) => from.length > 0);
};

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
    const root = rootSentTo(userId);
    return root && accessesOfRoot(root);
};

/** The changed root that reached this user */
const rootSentTo = (userId: string) => {
    const notification = vi
        .mocked(notify)
        .mock.calls.map(([n]) => n)
        .find(
            (n) =>
                n.event === IoEvent.CHANGED_RECORD &&
                'type' in n.message &&
                n.message.type === RecordType.DocumentRoot &&
                [n.to].flat().includes(userId)
        );
    if (!notification || !('record' in notification.message)) {
        return undefined;
    }
    return notification.message.record as ApiDocumentRootWithoutDocuments;
};

const joinAs = async (user: User, activityId: string) => {
    const fake = createFakeSocket();
    const joined = await new Promise<boolean>((resolve) =>
        onJoinRoom(user, fake.socket)(activityId, resolve)
    );
    fake.streamUpdate(activityId);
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

describe('POST /activities', () => {
    it('creates the root with access None, the given shared access and write access for the owner only', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const id = randomUUID();

        const res = await agentAs(teacher.id).post(`${API_URL}/activities`).send({
            id,
            listId: LIST_ID,
            type: 'turtle',
            name: 'Turtle',
            sharedAccess: Access.None_DocumentRoot
        });

        expect(res.status).toBe(201);
        expect(res.body.activity).toMatchObject({
            id,
            listId: LIST_ID,
            type: 'turtle',
            name: 'Turtle',
            ownerId: teacher.id,
            canManage: true,
            access: Access.RW_DocumentRoot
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
            { to: [teacher.id], canManage: true, access: Access.RW_DocumentRoot }
        ]);
    });

    it('rejects students', async () => {
        const student = await createTestUser();
        const res = await agentAs(student.id).post(`${API_URL}/activities`).send({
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
        { name: 'a name that is not a string', body: { name: 0 } },
        { name: 'no listId', body: { listId: undefined } },
        { name: 'a listId that is not a UUID', body: { listId: 'chats' } },
        { name: 'an id that is not a UUID', body: { id: 'chat' } },
        { name: 'a user access as shared access', body: { sharedAccess: Access.RW_User } }
    ])('rejects $name', async ({ body }) => {
        const teacher = await createTestUser(Role.TEACHER);
        const res = await agentAs(teacher.id)
            .post(`${API_URL}/activities`)
            .send({
                listId: LIST_ID,
                type: 'simple_chat',
                name: 'Chat',
                sharedAccess: Access.RO_DocumentRoot,
                ...body
            });
        expect(res.status).toBe(400);
        expect(await prisma.activity.count()).toBe(0);
    });

    // the root exists, so its creation fails: neither an activity nor a permission of the teacher may remain
    it('fails completely for the id of an existing document root', async () => {
        const teacher = await createTestUser(Role.TEACHER);
        const existing = await prisma.documentRoot.create({
            data: { id: randomUUID(), access: Access.None_DocumentRoot }
        });

        const res = await agentAs(teacher.id).post(`${API_URL}/activities`).send({
            id: existing.id,
            listId: LIST_ID,
            type: 'simple_chat',
            name: 'Chat',
            sharedAccess: Access.RO_DocumentRoot
        });

        expect(res.status).toBe(400);
        expect(await prisma.activity.count()).toBe(0);
        expect(await prisma.rootUserPermission.count({ where: { documentRootId: existing.id } })).toBe(0);
    });
});

describe('Finding activities', () => {
    const CASES = SHARED_ACCESSES.flatMap((sharedAccess) =>
        [...MANAGERS, ...MEMBERS, ...WITHOUT_ACCESS].map((who) => ({ sharedAccess, who }))
    );

    it.each(CASES.filter(({ who }) => !WITHOUT_ACCESS.includes(who)))(
        '$who finds the activity with shared $sharedAccess',
        async ({ sharedAccess, who }) => {
            const { people, activityId } = await createScene(sharedAccess);
            const agent = agentAs(people[who].id);

            const one = await agent.get(`${API_URL}/activities/${activityId}`);
            const list = await agent.get(`${API_URL}/activities?listId=${LIST_ID}`);

            expect(one.status).toBe(200);
            expect(one.body).toMatchObject({
                id: activityId,
                name: 'Chat',
                canManage: MANAGERS.includes(who),
                access: OWN_ACCESS[who]
            });
            expect(list.body).toEqual([one.body]);
        }
    );

    it.each(CASES.filter(({ who }) => WITHOUT_ACCESS.includes(who)))(
        '$who does not find the activity with shared $sharedAccess',
        async ({ sharedAccess, who }) => {
            const { people, activityId } = await createScene(sharedAccess);
            const agent = agentAs(people[who].id);

            const one = await agent.get(`${API_URL}/activities/${activityId}`);
            const list = await agent.get(`${API_URL}/activities?listId=${LIST_ID}`);

            expect(one.status).toBe(404);
            expect(list.body).toEqual([]);
        }
    );

    it('answers 404 for an activity that does not exist', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const res = await agentAs(admin.id).get(`${API_URL}/activities/${randomUUID()}`);
        expect(res.status).toBe(404);
    });

    // Prisma rejects an id that is not a UUID for a UUID column; DELETE also looks up the audience first
    it.each(['get', 'delete'] as const)('answers 404 to %s with an id that is not a UUID', async (method) => {
        const admin = await createTestUser(Role.ADMIN);
        const res = await agentAs(admin.id)[method](`${API_URL}/activities/not-a-uuid`);
        expect(res.status).toBe(404);
    });

    it.each([{ query: '' }, { query: '?listId=chats' }])(
        'requires a UUID as listId: "$query"',
        async ({ query }) => {
            const student = await createTestUser();
            const res = await agentAs(student.id).get(`${API_URL}/activities${query}`);
            expect(res.status).toBe(400);
        }
    );
});

describe('PUT /activities/:id', () => {
    const CASES = [
        ...MANAGERS.map((who) => ({ who, status: 200 })),
        ...MEMBERS.map((who) => ({ who, status: 403 })),
        ...WITHOUT_ACCESS.map((who) => ({ who, status: 404 }))
    ];

    it.each(CASES)('answers $status to $who renaming the activity', async ({ who, status }) => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people[who].id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ name: 'Renamed' });

        expect(res.status).toBe(status);
        const activity = await prisma.activity.findUniqueOrThrow({ where: { id: activityId } });
        expect(activity.name).toBe(status === 200 ? 'Renamed' : 'Chat');
    });

    it.each([{ name: ' ' }, { name: 0 }])('rejects the name $name', async ({ name }) => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.owner.id).put(`${API_URL}/activities/${activityId}`).send({ name });

        expect(res.status).toBe(400);
        const activity = await prisma.activity.findUniqueOrThrow({ where: { id: activityId } });
        expect(activity.name).toBe('Chat');
    });

    it('sends the change to the managers and to the members, but not to group rooms', async () => {
        const { people, activityId } = await createScene();

        await agentAs(people.owner.id).put(`${API_URL}/activities/${activityId}`).send({ name: 'Renamed' });

        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.owner.id], canManage: true, access: Access.RW_DocumentRoot },
            { to: [people.admin.id], canManage: true, access: Access.None_DocumentRoot },
            { to: [people.rwMember.id], canManage: false, access: Access.RW_DocumentRoot },
            { to: [people.roMember.id], canManage: false, access: Access.RO_DocumentRoot }
        ]);
    });

    // the write access of a new owner is granted in the update: the answer must be read after it
    it('answers the own access of an admin who takes over the activity', async () => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: people.admin.id });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ownerId: people.admin.id, access: Access.RW_DocumentRoot });
    });

    it('hands the activity over: the new owner manages and streams, the previous owner stays a member', async () => {
        const { people, activityId } = await createScene();
        const newOwner = await createTestUser(Role.TEACHER);

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: newOwner.id });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            ownerId: newOwner.id,
            canManage: false,
            access: Access.RW_DocumentRoot
        });
        const permissions = await prisma.rootUserPermission.findMany({
            where: { documentRootId: activityId, userId: { in: [newOwner.id, people.owner.id] } }
        });
        expect(permissions.map((p) => p.access)).toEqual([Access.RW_User, Access.RW_User]);
        // managers get the permission the transfer creates for the new owner
        const newOwnerPermission = permissions.find((p) => p.userId === newOwner.id);
        expect(rootSentTo(people.admin.id)?.userPermissions).toContainEqual({
            id: newOwnerPermission?.id,
            userId: newOwner.id,
            access: Access.RW_User
        });

        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            { to: [newOwner.id], canManage: true, access: Access.RW_DocumentRoot }
        ]);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.admin.id], canManage: true, access: Access.None_DocumentRoot },
            {
                to: sorted(people.owner.id, people.rwMember.id),
                canManage: false,
                access: Access.RW_DocumentRoot
            },
            { to: [people.roMember.id], canManage: false, access: Access.RO_DocumentRoot }
        ]);
        // with shared access RO, the previous owner no longer writes documents of others
        expect(roomChanges(vi.mocked(joinRoom).mock.calls)).toEqual([
            [[newOwner.id], streamRoomOf(activityId)]
        ]);
        expect(roomChanges(vi.mocked(leaveRoom).mock.calls)).toEqual([
            [[people.owner.id], streamRoomOf(activityId)]
        ]);
    });

    it('keeps the permission a new owner already has, with write access', async () => {
        const { people, activityId } = await createScene();
        const newOwner = await createTestUser(Role.TEACHER);
        const existing = await prisma.rootUserPermission.create({
            data: { documentRootId: activityId, userId: newOwner.id, access: Access.RO_User }
        });

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: newOwner.id });

        expect(res.status).toBe(200);
        const permissions = await prisma.rootUserPermission.findMany({
            where: { documentRootId: activityId, userId: newOwner.id }
        });
        expect(permissions.map((p) => ({ id: p.id, access: p.access }))).toEqual([
            { id: existing.id, access: Access.RW_User }
        ]);
    });

    // only a manager without access of their own loses the activity with the transfer
    it('deletes the activity for a previous owner whose own access is None', async () => {
        const { people, activityId } = await createScene();
        await prisma.rootUserPermission.updateMany({
            where: { documentRootId: activityId, userId: people.owner.id },
            data: { access: Access.None_User }
        });
        const newOwner = await createTestUser(Role.TEACHER);

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: newOwner.id });

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.owner.id], canManage: undefined, access: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.owner.id], activityId);
    });

    it('rejects a student as owner', async () => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: people.rwMember.id });

        expect(res.status).toBe(400);
        const activity = await prisma.activity.findUniqueOrThrow({ where: { id: activityId } });
        expect(activity.ownerId).toBe(people.owner.id);
    });
});

describe('DELETE /activities/:id', () => {
    const CASES = [
        ...MANAGERS.map((who) => ({ who, status: 200 })),
        ...MEMBERS.map((who) => ({ who, status: 403 })),
        ...WITHOUT_ACCESS.map((who) => ({ who, status: 404 }))
    ];

    it.each(CASES)('answers $status to $who', async ({ who, status }) => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people[who].id).delete(`${API_URL}/activities/${activityId}`);

        expect(res.status).toBe(status);
        expect(await prisma.activity.count()).toBe(status === 200 ? 0 : 1);
    });

    it('deletes the root, its permissions and the documents of all people, and tells everyone in the activity', async () => {
        const { people, activityId } = await createScene();
        await createDocument(people.owner.id, activityId);
        await createDocument(people.rwMember.id, activityId);

        const res = await agentAs(people.owner.id).delete(`${API_URL}/activities/${activityId}`);

        expect(res.status).toBe(200);
        expect(await prisma.documentRoot.count({ where: { id: activityId } })).toBe(0);
        expect(await prisma.document.count()).toBe(0);
        expect(await prisma.rootUserPermission.count()).toBe(0);
        expect(await prisma.rootGroupPermission.count()).toBe(0);

        const everyone = sorted(people.owner.id, people.admin.id, people.rwMember.id, people.roMember.id);
        const deleted = { to: everyone, canManage: undefined, access: undefined };
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([deleted]);
        expect(eventsOf(IoEvent.DELETED_RECORD, RecordType.DocumentRoot)).toEqual([deleted]);
        expect(leaveRoom).toHaveBeenCalledWith(activityId, streamRoomOf(activityId));
        expect(leaveRoom).toHaveBeenCalledWith(activityId, activityId);
    });
});

describe('DELETE /documentRoots/:id', () => {
    it('keeps the root of an activity, which is deleted with the activity', async () => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.admin.id).delete(`${API_URL}/documentRoots/${activityId}`);

        expect(res.status).toBe(400);
        expect(await prisma.activity.count({ where: { id: activityId } })).toBe(1);
    });
});

describe('Deleting the owner', () => {
    it('keeps the activity without owner, managed by admins', async () => {
        const { people, activityId } = await createScene();

        await prisma.user.delete({ where: { id: people.owner.id } });

        const res = await agentAs(people.admin.id).get(`${API_URL}/activities/${activityId}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ownerId: null, canManage: true });
    });
});

describe('Access to the root of an activity', () => {
    it('rejects another teacher adding a permission for a group they administrate', async () => {
        const { people, activityId, otherClass } = await createScene();
        const body = { documentRootId: activityId, groupId: otherClass.id, access: Access.RW_StudentGroup };

        const res = await agentAs(people.otherTeacher.id).post(`${API_URL}/permissions/group`).send(body);

        expect(res.status).toBe(403);
        expect(await prisma.rootGroupPermission.count({ where: { studentGroupId: otherClass.id } })).toBe(0);
    });

    it('lets only managers change the access of the root', async () => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.otherTeacher.id)
            .put(`${API_URL}/documentRoots/${activityId}`)
            .send({ access: Access.RW_DocumentRoot });

        expect(res.status).toBe(403);
        const root = await prisma.documentRoot.findUniqueOrThrow({ where: { id: activityId } });
        expect(root.access).toBe(Access.None_DocumentRoot);
    });

    it.each([
        { who: 'owner' as Who, found: true },
        { who: 'otherTeacher' as Who, found: false }
    ])('gives the permissions of the root to managers only: $who', async ({ who, found }) => {
        const { people, activityId } = await createScene();
        // otherTeacher's student, so that a teacher without the activity check would see this permission
        await prisma.rootUserPermission.create({
            data: { documentRootId: activityId, userId: people.stranger.id, access: Access.RO_User }
        });

        const res = await agentAs(people[who].id)
            .post(`${API_URL}/documentRoots/permissions`)
            .send({ documentRootIds: [activityId] });

        expect(res.status).toBe(200);
        expect(res.body.map((p: { id: string }) => p.id)).toEqual(found ? [activityId] : []);
    });
});

describe('Gaining and losing access', () => {
    it('sends the activity to a person who gains access by a user permission', async () => {
        const { people, activityId } = await createScene();
        const student = await createTestUser();
        // teachers only give permissions to students of groups they administrate
        await createTestStudentGroup('group', [people.owner.id], [student.id]);

        const res = await agentAs(people.owner.id)
            .post(`${API_URL}/permissions/user`)
            .send({ documentRootId: activityId, userId: student.id, access: Access.RO_User });

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            { to: [student.id], canManage: false, access: Access.RO_DocumentRoot }
        ]);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([]);
        // members see who else has access without reloading
        expect(changedRootFor(people.rwMember.id)).toEqual({
            user: [Access.RO_User, Access.RW_User, Access.RW_User],
            group: [Access.RO_StudentGroup]
        });
    });

    it('deletes the activity for a person who loses access by a user permission, and removes them from its socket room', async () => {
        const { people, activityId } = await createScene();
        const permission = await prisma.rootUserPermission.findFirstOrThrow({
            where: { documentRootId: activityId, userId: people.rwMember.id }
        });

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/permissions/user/${permission.id}`)
            .send({ access: Access.None_User });

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.rwMember.id], canManage: undefined, access: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.rwMember.id], activityId);
    });

    it('deletes the activity for the members of a group whose permission is deleted', async () => {
        const { people, activityId, klass } = await createScene();
        const permission = await prisma.rootGroupPermission.findFirstOrThrow({
            where: { documentRootId: activityId, studentGroupId: klass.id }
        });

        const res = await agentAs(people.owner.id).delete(`${API_URL}/permissions/group/${permission.id}`);

        expect(res.status).toBe(200);
        // noneByUser had no access before, the owner manages the activity anyway
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: undefined, access: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.roMember.id], activityId);
    });

    it('sends the activity to everyone who gains access by the access of the root, and the root to all who have access', async () => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/documentRoots/${activityId}`)
            .send({ access: Access.RO_DocumentRoot });

        expect(res.status).toBe(204);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            {
                to: sorted(people.otherTeacher.id, people.stranger.id),
                canManage: false,
                access: Access.RO_DocumentRoot
            }
        ]);
        // the access of the root is the own access of the admin, who has no permission
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.admin.id], canManage: true, access: Access.RO_DocumentRoot }
        ]);
        const members = sorted(
            people.rwMember.id,
            people.roMember.id,
            people.otherTeacher.id,
            people.stranger.id
        );
        expect(eventsOf(IoEvent.CHANGED_RECORD, RecordType.DocumentRoot)).toEqual([
            { to: sorted(people.admin.id, people.owner.id), canManage: undefined, access: undefined },
            { to: members, canManage: undefined, access: undefined }
        ]);
        expect(changedRootFor(people.rwMember.id)).toEqual(accessesOf({ withNone: false }));
        expect(changedRootFor(people.owner.id)).toEqual(accessesOf({ withNone: true }));
    });

    it('starts the stream of a member who gains write access, without a new activity record', async () => {
        const { people, activityId } = await createScene(Access.RW_DocumentRoot);

        const res = await agentAs(people.admin.id)
            .post(`${API_URL}/permissions/user`)
            .send({ documentRootId: activityId, userId: people.roMember.id, access: Access.RW_User });

        expect(res.status).toBe(200);
        expect(roomChanges(vi.mocked(joinRoom).mock.calls)).toEqual([
            [[people.roMember.id], streamRoomOf(activityId)]
        ]);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([]);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: false, access: Access.RW_DocumentRoot }
        ]);
    });

    // with shared access RO, the member gains no write access to documents of others: only their own access changes
    it('sends the activity with the new own access to a member, also without a new stream', async () => {
        const { people, activityId } = await createScene(Access.RO_DocumentRoot);

        const res = await agentAs(people.owner.id)
            .post(`${API_URL}/permissions/user`)
            .send({ documentRootId: activityId, userId: people.roMember.id, access: Access.RW_User });

        expect(res.status).toBe(200);
        expect(roomChanges(vi.mocked(joinRoom).mock.calls)).toEqual([]);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: false, access: Access.RW_DocumentRoot }
        ]);
    });

    it('stops the stream of a member whose write access is withdrawn', async () => {
        const { people, activityId } = await createScene(Access.RW_DocumentRoot);
        const permission = await prisma.rootUserPermission.findFirstOrThrow({
            where: { documentRootId: activityId, userId: people.rwMember.id }
        });

        const res = await agentAs(people.admin.id)
            .put(`${API_URL}/permissions/user/${permission.id}`)
            .send({ access: Access.RO_User });

        expect(res.status).toBe(200);
        expect(roomChanges(vi.mocked(leaveRoom).mock.calls)).toEqual([
            [[people.rwMember.id], streamRoomOf(activityId)]
        ]);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([]);
    });
});

describe('Changing the access of an activity deleted meanwhile', () => {
    // a concurrent delete between the write and the comparison, which no request can time
    it('rejects the change instead of reporting a root without an activity', async () => {
        const { people, activityId } = await createScene();

        const change = DocumentRoot.changeAccess(people.owner, activityId, () =>
            prisma.documentRoot.delete({ where: { id: activityId } })
        );

        await expect(change).rejects.toBeInstanceOf(HTTP404Error);
    });
});

describe('Changing the members of a group', () => {
    it('deletes the activity for a student removed from a group, and removes them from its socket room', async () => {
        const { people, activityId, klass } = await createScene();

        const res = await agentAs(people.owner.id).delete(
            `${API_URL}/studentGroups/${klass.id}/members/${people.roMember.id}`
        );

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: undefined, access: undefined }
        ]);
        expect(leaveRoom).toHaveBeenCalledWith([people.roMember.id], activityId);
    });

    // the activities of a group are compared in one batch: each keeps its own audience
    it('deletes only the activity the removed student loses access to', async () => {
        const { people, activityId, klass } = await createScene();
        const created = await agentAs(people.owner.id).post(`${API_URL}/activities`).send({
            listId: LIST_ID,
            type: 'simple_chat',
            name: 'Other chat',
            sharedAccess: Access.RO_DocumentRoot
        });
        const keptId: string = created.body.activity.id;
        await prisma.rootGroupPermission.create({
            data: { documentRootId: keptId, studentGroupId: klass.id, access: Access.RO_StudentGroup }
        });
        await prisma.rootUserPermission.create({
            data: { documentRootId: keptId, userId: people.roMember.id, access: Access.RW_User }
        });
        vi.mocked(notify).mockClear();

        const res = await agentAs(people.owner.id).delete(
            `${API_URL}/studentGroups/${klass.id}/members/${people.roMember.id}`
        );

        expect(res.status).toBe(200);
        const deletedActivityIds = vi
            .mocked(notify)
            .mock.calls.map(([n]) => n.message)
            .flatMap((message) =>
                'type' in message && message.type === RecordType.Activity && 'id' in message
                    ? [message.id]
                    : []
            );
        expect(deletedActivityIds).toEqual([activityId]);
    });

    it('sends the activity to a student added to a group', async () => {
        const { people, klass } = await createScene();

        const res = await agentAs(people.owner.id).post(
            `${API_URL}/studentGroups/${klass.id}/members/${people.stranger.id}`
        );

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([
            { to: [people.stranger.id], canManage: false, access: Access.RO_DocumentRoot }
        ]);
        // the root did not change: the others have it already
        expect(eventsOf(IoEvent.CHANGED_RECORD, RecordType.DocumentRoot).flatMap((e) => e.to)).toEqual([
            people.stranger.id
        ]);
    });

    // clients take their group permissions from the root: without it, they would compute the access before
    it('sends the unchanged root to a member whose new group changes their own access', async () => {
        const { people, activityId } = await createScene();
        const group = await createTestStudentGroup('robotics', [], []);
        await prisma.rootGroupPermission.create({
            data: { documentRootId: activityId, studentGroupId: group.id, access: Access.RW_StudentGroup }
        });

        const res = await agentAs(people.admin.id).post(
            `${API_URL}/studentGroups/${group.id}/members/${people.roMember.id}`
        );

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: false, access: Access.RW_DocumentRoot }
        ]);
        expect(eventsOf(IoEvent.CHANGED_RECORD, RecordType.DocumentRoot).flatMap((e) => e.to)).toEqual([
            people.roMember.id
        ]);
    });

    it('sends the root without the permission of a deleted group, also when everyone keeps their access', async () => {
        const { people, activityId } = await createScene();
        const group = await createTestStudentGroup('robotics', [], [people.rwMember.id]);
        await prisma.rootGroupPermission.create({
            data: { documentRootId: activityId, studentGroupId: group.id, access: Access.RO_StudentGroup }
        });

        const res = await agentAs(people.admin.id).delete(`${API_URL}/studentGroups/${group.id}`);

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([]);
        expect(changedRootFor(people.owner.id)).toEqual(accessesOf({ withNone: true }));
        expect(changedRootFor(people.roMember.id)).toEqual(accessesOf({ withNone: false }));
    });

    // activities whose audience stays the same are left out, not sent again to everyone
    it('sends nothing about the activity when no own access changes', async () => {
        const { people, klass } = await createScene();

        const res = await agentAs(people.owner.id).post(
            `${API_URL}/studentGroups/${klass.id}/members/${people.rwMember.id}`
        );

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.NEW_RECORD)).toEqual([]);
        expect(eventsOf(IoEvent.CHANGED_RECORD)).toEqual([]);
        expect(eventsOf(IoEvent.CHANGED_RECORD, RecordType.DocumentRoot)).toEqual([]);
    });

    it('deletes the activity for the members of a subgroup deleted with its parent', async () => {
        const { people, klass } = await createScene();
        const parent = await createTestStudentGroup('year', [], []);
        await prisma.studentGroup.update({ where: { id: klass.id }, data: { parentId: parent.id } });

        const res = await agentAs(people.admin.id).delete(`${API_URL}/studentGroups/${parent.id}`);

        expect(res.status).toBe(200);
        expect(eventsOf(IoEvent.DELETED_RECORD)).toEqual([
            { to: [people.roMember.id], canManage: undefined, access: undefined }
        ]);
    });
});

describe('GET /activities/:id/permissions', () => {
    it.each([
        ...MANAGERS.map((who) => ({ who, withNone: true })),
        ...MEMBERS.map((who) => ({ who, withNone: false }))
    ])('answers $who the permissions, with access None: $withNone', async ({ who, withNone }) => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people[who].id).get(`${API_URL}/activities/${activityId}/permissions`);

        expect(res.status).toBe(200);
        expect(accessesOfRoot(res.body)).toEqual(accessesOf({ withNone }));
    });

    it.each(WITHOUT_ACCESS)('answers 404 to %s', async (who) => {
        const { people, activityId } = await createScene();

        const res = await agentAs(people[who].id).get(`${API_URL}/activities/${activityId}/permissions`);

        expect(res.status).toBe(404);
    });
});

describe('GET /activities/permissions', () => {
    it.each([
        ...MANAGERS.map((who) => ({ who, withNone: true })),
        ...MEMBERS.map((who) => ({ who, withNone: false }))
    ])(
        'answers $who the permissions of the list only, with access None: $withNone',
        async ({ who, withNone }) => {
            const { people, activityId } = await createScene();
            const otherList = await agentAs(people.owner.id).post(`${API_URL}/activities`).send({
                listId: randomUUID(),
                type: 'simple_chat',
                name: 'Other',
                sharedAccess: Access.RO_DocumentRoot
            });
            expect(otherList.status).toBe(201);

            const res = await agentAs(people[who].id).get(
                `${API_URL}/activities/permissions?listId=${LIST_ID}`
            );

            expect(res.status).toBe(200);
            expect(res.body.map((p: { id: string }) => p.id)).toEqual([activityId]);
            expect(accessesOfRoot(res.body[0])).toEqual(accessesOf({ withNone }));
        }
    );

    it.each(WITHOUT_ACCESS)('answers %s no permissions', async (who) => {
        const { people } = await createScene();

        const res = await agentAs(people[who].id).get(`${API_URL}/activities/permissions?listId=${LIST_ID}`);

        expect(res.status).toBe(200);
        expect(res.body).toEqual([]);
    });

    // POST /documentRoots/permissions shows teachers only the permissions of their own groups and students
    it('answers the owner a permission an admin set for a group of another teacher', async () => {
        const { people, activityId, otherClass } = await createScene();
        await prisma.rootGroupPermission.create({
            data: {
                documentRootId: activityId,
                studentGroupId: otherClass.id,
                access: Access.RW_StudentGroup
            }
        });

        const res = await agentAs(people.owner.id).get(`${API_URL}/activities/permissions?listId=${LIST_ID}`);

        expect(res.status).toBe(200);
        expect(res.body[0].groupPermissions).toContainEqual({
            id: expect.any(String),
            groupId: otherClass.id,
            access: Access.RW_StudentGroup
        });
    });

    it.each([{ query: '' }, { query: '?listId=chats' }])(
        'requires a UUID as listId: "$query"',
        async ({ query }) => {
            const student = await createTestUser();
            const res = await agentAs(student.id).get(`${API_URL}/activities/permissions${query}`);
            expect(res.status).toBe(400);
        }
    );
});

describe('JOIN_ROOM for activities', () => {
    // managers with the strictest shared access, people without access with the most permissive one
    const CASES: { who: Who; sharedAccess: Access; joined: boolean; streams: boolean }[] = [
        { who: 'owner', sharedAccess: Access.None_DocumentRoot, joined: true, streams: true },
        { who: 'admin', sharedAccess: Access.None_DocumentRoot, joined: true, streams: true },
        { who: 'rwMember', sharedAccess: Access.None_DocumentRoot, joined: false, streams: false },
        { who: 'rwMember', sharedAccess: Access.RO_DocumentRoot, joined: true, streams: false },
        { who: 'rwMember', sharedAccess: Access.RW_DocumentRoot, joined: true, streams: true },
        { who: 'roMember', sharedAccess: Access.None_DocumentRoot, joined: false, streams: false },
        { who: 'roMember', sharedAccess: Access.RO_DocumentRoot, joined: true, streams: false },
        { who: 'roMember', sharedAccess: Access.RW_DocumentRoot, joined: true, streams: false },
        { who: 'otherTeacher', sharedAccess: Access.RW_DocumentRoot, joined: false, streams: false },
        { who: 'noneByUser', sharedAccess: Access.RW_DocumentRoot, joined: false, streams: false },
        { who: 'noneByGroup', sharedAccess: Access.RW_DocumentRoot, joined: false, streams: false },
        { who: 'stranger', sharedAccess: Access.RW_DocumentRoot, joined: false, streams: false }
    ];

    it.each(CASES)(
        '$who with shared $sharedAccess: joins $joined, streams $streams',
        async ({ sharedAccess, who, joined, streams }) => {
            const { people, activityId } = await createScene(sharedAccess);

            const result = await joinAs(people[who], activityId);

            expect(result.joined).toBe(joined);
            expect(result.streams).toBe(streams);
        }
    );

    // the server adds the sockets of a member who gains write access to the stream room
    it('starts streaming without a new JOIN_ROOM once the socket is in the stream room', async () => {
        const { people, activityId } = await createScene(Access.RW_DocumentRoot);
        const { fake, streams } = await joinAs(people.roMember, activityId);
        expect(streams).toBe(false);

        fake.socket.join(streamRoomOf(activityId));
        fake.streamUpdate(activityId);

        expect(fake.emit).toHaveBeenCalledOnce();
    });

    // after an upgrade, also the sockets of the member that were not in the activity's room are in the stream room
    it('does not let a socket without write access stream after joining with a leftover stream room', async () => {
        const { people, activityId } = await createScene(Access.RW_DocumentRoot);
        const fake = createFakeSocket();
        fake.socket.join(streamRoomOf(activityId));

        await new Promise<boolean>((resolve) =>
            onJoinRoom(people.roMember, fake.socket)(activityId, resolve)
        );
        fake.streamUpdate(activityId);

        expect(fake.emit).not.toHaveBeenCalled();
    });
});

describe('LEAVE_ROOM for activities', () => {
    it('lets a student member leave the room and stop streaming', async () => {
        const { people, activityId } = await createScene(Access.RW_DocumentRoot);
        const { fake } = await joinAs(people.rwMember, activityId);
        fake.emit.mockClear();

        const left = await new Promise<boolean>((resolve) =>
            onLeaveRoom(people.rwMember, fake.socket)(activityId, resolve)
        );
        fake.streamUpdate(activityId);

        expect(left).toBe(true);
        expect(fake.socket.rooms.has(activityId)).toBe(false);
        expect(fake.emit).not.toHaveBeenCalled();
    });
});

describe('Deleting documents of others', () => {
    it.each([
        { who: 'owner' as Who, sharedAccess: Access.None_DocumentRoot, status: 204 },
        { who: 'admin' as Who, sharedAccess: Access.None_DocumentRoot, status: 204 },
        { who: 'rwMember' as Who, sharedAccess: Access.RW_DocumentRoot, status: 204 },
        { who: 'rwMember' as Who, sharedAccess: Access.RO_DocumentRoot, status: 403 },
        { who: 'roMember' as Who, sharedAccess: Access.RW_DocumentRoot, status: 403 },
        { who: 'noneByUser' as Who, sharedAccess: Access.RW_DocumentRoot, status: 404 }
    ])(
        'answers $status to $who in an activity with shared $sharedAccess',
        async ({ who, sharedAccess, status }) => {
            const { people, activityId } = await createScene(sharedAccess);
            const author = await createTestUser();
            await prisma.rootUserPermission.create({
                data: { documentRootId: activityId, userId: author.id, access: Access.RW_User }
            });
            const document = await createDocument(author.id, activityId);

            const res = await agentAs(people[who].id).delete(`${API_URL}/documents/${document.id}`);

            expect(res.status).toBe(status);
            expect(await prisma.document.count({ where: { id: document.id } })).toBe(status === 204 ? 0 : 1);
        }
    );
});
