import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { MAX_MESSAGES_PER_SECOND } from '../../routes/event-handlers/publish.handler.js';
import { IoClientEvent } from '../../routes/socketEventTypes.js';
import { agentAs, API_URL, createTestStudentGroup, createTestUser } from './helpers.js';
import { SocketServer, startSocketServer, TestClient } from './socketServer.js';

const TOPIC = 'turtle-page';

let server: SocketServer;

beforeEach(async () => {
    server = await startSocketServer();
});

afterEach(async () => {
    await server.stop();
});

const setCanPresent = async (teacherId: string, groupId: string, canPresent: boolean) => {
    const response = await agentAs(teacherId)
        .put(`${API_URL}/studentGroups/${groupId}`)
        .send({ data: { canPresent } });
    expect(response.status).toBe(200);
};

/** a group that can present, with a teacher as admin and a student */
const createClass = async () => {
    const teacher = await createTestUser(Role.TEACHER);
    const student = await createTestUser(Role.STUDENT);
    const group = await createTestStudentGroup('class', [teacher.id], [student.id]);
    await setCanPresent(teacher.id, group.id, true);
    return { teacher, student, group };
};

/** a class whose teacher is subscribed to the topic */
const createSharedScreen = async () => {
    const { teacher, student, group } = await createClass();
    const screen = server.connectAs(teacher.id);
    expect(await screen.subscribe(TOPIC, [group.id])).toBe(true);
    return { teacher, student, group, screen, sender: server.connectAs(student.id) };
};

const receivedBy = async (client: TestClient) => {
    await client.flush();
    return client.messages;
};

/** lets the next permission check wait until `finish` is called */
const holdPermissionCheck = () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const count = vi
        .spyOn(prisma.studentGroup, 'count')
        .mockImplementationOnce((() => held.then(() => 1)) as unknown as typeof prisma.studentGroup.count);
    const started = () => vi.waitFor(() => expect(count).toHaveBeenCalled());
    return { finish, started };
};

describe('connection', () => {
    it('handles an event sent directly after connecting', async () => {
        const { teacher, group } = await createClass();

        // the client buffers the event and sends it as soon as it is connected
        const client = server.connectAs(teacher.id);
        expect(client.socket.connected).toBe(false);
        expect(await client.subscribe(TOPIC, [group.id])).toBe(true);
    });

    it('rejects an invalid token without reconnecting', async () => {
        const { socket } = server.connectAs(randomUUID());
        const onConnect = vi.fn();
        const onAttempt = vi.fn();
        socket.on('connect', onConnect);
        socket.io.on('reconnect_attempt', onAttempt);

        const error = await new Promise<Error>((resolve) => socket.on('connect_error', resolve));
        expect(error.message).toBe('Unauthorized');

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(socket.active).toBe(false);
        expect(onAttempt).not.toHaveBeenCalled();
        expect(onConnect).not.toHaveBeenCalled();
    });
});

describe('SUBSCRIBE_TOPIC', () => {
    it.each([Role.STUDENT, Role.TEACHER])('rejects a %s who is only a member of the group', async (role) => {
        const user = await createTestUser(role);
        const group = await createTestStudentGroup('class', [], [user.id]);

        expect(await server.connectAs(user.id).subscribe(TOPIC, [group.id])).toBe(false);
    });

    it('rejects students who are an admin of the group', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [student.id], []);

        expect(await server.connectAs(student.id).subscribe(TOPIC, [group.id])).toBe(false);
    });

    it('rejects teachers who do not administrate every group', async () => {
        const { teacher, group } = await createClass();
        const otherGroup = await createTestStudentGroup('other class', [], []);

        const client = server.connectAs(teacher.id);
        expect(await client.subscribe(TOPIC, [group.id, otherGroup.id])).toBe(false);
    });

    it('lets admins subscribe as a member, but not without membership', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const { teacher, student, group: otherGroup } = await createClass();
        const group = await createTestStudentGroup('class', [teacher.id], [admin.id, student.id]);
        await setCanPresent(teacher.id, group.id, true);

        const client = server.connectAs(admin.id);
        expect(await client.subscribe(TOPIC, [otherGroup.id])).toBe(false);
        expect(await client.subscribe(TOPIC, [group.id])).toBe(true);
        expect(await server.connectAs(student.id).publish(TOPIC)).toBe(1);
    });

    it('rejects an empty list of groups', async () => {
        const teacher = await createTestUser(Role.TEACHER);

        expect(await server.connectAs(teacher.id).subscribe(TOPIC, [])).toBe(false);
    });

    it('accepts a group that is listed twice', async () => {
        const { teacher, group } = await createClass();

        expect(await server.connectAs(teacher.id).subscribe(TOPIC, [group.id, group.id])).toBe(true);
    });

    it.each([
        ['no subscription', null],
        ['groups that are not a list', { topic: TOPIC, groupIds: 'group' }],
        ['group ids that are not strings', { topic: TOPIC, groupIds: [{ not: 'x' }] }],
        ['a missing topic', { groupIds: [randomUUID()] }],
        ['an empty topic', { topic: '', groupIds: [randomUUID()] }],
        ['a too long topic', { topic: 'x'.repeat(101), groupIds: [randomUUID()] }]
    ])('rejects %s', async (_name, subscription) => {
        const teacher = await createTestUser(Role.TEACHER);
        // every group would be allowed: only the validation rejects
        vi.spyOn(prisma.studentGroup, 'count').mockResolvedValue(1);

        const { socket } = server.connectAs(teacher.id);
        const subscribed = await socket
            .timeout(5_000)
            .emitWithAck(IoClientEvent.SUBSCRIBE_TOPIC, subscription as never);
        expect(subscribed).toBe(false);
    });

    it('acknowledges false when the query fails', async () => {
        const { teacher, group } = await createClass();
        vi.spyOn(prisma.studentGroup, 'count').mockRejectedValueOnce(new Error('db down'));

        expect(await server.connectAs(teacher.id).subscribe(TOPIC, [group.id])).toBe(false);
    });

    it('replaces the groups of an earlier subscription', async () => {
        const { teacher, screen, sender } = await createSharedScreen();
        const otherGroup = await createTestStudentGroup('other class', [teacher.id], []);

        expect(await screen.subscribe(TOPIC, [otherGroup.id])).toBe(true);
        expect(await sender.publish(TOPIC)).toBe(0);
    });

    it('keeps the earlier subscription when a later one is rejected', async () => {
        const { screen, sender } = await createSharedScreen();

        expect(await screen.subscribe(TOPIC, [randomUUID()])).toBe(false);
        expect(await sender.publish(TOPIC)).toBe(1);
    });

    it('lets the later of two overlapping subscriptions win', async () => {
        const { teacher, student, group } = await createClass();
        const otherGroup = await createTestStudentGroup('other class', [teacher.id], []);
        const screen = server.connectAs(teacher.id);

        const check = holdPermissionCheck();
        const superseded = screen.subscribe(TOPIC, [otherGroup.id]);
        await check.started();
        expect(await screen.subscribe(TOPIC, [group.id])).toBe(true);
        check.finish();

        expect(await superseded).toBe(false);
        expect(await server.connectAs(student.id).publish(TOPIC)).toBe(1);
    });
});

describe('UNSUBSCRIBE_TOPIC and disconnect', () => {
    it('stops the messages of the topic only', async () => {
        const { group, screen, sender } = await createSharedScreen();
        await screen.subscribe('other-topic', [group.id]);

        screen.unsubscribe('unknown-topic');
        screen.unsubscribe(TOPIC);
        await screen.flush();

        expect(await sender.publish(TOPIC)).toBe(0);
        expect(await sender.publish('other-topic')).toBe(1);
    });

    it('cancels a subscription whose permission check is running', async () => {
        const { teacher, student, group } = await createClass();
        const screen = server.connectAs(teacher.id);

        const check = holdPermissionCheck();
        const cancelled = screen.subscribe(TOPIC, [group.id]);
        await check.started();
        screen.unsubscribe(TOPIC);
        await screen.flush();
        check.finish();

        expect(await cancelled).toBe(false);
        expect(await server.connectAs(student.id).publish(TOPIC)).toBe(0);
    });

    it('stops all messages after a disconnect', async () => {
        const { screen, sender } = await createSharedScreen();
        await sender.flush();

        screen.socket.disconnect();
        await vi.waitFor(() => expect(server.io.sockets.sockets.size).toBe(1));

        expect(await sender.publish(TOPIC)).toBe(0);
    });

    it('does not subscribe when the socket disconnects during the permission check', async () => {
        const { teacher, student, group } = await createClass();
        const screen = server.connectAs(teacher.id);
        const sender = server.connectAs(student.id);
        await sender.flush();

        const check = holdPermissionCheck();
        screen.subscribe(TOPIC, [group.id]).catch(() => {});
        await check.started();
        screen.socket.disconnect();
        await vi.waitFor(() => expect(server.io.sockets.sockets.size).toBe(1));
        check.finish();

        expect(await sender.publish(TOPIC)).toBe(0);
    });
});

describe('PUBLISH', () => {
    it('relays the message of a student to the subscribed teacher', async () => {
        const { student, screen, sender } = await createSharedScreen();

        expect(await sender.publish(TOPIC, { forward: 10 })).toBe(1);
        expect(await receivedBy(screen)).toEqual([
            { topic: TOPIC, userId: student.id, data: { forward: 10 } }
        ]);
    });

    it('relays messages in the order they were sent', async () => {
        const { screen, sender } = await createSharedScreen();

        await Promise.all([1, 2, 3, 4, 5].map((step) => sender.publish(TOPIC, step)));
        expect((await receivedBy(screen)).map((message) => message.data)).toEqual([1, 2, 3, 4, 5]);
    });

    it('ignores a userId in the payload', async () => {
        const { teacher, student, screen, sender } = await createSharedScreen();

        const publication = { topic: TOPIC, data: 'data', userId: teacher.id };
        await sender.socket.timeout(5_000).emitWithAck(IoClientEvent.PUBLISH, publication);
        expect(await receivedBy(screen)).toEqual([{ topic: TOPIC, userId: student.id, data: 'data' }]);
    });

    it('does not reach other students or subscribers of other topics', async () => {
        const { teacher, student, group } = await createClass();
        const classmate = await createTestUser(Role.STUDENT);
        await agentAs(teacher.id).post(`${API_URL}/studentGroups/${group.id}/members/${classmate.id}`);
        const otherScreen = server.connectAs(teacher.id);
        const classmateClient = server.connectAs(classmate.id);
        await otherScreen.subscribe('other-topic', [group.id]);
        await classmateClient.subscribe(TOPIC, [group.id]);

        expect(await server.connectAs(student.id).publish(TOPIC)).toBe(0);
        expect(await receivedBy(otherScreen)).toEqual([]);
        expect(await receivedBy(classmateClient)).toEqual([]);
    });

    it('does not reach subscribers of groups the student is not in', async () => {
        const { screen } = await createSharedScreen();
        const { student: outsider } = await createClass();

        expect(await server.connectAs(outsider.id).publish(TOPIC)).toBe(0);
        expect(await receivedBy(screen)).toEqual([]);
    });

    it('relays only while the group can present', async () => {
        const { teacher, group, screen, sender } = await createSharedScreen();

        await setCanPresent(teacher.id, group.id, false);
        expect(await sender.publish(TOPIC)).toBe(0);
        expect(await receivedBy(screen)).toEqual([]);

        await setCanPresent(teacher.id, group.id, true);
        expect(await sender.publish(TOPIC)).toBe(1);
    });

    it('reaches a subscriber once when several groups match', async () => {
        const { teacher, student, group } = await createClass();
        const secondGroup = await createTestStudentGroup('second class', [teacher.id], [student.id]);
        await setCanPresent(teacher.id, secondGroup.id, true);
        const screen = server.connectAs(teacher.id);
        await screen.subscribe(TOPIC, [group.id, secondGroup.id]);

        expect(await server.connectAs(student.id).publish(TOPIC)).toBe(1);
        expect(await receivedBy(screen)).toHaveLength(1);
    });

    it('reaches other sockets of the sender, but not the sending one', async () => {
        const { teacher, group, screen } = await createSharedScreen();
        const secondScreen = server.connectAs(teacher.id);
        await secondScreen.subscribe(TOPIC, [group.id]);

        expect(await screen.publish(TOPIC)).toBe(1);
        expect(await receivedBy(screen)).toEqual([]);
        expect(await receivedBy(secondScreen)).toHaveLength(1);
    });

    describe('after a change of the group', () => {
        const createCoTeacher = async (teacherId: string, groupId: string) => {
            const coTeacher = await createTestUser(Role.TEACHER);
            const userUrl = `${API_URL}/studentGroups/${groupId}/members/${coTeacher.id}`;
            await agentAs(teacherId).post(userUrl);
            const setAdmin = (isAdmin: boolean) =>
                agentAs(teacherId)
                    .post(`${API_URL}/studentGroups/${groupId}/admins/${coTeacher.id}`)
                    .send({ isAdmin });
            return { coTeacher, userUrl, setAdmin };
        };

        it('reaches a teacher only while they are an admin of the group', async () => {
            const { teacher, student, group } = await createClass();
            const { coTeacher, setAdmin } = await createCoTeacher(teacher.id, group.id);
            const sender = server.connectAs(student.id);
            const screen = server.connectAs(coTeacher.id);

            await setAdmin(true);
            expect(await screen.subscribe(TOPIC, [group.id])).toBe(true);
            expect(await sender.publish(TOPIC)).toBe(1);

            await setAdmin(false);
            expect(await sender.publish(TOPIC)).toBe(0);
        });

        it('does not reach a teacher who was removed from the group', async () => {
            const { teacher, student, group } = await createClass();
            const { coTeacher, userUrl, setAdmin } = await createCoTeacher(teacher.id, group.id);
            const sender = server.connectAs(student.id);
            await setAdmin(true);
            await server.connectAs(coTeacher.id).subscribe(TOPIC, [group.id]);
            expect(await sender.publish(TOPIC)).toBe(1);

            await agentAs(teacher.id).delete(userUrl);
            expect(await sender.publish(TOPIC)).toBe(0);
        });

        it('does not relay messages of a student who was removed from the group', async () => {
            const { teacher, student, group, sender } = await createSharedScreen();

            await agentAs(teacher.id).delete(`${API_URL}/studentGroups/${group.id}/members/${student.id}`);
            expect(await sender.publish(TOPIC)).toBe(0);
        });
    });

    describe('limits', () => {
        it('rejects messages larger than 256 KB and stays connected', async () => {
            const { screen, sender } = await createSharedScreen();

            expect(await sender.publish(TOPIC, 'x'.repeat(257 * 1024))).toBe(0);
            // counts bytes, not characters
            expect(await sender.publish(TOPIC, 'ä'.repeat(200 * 1024))).toBe(0);
            expect(await receivedBy(screen)).toEqual([]);

            expect(await sender.publish(TOPIC, 'x'.repeat(255 * 1024))).toBe(1);
        });

        it(`rejects more than ${MAX_MESSAGES_PER_SECOND} messages per second and socket, and stays connected`, async () => {
            const { sender, student } = await createSharedScreen();
            const otherSender = server.connectAs(student.id);

            const sent = Array.from({ length: MAX_MESSAGES_PER_SECOND + 5 }, () => sender.publish(TOPIC));
            const receivers = await Promise.all(sent);
            expect(receivers).toEqual([...Array(MAX_MESSAGES_PER_SECOND).fill(1), ...Array(5).fill(0)]);
            expect(await otherSender.publish(TOPIC)).toBe(1);

            await new Promise((resolve) => setTimeout(resolve, 1_100));
            expect(await sender.publish(TOPIC)).toBe(1);
        });

        it.each([
            ['no publication', null],
            ['a missing topic', { data: 'data' }],
            ['a topic that is not a string', { topic: 1, data: 'data' }],
            ['an empty topic', { topic: '', data: 'data' }],
            ['a too long topic', { topic: 'x'.repeat(101), data: 'data' }]
        ])('rejects %s and stays connected', async (_name, publication) => {
            const { sender } = await createSharedScreen();

            const receivers = await sender.socket
                .timeout(5_000)
                .emitWithAck(IoClientEvent.PUBLISH, publication as never);
            expect(receivers).toBe(0);
            expect(await sender.publish(TOPIC)).toBe(1);
        });

        it('ignores a message without a callback', async () => {
            const { screen, sender } = await createSharedScreen();

            sender.socket.emit(IoClientEvent.PUBLISH, { topic: TOPIC, data: 'data' }, undefined as never);
            await sender.flush();
            expect(await receivedBy(screen)).toEqual([]);
        });

        it('rejects data that is nested too deeply to be relayed', async () => {
            const { sender } = await createSharedScreen();
            await sender.flush();

            // the client could not serialize it either, so write the packet by hand, with the acknowledgement id 99
            const depth = 100_000;
            const nested = '['.repeat(depth) + ']'.repeat(depth);
            const packets: unknown[] = [];
            sender.socket.io.engine.on('data', (packet) => packets.push(packet));
            sender.socket.io.engine.write(`299["PUBLISH",{"topic":"${TOPIC}","data":${nested}}]`);

            await vi.waitFor(() => expect(packets).toContain('399[0]'));
            expect(await sender.publish(TOPIC)).toBe(1);
        });
    });
});
