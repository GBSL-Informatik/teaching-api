import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Access } from '../../../prisma/generated/enums.js';
import Activity from '../../models/Activity.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoClientEvent, LiveRole } from '../../routes/socketEventTypes.js';
import { agentAs, API_URL, createTestStudentGroup, createTestUser } from './helpers.js';
import { SocketServer, startSocketServer, TestClient } from './socketServer.js';

const LIMITS = { messagesPerSecond: 50, maxMessageBytes: 256 * 1024 };

let server: SocketServer;

beforeEach(async () => {
    server = await startSocketServer();
});

afterEach(async () => {
    await server.stop();
});

type Who =
    | 'owner'
    | 'adminRw'
    | 'admin'
    | 'rwTeacher'
    | 'roTeacher'
    | 'teacherWithoutAccess'
    | 'groupRwStudent'
    | 'userRwStudent'
    | 'roStudent'
    | 'noneStudent'
    | 'stranger';

/**
 * A turtle activity of `owner` (user permission RW, administrates `klass`):
 * - `adminRw` and `rwTeacher` have a user permission RW, `admin` none: the root's access is None
 * - `groupRwStudent` is in `klass` (group permission RW), `userRwStudent` in no group, with a user permission RW
 * - `roTeacher` and `roStudent` are in `roGroup` (group permission RO)
 * - `noneStudent` is in `klass`, with a user permission None
 * - `teacherWithoutAccess` and `stranger` have no permission
 */
const createScene = async () => {
    const people: Record<Who, User> = {
        owner: await createTestUser(Role.TEACHER),
        adminRw: await createTestUser(Role.ADMIN),
        admin: await createTestUser(Role.ADMIN),
        rwTeacher: await createTestUser(Role.TEACHER),
        roTeacher: await createTestUser(Role.TEACHER),
        teacherWithoutAccess: await createTestUser(Role.TEACHER),
        groupRwStudent: await createTestUser(),
        userRwStudent: await createTestUser(),
        roStudent: await createTestUser(),
        noneStudent: await createTestUser(),
        stranger: await createTestUser()
    };
    const activityId = await createActivity(people.owner);

    const klass = await createTestStudentGroup(
        'class',
        [people.owner.id],
        [people.groupRwStudent.id, people.noneStudent.id]
    );
    const roGroup = await createTestStudentGroup('ro', [], [people.roTeacher.id, people.roStudent.id]);
    await prisma.rootGroupPermission.createMany({
        data: [
            { documentRootId: activityId, studentGroupId: klass.id, access: Access.RW_StudentGroup },
            { documentRootId: activityId, studentGroupId: roGroup.id, access: Access.RO_StudentGroup }
        ]
    });
    await prisma.rootUserPermission.createMany({
        data: [
            { documentRootId: activityId, userId: people.adminRw.id, access: Access.RW_User },
            { documentRootId: activityId, userId: people.rwTeacher.id, access: Access.RW_User },
            { documentRootId: activityId, userId: people.userRwStudent.id, access: Access.RW_User },
            { documentRootId: activityId, userId: people.noneStudent.id, access: Access.None_User }
        ]
    });
    return { people, activityId, klass };
};

const createActivity = async (owner: User): Promise<string> => {
    const res = await agentAs(owner.id).post(`${API_URL}/activities`).send({
        listId: randomUUID(),
        type: 'turtle',
        name: 'Turtle',
        sharedAccess: Access.None_DocumentRoot
    });
    expect(res.status).toBe(201);
    return res.body.activity.id;
};

/** connects a socket of the user and joins the activity with the roles */
const joined = async (user: User, activityId: string, roles: LiveRole[]) => {
    const client = server.connectAs(user.id);
    for (const as of roles) {
        expect(await client.join(activityId, as)).toMatchObject({ ok: true });
    }
    return client;
};

const toScreens = (activityId: string, data: unknown = 'data') => ({
    activityId,
    to: 'screens' as const,
    data
});
const toMembers = (activityId: string, userIds?: string[]) => ({
    activityId,
    to: 'members' as const,
    data: 'data',
    ...(userIds ? { userIds } : {})
});

const receivedBy = async (client: TestClient) => {
    await client.flush();
    return client.messages;
};

/** who of the clients received a message: the clients are named, so a failure names them */
const receivers = async (clients: Record<string, TestClient>) => {
    const names: string[] = [];
    for (const [name, client] of Object.entries(clients)) {
        if ((await receivedBy(client)).length > 0) {
            names.push(name);
        }
    }
    return names;
};

const setUserPermission = async (manager: User, activityId: string, userId: string, access: Access) => {
    const permission = await prisma.rootUserPermission.findFirstOrThrow({
        where: { documentRootId: activityId, userId: userId }
    });
    const res = await agentAs(manager.id)
        .put(`${API_URL}/permissions/user/${permission.id}`)
        .send({ access });
    expect(res.status).toBe(200);
};

const deleteUserPermission = async (manager: User, activityId: string, userId: string) => {
    const permission = await prisma.rootUserPermission.findFirstOrThrow({
        where: { documentRootId: activityId, userId: userId }
    });
    const res = await agentAs(manager.id).delete(`${API_URL}/permissions/user/${permission.id}`);
    expect(res.status).toBe(200);
};

/** runs the next access check of LIVE_JOIN at once, but answers only when `finish` is called: with the access before */
const holdAccessCheck = () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const findUnique = prisma.activity.findUnique.bind(prisma.activity);
    const spy = vi.spyOn(prisma.activity, 'findUnique').mockImplementationOnce(((
        args: Parameters<typeof findUnique>[0]
    ) => {
        // prisma queries run when they are awaited
        const queried = findUnique(args).then((activity) => activity);
        return held.then(() => queried);
    }) as unknown as typeof prisma.activity.findUnique);
    const started = () => vi.waitFor(() => expect(spy).toHaveBeenCalled());
    return { finish, started };
};

describe('LIVE_JOIN', () => {
    it.each<[Who, boolean, boolean]>([
        ['owner', true, true],
        ['adminRw', true, true],
        ['admin', false, false],
        ['rwTeacher', true, true],
        ['roTeacher', true, false],
        ['teacherWithoutAccess', false, false],
        ['groupRwStudent', true, false],
        ['userRwStudent', true, false],
        ['roStudent', true, false],
        ['noneStudent', false, false],
        ['stranger', false, false]
    ])('%s joins as member: %s, as screen: %s', async (who, asMember, asScreen) => {
        const { people, activityId } = await createScene();
        const client = server.connectAs(people[who].id);

        const member = await client.join(activityId, 'member');
        const screen = await client.join(activityId, 'screen');

        expect(member).toEqual(asMember ? { ok: true, screens: 0, limits: LIMITS } : { ok: false });
        expect(screen).toEqual(asScreen ? { ok: true, screens: 1, limits: LIMITS } : { ok: false });
    });

    it('lets the owner open a screen with own access RO, and with None without being a member', async () => {
        const { people, activityId } = await createScene();

        await setUserPermission(people.admin, activityId, people.owner.id, Access.RO_User);
        const client = server.connectAs(people.owner.id);
        expect(await client.join(activityId, 'screen')).toMatchObject({ ok: true });

        await setUserPermission(people.admin, activityId, people.owner.id, Access.None_User);
        const other = server.connectAs(people.owner.id);
        expect(await other.join(activityId, 'screen')).toMatchObject({ ok: true, screens: 2 });
        expect(await other.join(activityId, 'member')).toEqual({ ok: false });
    });

    it('ignores a join without a callback', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        const findAccess = vi.spyOn(Activity, 'findAccess');

        const client = server.connectAs(people.owner.id);
        client.socket.emit(IoClientEvent.LIVE_JOIN, { activityId, as: 'screen' }, undefined as never);
        expect(await client.join(activityId, 'member')).toMatchObject({ ok: true });
        // a join that was handled anyway would be done once its access check is
        await Promise.all(findAccess.mock.results.map((result) => result.value));

        await member.flush();
        expect(member.screens).toEqual([]);
    });

    it('answers the current values when joining again with the same role', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);

        expect(await screen.join(activityId, 'screen')).toEqual({ ok: true, screens: 1, limits: LIMITS });
        expect(screen.screens).toEqual([{ activityId, count: 1 }]);
    });

    it.each<[string, (activityId: string) => unknown]>([
        ['no participation', () => null],
        ['a missing activity id', () => ({ as: 'member' })],
        ['an activity id that is not a string', () => ({ activityId: 1, as: 'member' })],
        ['an unknown role', (activityId) => ({ activityId, as: 'sender' })],
        ['an activity that does not exist', () => ({ activityId: randomUUID(), as: 'member' })],
        ['an id that is not a UUID', () => ({ activityId: 'not-a-uuid', as: 'member' })]
    ])('answers false for %s', async (_name, participationFor) => {
        const { people, activityId } = await createScene();
        const client = server.connectAs(people.owner.id);

        const participation = participationFor(activityId) as never;
        expect(await client.withAck.emitWithAck(IoClientEvent.LIVE_JOIN, participation)).toEqual({
            ok: false
        });
    });

    it('does not reach the live rooms through JOIN_ROOM, also as admin', async () => {
        const { people, activityId } = await createScene();
        const admin = server.connectAs(people.admin.id);
        const member = await joined(people.groupRwStudent, activityId, ['member']);

        for (const suffix of ['members', 'screens', 'senders']) {
            expect(await admin.withAck.emitWithAck(IoClientEvent.JOIN_ROOM, `${activityId}:${suffix}`)).toBe(
                false
            );
        }
        expect(await member.send(toScreens(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await receivedBy(admin)).toEqual([]);
    });

    it('does not leave the live rooms through LEAVE_ROOM', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);

        expect(await screen.withAck.emitWithAck(IoClientEvent.LEAVE_ROOM, `${activityId}:screens`)).toBe(
            false
        );
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        expect(await member.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
    });
});

describe('LIVE_SEND', () => {
    it('relays a message of a student to every open screen of the activity, with the student as sender', async () => {
        const { people, activityId } = await createScene();
        const otherActivityId = await createActivity(people.owner);
        const clients = {
            ownerScreen: await joined(people.owner, activityId, ['screen']),
            teacherScreen: await joined(people.rwTeacher, activityId, ['screen']),
            otherMember: await joined(people.groupRwStudent, activityId, ['member']),
            otherActivityScreen: await joined(people.owner, otherActivityId, ['screen'])
        };
        // access through a user permission only, without a common group
        const sender = await joined(people.userRwStudent, activityId, ['member']);

        expect(await sender.send(toScreens(activityId, { x: 1 }))).toEqual({ ok: true, receivers: 2 });
        expect(await receivers(clients)).toEqual(['ownerScreen', 'teacherScreen']);
        expect(clients.ownerScreen.messages).toEqual([
            { activityId, to: 'screens', userId: people.userRwStudent.id, data: { x: 1 } }
        ]);
    });

    it('relays messages of members of a group that cannot present', async () => {
        const { people, activityId, klass } = await createScene();
        expect(await prisma.studentGroup.findUniqueOrThrow({ where: { id: klass.id } })).toMatchObject({
            canPresent: false
        });
        await joined(people.owner, activityId, ['screen']);

        const sender = await joined(people.groupRwStudent, activityId, ['member']);
        expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
    });

    it('relays messages in the order they were sent', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        await Promise.all([1, 2, 3, 4, 5].map((data) => sender.send(toScreens(activityId, data))));
        expect((await receivedBy(screen)).map((message) => message.data)).toEqual([1, 2, 3, 4, 5]);
    });

    it('ignores a userId in the payload', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        await sender.send({ ...toScreens(activityId), userId: people.owner.id } as never);
        expect((await receivedBy(screen)).map((message) => message.userId)).toEqual([
            people.groupRwStudent.id
        ]);
    });

    it('does not relay to screens from a member with own access RO, or from a socket that did not join', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);
        const roMember = await joined(people.roStudent, activityId, ['member']);
        const notJoined = server.connectAs(people.groupRwStudent.id);

        expect(await roMember.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await notJoined.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        // a screen that is not a member
        expect(await screen.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await receivedBy(screen)).toEqual([]);
    });

    it('relays a message of a screen to all members, with userIds only to these', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);
        const clients = {
            groupRw: await joined(people.groupRwStudent, activityId, ['member']),
            userRw: await joined(people.userRwStudent, activityId, ['member']),
            ro: await joined(people.roStudent, activityId, ['member']),
            otherScreen: await joined(people.rwTeacher, activityId, ['screen'])
        };

        expect(await screen.send(toMembers(activityId))).toEqual({ ok: true, receivers: 3 });
        expect(await receivers(clients)).toEqual(['groupRw', 'userRw', 'ro']);
        expect(clients.ro.messages).toEqual([
            { activityId, to: 'members', userId: people.owner.id, data: 'data' }
        ]);

        clients.groupRw.messages.length = 0;
        clients.userRw.messages.length = 0;
        clients.ro.messages.length = 0;
        const toSome = toMembers(activityId, [people.roStudent.id, people.stranger.id]);
        expect(await screen.send(toSome)).toEqual({ ok: true, receivers: 1 });
        expect(await receivers(clients)).toEqual(['ro']);
    });

    it('does not relay to members from a socket that did not join as screen', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        const teacherAsMember = await joined(people.rwTeacher, activityId, ['member']);
        const ownerNotJoined = server.connectAs(people.owner.id);

        expect(await teacherAsMember.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await ownerNotJoined.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await receivedBy(member)).toEqual([]);
    });

    it('reaches other sockets of the sender, but not the sending one', async () => {
        const { people, activityId } = await createScene();
        // a teacher with a program of their own, and a second tab with a screen
        const sender = await joined(people.rwTeacher, activityId, ['member', 'screen']);
        const otherTab = await joined(people.rwTeacher, activityId, ['screen']);

        expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await receivedBy(otherTab)).toHaveLength(1);
        expect(await receivedBy(sender)).toEqual([]);
    });

    describe('limits', () => {
        it('enforces the size of the answer to LIVE_JOIN, in bytes, and stays connected', async () => {
            const { people, activityId } = await createScene();
            const screen = await joined(people.owner, activityId, ['screen']);
            const sender = server.connectAs(people.groupRwStudent.id);
            const joinResult = await sender.join(activityId, 'member');
            expect(joinResult).toEqual({ ok: true, screens: 1, limits: LIMITS });

            expect(await sender.send(toScreens(activityId, 'x'.repeat(LIMITS.maxMessageBytes)))).toEqual({
                ok: false,
                receivers: 0
            });
            // counts bytes, not characters
            expect(await sender.send(toScreens(activityId, 'ä'.repeat(200 * 1024)))).toEqual({
                ok: false,
                receivers: 0
            });
            expect(await receivedBy(screen)).toEqual([]);

            expect(await sender.send(toScreens(activityId, 'x'.repeat(255 * 1024)))).toEqual({
                ok: true,
                receivers: 1
            });
        });

        it('enforces the rate of the answer to LIVE_JOIN per socket and activity, and stays connected', async () => {
            const { people, activityId } = await createScene();
            const otherActivityId = await createActivity(people.owner);
            await joined(people.owner, activityId, ['screen']);
            await joined(people.owner, otherActivityId, ['screen']);
            await prisma.rootUserPermission.create({
                data: { documentRootId: otherActivityId, userId: people.rwTeacher.id, access: Access.RW_User }
            });
            const sender = await joined(people.rwTeacher, activityId, ['member']);
            await sender.join(otherActivityId, 'member');
            const otherSender = await joined(people.rwTeacher, activityId, ['member']);

            const sent = Array.from({ length: LIMITS.messagesPerSecond + 5 }, () =>
                sender.send(toScreens(activityId))
            );
            const results = await Promise.all(sent);
            expect(results.map((result) => result.ok)).toEqual([
                ...Array(LIMITS.messagesPerSecond).fill(true),
                ...Array(5).fill(false)
            ]);
            expect(await sender.send(toScreens(otherActivityId))).toEqual({ ok: true, receivers: 1 });
            expect(await otherSender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
            // neither joining again nor leaving and joining again resets the rate
            expect(await sender.join(activityId, 'member')).toMatchObject({ ok: true });
            expect(await sender.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
            sender.leave(activityId, 'member');
            expect(await sender.join(activityId, 'member')).toMatchObject({ ok: true });
            expect(await sender.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });

            await new Promise((resolve) => setTimeout(resolve, 1_100));
            expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
        });

        it.each<[string, (activityId: string) => unknown]>([
            ['no publication', () => null],
            ['a missing activity id', () => ({ to: 'screens', data: 'data' })],
            ['an unknown receiver', (activityId) => ({ activityId, to: 'everyone', data: 'data' })],
            [
                'userIds to screens',
                (activityId) => ({ activityId, to: 'screens', userIds: [], data: 'data' })
            ],
            [
                'userIds that are not a list of strings',
                (activityId) => ({ activityId, to: 'members', userIds: [1] })
            ]
        ])('rejects %s and stays connected', async (_name, publicationFor) => {
            const { people, activityId } = await createScene();
            await joined(people.owner, activityId, ['screen']);
            const sender = await joined(people.rwTeacher, activityId, ['member', 'screen']);

            const publication = publicationFor(activityId) as never;
            expect(await sender.withAck.emitWithAck(IoClientEvent.LIVE_SEND, publication)).toEqual({
                ok: false,
                receivers: 0
            });
            expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
        });

        it('ignores a message without a callback', async () => {
            const { people, activityId } = await createScene();
            const screen = await joined(people.owner, activityId, ['screen']);
            const sender = await joined(people.groupRwStudent, activityId, ['member']);

            sender.socket.emit(IoClientEvent.LIVE_SEND, toScreens(activityId), undefined as never);
            await sender.flush();
            expect(await receivedBy(screen)).toEqual([]);
        });

        it('rejects data that is nested too deeply to be relayed', async () => {
            const { people, activityId } = await createScene();
            await joined(people.owner, activityId, ['screen']);
            const sender = await joined(people.groupRwStudent, activityId, ['member']);
            await sender.flush();

            // the client could not serialize it either, so write the packet by hand, with the acknowledgement id 99
            const depth = 100_000;
            const nested = '['.repeat(depth) + ']'.repeat(depth);
            const packets: unknown[] = [];
            sender.socket.io.engine.on('data', (packet) => packets.push(packet));
            sender.socket.io.engine.write(
                `299["LIVE_SEND",{"activityId":"${activityId}","to":"screens","data":${nested}}]`
            );

            await vi.waitFor(() => expect(packets).toContain('399[{"ok":false,"receivers":0}]'));
            expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
        });
    });
});

describe('LIVE_SCREENS', () => {
    it('counts each opening and closing of a screen once, for members and screens', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        const screen = await joined(people.owner, activityId, ['screen']);
        const otherScreen = await joined(people.rwTeacher, activityId, ['screen']);
        const count = (count: number) => ({ activityId, count });

        otherScreen.leave(activityId, 'screen');
        await otherScreen.flush();
        const reloaded = await joined(people.rwTeacher, activityId, ['screen']);
        reloaded.socket.disconnect();
        await vi.waitFor(() => expect(member.screens).toHaveLength(5));
        // a change of access that keeps every screen open counts nothing
        await deleteUserPermission(people.admin, activityId, people.owner.id);
        await screen.flush();

        expect(member.screens).toEqual([count(1), count(2), count(1), count(2), count(1)]);
        expect(screen.screens).toEqual([count(1), count(2), count(1), count(2), count(1)]);
        expect(otherScreen.screens).toEqual([count(2)]);
    });

    it('counts a screen that closes by a loss of access', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        await joined(people.rwTeacher, activityId, ['screen']);

        await deleteUserPermission(people.admin, activityId, people.rwTeacher.id);
        await member.flush();
        expect(member.screens).toEqual([
            { activityId, count: 1 },
            { activityId, count: 0 }
        ]);
    });

    it('does not reach sockets that do not take part', async () => {
        const { people, activityId } = await createScene();
        const notJoined = server.connectAs(people.groupRwStudent.id);
        await notJoined.flush();

        await joined(people.owner, activityId, ['screen']);
        await notJoined.flush();
        expect(notJoined.screens).toEqual([]);
    });
});

describe('LIVE_LEAVE and disconnect', () => {
    it('ends only the role that is left', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'screen']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'screen']);

        client.leave(activityId, 'member');
        expect(await client.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: true, receivers: 1 });

        client.leave(activityId, 'screen');
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toScreens(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it.each<['leave' | 'disconnect' | 'loss of access', LiveRole]>([
        ['leave', 'member'],
        ['leave', 'screen'],
        ['disconnect', 'member'],
        ['disconnect', 'screen'],
        ['loss of access', 'member'],
        ['loss of access', 'screen']
    ])('does not join after a %s during the access check (%s)', async (cause, as) => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'screen']);
        const client = server.connectAs(people.rwTeacher.id);
        await client.flush();

        const check = holdAccessCheck();
        const joining = client.join(activityId, as).catch(() => 'no answer');
        await check.started();
        if (cause === 'leave') {
            client.leave(activityId, as);
            await client.flush();
        } else if (cause === 'disconnect') {
            const socketId = client.socket.id;
            client.socket.disconnect();
            await vi.waitFor(() => expect(server.io.of('/').sockets.has(socketId!)).toBe(false));
        } else {
            await deleteUserPermission(people.admin, activityId, people.rwTeacher.id);
        }
        check.finish();
        await joining;
        if (cause === 'disconnect') {
            // without a socket there is no answer to wait for
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        const toOwnRole = as === 'member' ? toMembers(activityId) : toScreens(activityId);
        expect(await probe.send(toOwnRole)).toEqual({ ok: true, receivers: 0 });
        expect(probe.screens).toEqual([{ activityId, count: 1 }]);
    });
});

describe('Changed access of open sockets', () => {
    it('ends both roles of people who lose access', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'screen']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'screen']);

        await deleteUserPermission(people.admin, activityId, people.rwTeacher.id);

        expect(await client.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toScreens(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('keeps a member from RW to RO, who no longer sends, and closes the screen', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'screen']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'screen']);

        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);

        expect(await client.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await probe.send(toScreens(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('keeps the screen of the owner from RW to RO', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['member', 'screen']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        await setUserPermission(people.admin, activityId, people.owner.id, Access.RO_User);

        expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await screen.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
    });

    it('ends the role as member of an admin who keeps managing, and the screen without own RW', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'screen']);
        const admin = await joined(people.adminRw, activityId, ['member', 'screen']);

        await setUserPermission(people.admin, activityId, people.adminRw.id, Access.None_User);

        expect(await admin.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await probe.send(toScreens(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('lets a member send from RO to RW without joining again', async () => {
        const { people, activityId } = await createScene();
        await joined(people.owner, activityId, ['screen']);
        const client = await joined(people.rwTeacher, activityId, ['member']);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);
        expect(await client.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });

        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RW_User);
        expect(await client.send(toScreens(activityId))).toEqual({ ok: true, receivers: 1 });
    });

    it('does not let a socket that did not join as member send after gaining RW', async () => {
        const { people, activityId } = await createScene();
        await joined(people.owner, activityId, ['screen']);
        const screenOnly = await joined(people.rwTeacher, activityId, ['screen']);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RW_User);

        expect(await screenOnly.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
    });

    it.each<[string, Access, boolean]>([
        ['closes', Access.RO_User, false],
        ['keeps', Access.RW_User, true]
    ])(
        '%s the screen of the previous owner with own access %s after a transfer',
        async (_, access, keeps) => {
            const { people, activityId } = await createScene();
            await setUserPermission(people.admin, activityId, people.owner.id, access);
            await joined(people.owner, activityId, ['screen']);
            const sender = await joined(people.groupRwStudent, activityId, ['member']);

            const res = await agentAs(people.owner.id)
                .put(`${API_URL}/activities/${activityId}`)
                .send({ ownerId: people.rwTeacher.id });
            expect(res.status).toBe(200);

            expect(await sender.send(toScreens(activityId))).toEqual({ ok: true, receivers: keeps ? 1 : 0 });
        }
    );

    it('ends the role of a student removed from the group that gave them access', async () => {
        const { people, activityId, klass } = await createScene();
        const screen = await joined(people.owner, activityId, ['screen']);
        const member = await joined(people.groupRwStudent, activityId, ['member']);

        const res = await agentAs(people.owner.id).delete(
            `${API_URL}/studentGroups/${klass.id}/members/${people.groupRwStudent.id}`
        );
        expect(res.status).toBe(200);

        expect(await member.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await screen.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('ends all roles when the activity is deleted', async () => {
        const { people, activityId } = await createScene();
        const screen = await joined(people.owner, activityId, ['member', 'screen']);
        const member = await joined(people.groupRwStudent, activityId, ['member']);

        const res = await agentAs(people.owner.id).delete(`${API_URL}/activities/${activityId}`);
        expect(res.status).toBe(200);

        expect(await member.send(toScreens(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await screen.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        // the member joined after the screen opened
        expect(member.screens).toEqual([{ activityId, count: 0 }]);
    });
});
