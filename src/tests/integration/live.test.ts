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
 * - `groupRwStudent` is in `klass` (group permission RW), `userRwStudent` in no group, with a user permission RW;
 *   `klass` cannot present (the default), which plays no role in the live channel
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

const toHosts = (activityId: string, data: unknown = 'data') => ({
    activityId,
    to: 'hosts' as const,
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
    ])('%s joins as member: %s, as host: %s', async (who, asMember, asHost) => {
        const { people, activityId } = await createScene();
        const client = server.connectAs(people[who].id);

        const member = await client.join(activityId, 'member');
        const host = await client.join(activityId, 'host');

        expect(member).toEqual(asMember ? { ok: true, hosts: 0, limits: LIMITS } : { ok: false });
        expect(host).toEqual(asHost ? { ok: true, hosts: 1, limits: LIMITS } : { ok: false });
    });

    it('lets the owner join as host with own access RO, and with None without being a member', async () => {
        const { people, activityId } = await createScene();

        await setUserPermission(people.admin, activityId, people.owner.id, Access.RO_User);
        const client = server.connectAs(people.owner.id);
        expect(await client.join(activityId, 'host')).toMatchObject({ ok: true });

        await setUserPermission(people.admin, activityId, people.owner.id, Access.None_User);
        const other = server.connectAs(people.owner.id);
        expect(await other.join(activityId, 'host')).toMatchObject({ ok: true, hosts: 2 });
        expect(await other.join(activityId, 'member')).toEqual({ ok: false });
    });

    it('ignores a join without a callback', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        const findAccess = vi.spyOn(Activity, 'findAccess');

        const client = server.connectAs(people.owner.id);
        client.socket.emit(IoClientEvent.LIVE_JOIN, { activityId, as: 'host' }, undefined as never);
        expect(await client.join(activityId, 'member')).toMatchObject({ ok: true });
        // a join that was handled anyway would be done once its access check is
        await Promise.all(findAccess.mock.results.map((result) => result.value));

        await member.flush();
        expect(member.hosts).toEqual([]);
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

    // also holds without the live room check of JOIN_ROOM, as long as Prisma rejects the room id that is no UUID
    it('does not reach the live rooms through JOIN_ROOM, also as admin', async () => {
        const { people, activityId } = await createScene();
        const admin = server.connectAs(people.admin.id);
        const member = await joined(people.groupRwStudent, activityId, ['member']);

        for (const suffix of ['members', 'hosts', 'senders']) {
            expect(await admin.withAck.emitWithAck(IoClientEvent.JOIN_ROOM, `${activityId}:${suffix}`)).toBe(
                false
            );
        }
        expect(await member.send(toHosts(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await receivedBy(admin)).toEqual([]);
    });

    it('does not leave the live rooms through LEAVE_ROOM', async () => {
        const { people, activityId } = await createScene();
        const host = await joined(people.owner, activityId, ['host']);

        expect(await host.withAck.emitWithAck(IoClientEvent.LEAVE_ROOM, `${activityId}:hosts`)).toBe(false);
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        expect(await member.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
    });
});

describe('LIVE_SEND', () => {
    it('relays a message of a student to every host of the activity, with the student as sender', async () => {
        const { people, activityId } = await createScene();
        const otherActivityId = await createActivity(people.owner);
        const clients = {
            ownerHost: await joined(people.owner, activityId, ['host']),
            teacherHost: await joined(people.rwTeacher, activityId, ['host']),
            otherMember: await joined(people.groupRwStudent, activityId, ['member']),
            otherActivityHost: await joined(people.owner, otherActivityId, ['host'])
        };
        // access through a user permission only, without a common group
        const sender = await joined(people.userRwStudent, activityId, ['member']);

        // a userId in the payload does not change the sender
        const publication = { ...toHosts(activityId, { x: 1 }), userId: people.owner.id };
        expect(await sender.send(publication as never)).toEqual({ ok: true, receivers: 2 });
        expect(await receivers(clients)).toEqual(['ownerHost', 'teacherHost']);
        expect(clients.ownerHost.messages).toEqual([
            { activityId, to: 'hosts', userId: people.userRwStudent.id, data: { x: 1 } }
        ]);
    });

    it('relays messages in the order they were sent', async () => {
        const { people, activityId } = await createScene();
        const host = await joined(people.owner, activityId, ['host']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        await Promise.all([1, 2, 3, 4, 5].map((data) => sender.send(toHosts(activityId, data))));
        expect((await receivedBy(host)).map((message) => message.data)).toEqual([1, 2, 3, 4, 5]);
    });

    it('does not relay to hosts from a member with own access RO, or from a socket that did not join', async () => {
        const { people, activityId } = await createScene();
        const host = await joined(people.owner, activityId, ['host']);
        const roMember = await joined(people.roStudent, activityId, ['member']);
        const notJoined = server.connectAs(people.groupRwStudent.id);

        expect(await roMember.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await notJoined.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        // a host that is not a member
        expect(await host.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await receivedBy(host)).toEqual([]);
    });

    it('relays a message of a host to all members, with userIds only to these', async () => {
        const { people, activityId } = await createScene();
        const host = await joined(people.owner, activityId, ['host']);
        const clients = {
            groupRw: await joined(people.groupRwStudent, activityId, ['member']),
            userRw: await joined(people.userRwStudent, activityId, ['member']),
            ro: await joined(people.roStudent, activityId, ['member']),
            otherHost: await joined(people.rwTeacher, activityId, ['host'])
        };

        expect(await host.send(toMembers(activityId))).toEqual({ ok: true, receivers: 3 });
        expect(await receivers(clients)).toEqual(['groupRw', 'userRw', 'ro']);
        expect(clients.ro.messages).toEqual([
            { activityId, to: 'members', userId: people.owner.id, data: 'data' }
        ]);

        clients.groupRw.messages.length = 0;
        clients.userRw.messages.length = 0;
        clients.ro.messages.length = 0;
        const toSome = toMembers(activityId, [people.roStudent.id, people.stranger.id]);
        expect(await host.send(toSome)).toEqual({ ok: true, receivers: 1 });
        expect(await receivers(clients)).toEqual(['ro']);
    });

    it('does not relay to members from a socket that did not join as host', async () => {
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
        // a teacher with a program of their own, and a second tab as host
        const sender = await joined(people.rwTeacher, activityId, ['member', 'host']);
        const otherTab = await joined(people.rwTeacher, activityId, ['host']);

        expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await receivedBy(otherTab)).toHaveLength(1);
        expect(await receivedBy(sender)).toEqual([]);
    });

    describe('limits', () => {
        it('enforces the size of the answer to LIVE_JOIN, in bytes, and stays connected', async () => {
            const { people, activityId } = await createScene();
            const host = await joined(people.owner, activityId, ['host']);
            const sender = server.connectAs(people.groupRwStudent.id);
            const joinResult = await sender.join(activityId, 'member');
            expect(joinResult).toEqual({ ok: true, hosts: 1, limits: LIMITS });

            expect(await sender.send(toHosts(activityId, 'x'.repeat(LIMITS.maxMessageBytes)))).toEqual({
                ok: false,
                receivers: 0
            });
            // counts bytes, not characters
            expect(await sender.send(toHosts(activityId, 'ä'.repeat(200 * 1024)))).toEqual({
                ok: false,
                receivers: 0
            });
            expect(await receivedBy(host)).toEqual([]);

            expect(await sender.send(toHosts(activityId, 'x'.repeat(255 * 1024)))).toEqual({
                ok: true,
                receivers: 1
            });
        });

        it('enforces the rate of the answer to LIVE_JOIN per socket and activity, and stays connected', async () => {
            const { people, activityId } = await createScene();
            const otherActivityId = await createActivity(people.owner);
            await joined(people.owner, activityId, ['host']);
            await joined(people.owner, otherActivityId, ['host']);
            await prisma.rootUserPermission.create({
                data: { documentRootId: otherActivityId, userId: people.rwTeacher.id, access: Access.RW_User }
            });
            const sender = await joined(people.rwTeacher, activityId, ['member']);
            await sender.join(otherActivityId, 'member');
            const otherSender = await joined(people.rwTeacher, activityId, ['member']);

            const sent = Array.from({ length: LIMITS.messagesPerSecond + 5 }, () =>
                sender.send(toHosts(activityId))
            );
            const results = await Promise.all(sent);
            expect(results.map((result) => result.ok)).toEqual([
                ...Array(LIMITS.messagesPerSecond).fill(true),
                ...Array(5).fill(false)
            ]);
            expect(await sender.send(toHosts(otherActivityId))).toEqual({ ok: true, receivers: 1 });
            expect(await otherSender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
            // neither joining again nor leaving and joining again resets the rate
            expect(await sender.join(activityId, 'member')).toMatchObject({ ok: true });
            expect(await sender.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
            sender.leave(activityId, 'member');
            expect(await sender.join(activityId, 'member')).toMatchObject({ ok: true });
            expect(await sender.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });

            await new Promise((resolve) => setTimeout(resolve, 1_100));
            expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
        });
    });

    describe('invalid messages', () => {
        it.each<[string, (activityId: string) => unknown]>([
            ['no publication', () => null],
            ['a missing activity id', () => ({ to: 'hosts', data: 'data' })],
            ['an unknown receiver', (activityId) => ({ activityId, to: 'everyone', data: 'data' })],
            ['userIds to hosts', (activityId) => ({ activityId, to: 'hosts', userIds: [], data: 'data' })],
            [
                'userIds that are not a list of strings',
                (activityId) => ({ activityId, to: 'members', userIds: [1] })
            ]
        ])('rejects %s and stays connected', async (_name, publicationFor) => {
            const { people, activityId } = await createScene();
            await joined(people.owner, activityId, ['host']);
            const sender = await joined(people.rwTeacher, activityId, ['member', 'host']);

            const publication = publicationFor(activityId) as never;
            expect(await sender.withAck.emitWithAck(IoClientEvent.LIVE_SEND, publication)).toEqual({
                ok: false,
                receivers: 0
            });
            expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
        });

        it('ignores a message without a callback', async () => {
            const { people, activityId } = await createScene();
            const host = await joined(people.owner, activityId, ['host']);
            const sender = await joined(people.groupRwStudent, activityId, ['member']);

            sender.socket.emit(IoClientEvent.LIVE_SEND, toHosts(activityId), undefined as never);
            await sender.flush();
            expect(await receivedBy(host)).toEqual([]);
        });

        it('rejects data that is nested too deeply to be relayed', async () => {
            const { people, activityId } = await createScene();
            await joined(people.owner, activityId, ['host']);
            const sender = await joined(people.groupRwStudent, activityId, ['member']);
            await sender.flush();

            // the client could not serialize it either, so write the packet by hand, with the acknowledgement id 99
            const depth = 100_000;
            const nested = '['.repeat(depth) + ']'.repeat(depth);
            const packets: unknown[] = [];
            sender.socket.io.engine.on('data', (packet) => packets.push(packet));
            sender.socket.io.engine.write(
                `299["LIVE_SEND",{"activityId":"${activityId}","to":"hosts","data":${nested}}]`
            );

            await vi.waitFor(() => expect(packets).toContain('399[{"ok":false,"receivers":0}]'));
            expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
        });
    });
});

describe('LIVE_HOSTS', () => {
    it('counts each join and leave of a host once, for members and hosts', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        const host = await joined(people.owner, activityId, ['host']);
        const otherHost = await joined(people.rwTeacher, activityId, ['host']);
        const count = (count: number) => ({ activityId, count });

        otherHost.leave(activityId, 'host');
        await otherHost.flush();
        const reloaded = await joined(people.rwTeacher, activityId, ['host']);
        reloaded.socket.disconnect();
        await vi.waitFor(() => expect(member.hosts).toHaveLength(5));
        // a change of access that keeps every host counts nothing
        await deleteUserPermission(people.admin, activityId, people.owner.id);
        await host.flush();

        expect(member.hosts).toEqual([count(1), count(2), count(1), count(2), count(1)]);
        expect(host.hosts).toEqual([count(1), count(2), count(1), count(2), count(1)]);
        expect(otherHost.hosts).toEqual([count(2)]);
    });

    it('counts a host that leaves by a loss of access', async () => {
        const { people, activityId } = await createScene();
        const member = await joined(people.groupRwStudent, activityId, ['member']);
        await joined(people.rwTeacher, activityId, ['host']);

        await deleteUserPermission(people.admin, activityId, people.rwTeacher.id);
        await member.flush();
        expect(member.hosts).toEqual([
            { activityId, count: 1 },
            { activityId, count: 0 }
        ]);
    });

    it('does not reach sockets that do not take part', async () => {
        const { people, activityId } = await createScene();
        const notJoined = server.connectAs(people.groupRwStudent.id);
        await notJoined.flush();

        await joined(people.owner, activityId, ['host']);
        await notJoined.flush();
        expect(notJoined.hosts).toEqual([]);
    });
});

describe('LIVE_LEAVE and disconnect', () => {
    it('ends only the role that is left', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'host']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'host']);

        client.leave(activityId, 'member');
        expect(await client.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: true, receivers: 1 });

        client.leave(activityId, 'host');
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toHosts(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it.each<['leave' | 'disconnect' | 'loss of access', LiveRole]>([
        ['leave', 'member'],
        ['leave', 'host'],
        ['disconnect', 'member'],
        ['disconnect', 'host'],
        ['loss of access', 'member'],
        ['loss of access', 'host']
    ])('does not join after a %s during the access check (%s)', async (cause, as) => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'host']);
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

        const toOwnRole = as === 'member' ? toMembers(activityId) : toHosts(activityId);
        expect(await probe.send(toOwnRole)).toEqual({ ok: true, receivers: 0 });
        expect(probe.hosts).toEqual([{ activityId, count: 1 }]);
    });
});

describe('Changed access of open sockets', () => {
    it('ends both roles of people who lose access', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'host']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'host']);

        await deleteUserPermission(people.admin, activityId, people.rwTeacher.id);

        expect(await client.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toHosts(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('keeps a member from RW to RO, who no longer sends, and ends the host role', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'host']);
        const client = await joined(people.rwTeacher, activityId, ['member', 'host']);

        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);

        expect(await client.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await client.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await probe.send(toHosts(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('keeps the owner as host from RW to RO', async () => {
        const { people, activityId } = await createScene();
        const host = await joined(people.owner, activityId, ['member', 'host']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        await setUserPermission(people.admin, activityId, people.owner.id, Access.RO_User);

        expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
        expect(await host.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
    });

    it('ends the role as member of an admin who keeps managing, and as host without own RW', async () => {
        const { people, activityId } = await createScene();
        const probe = await joined(people.owner, activityId, ['member', 'host']);
        const admin = await joined(people.adminRw, activityId, ['member', 'host']);

        await setUserPermission(people.admin, activityId, people.adminRw.id, Access.None_User);

        expect(await admin.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await probe.send(toMembers(activityId))).toEqual({ ok: true, receivers: 0 });
        expect(await probe.send(toHosts(activityId))).toEqual({ ok: true, receivers: 0 });
    });

    it('lets a member send from RO to RW without joining again', async () => {
        const { people, activityId } = await createScene();
        await joined(people.owner, activityId, ['host']);
        const client = await joined(people.rwTeacher, activityId, ['member']);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);
        expect(await client.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });

        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RW_User);
        expect(await client.send(toHosts(activityId))).toEqual({ ok: true, receivers: 1 });
    });

    it('does not let a socket that did not join as member send after gaining RW', async () => {
        const { people, activityId } = await createScene();
        await joined(people.owner, activityId, ['host']);
        const hostOnly = await joined(people.rwTeacher, activityId, ['host']);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RO_User);
        await setUserPermission(people.admin, activityId, people.rwTeacher.id, Access.RW_User);

        expect(await hostOnly.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
    });

    it.each<[string, Access, boolean]>([
        ['closes', Access.RO_User, false],
        ['keeps', Access.RW_User, true]
    ])('%s the host of the previous owner with own access %s after a transfer', async (_, access, keeps) => {
        const { people, activityId } = await createScene();
        await setUserPermission(people.admin, activityId, people.owner.id, access);
        await joined(people.owner, activityId, ['host']);
        const sender = await joined(people.groupRwStudent, activityId, ['member']);

        const res = await agentAs(people.owner.id)
            .put(`${API_URL}/activities/${activityId}`)
            .send({ ownerId: people.rwTeacher.id });
        expect(res.status).toBe(200);

        expect(await sender.send(toHosts(activityId))).toEqual({ ok: true, receivers: keeps ? 1 : 0 });
    });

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
        const host = await joined(people.owner, activityId, ['member', 'host']);
        const member = await joined(people.groupRwStudent, activityId, ['member']);

        const res = await agentAs(people.owner.id).delete(`${API_URL}/activities/${activityId}`);
        expect(res.status).toBe(200);

        expect(await member.send(toHosts(activityId))).toEqual({ ok: false, receivers: 0 });
        expect(await host.send(toMembers(activityId))).toEqual({ ok: false, receivers: 0 });
        // the member joined after the host
        expect(member.hosts).toEqual([{ activityId, count: 0 }]);
    });
});
