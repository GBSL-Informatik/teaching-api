import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import asApiRecord from '../../helpers/StudentGroup.asApiRecord.js';
import DocumentRoot from '../../models/DocumentRoot.js';
import { StreamableGroupUserCacheStore } from '../../models/StudentGroup.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onStreamUpdate, { startDynamicRoomStream } from '../../routes/event-handlers/streamUpdate.handler.js';
import { agentAs, API_URL, createFakeSocket, createTestUser, sendAnything } from './helpers.js';

/** a group whose members may stream to it, with the student as its only member */
const createStreamableGroup = async (id: string) => {
    const student = await createTestUser(Role.STUDENT);
    const group = await prisma.studentGroup.create({
        data: { id, name: 'class', canPresent: true, users: { create: { userId: student.id } } },
        include: { users: { select: { userId: true, isAdmin: true } } }
    });
    StreamableGroupUserCacheStore.setStreamableGroupUsers(asApiRecord(group));
    return student;
};

const deeplyNested = () => {
    let data = {};
    for (let i = 0; i < 100_000; i++) {
        data = { child: data };
    }
    return data;
};

/** socket.io encodes a packet synchronously in `emit`, which exceeds the call stack for deeply nested data */
const serializeLikeSocketIo = (...args: unknown[]) => JSON.stringify(args);

// a missing or wrong room id is already dropped as an unknown room
const malformedPayloads = (roomId: string) => [
    { case: 'no payload', payload: null },
    { case: 'no document id', payload: { data: {}, roomId } }
];

describe('STREAM_UPDATE to a group', () => {
    // the database is reset after each test, so each test creates the group anew
    const groupId = randomUUID();

    it.each(malformedPayloads(groupId))('ignores $case', async ({ payload }) => {
        const student = await createStreamableGroup(groupId);
        const fake = createFakeSocket();

        sendAnything(onStreamUpdate(student, fake.socket), payload);
        expect(fake.emit).not.toHaveBeenCalled();
    });

    // the dynamic room listener relays through the same function
    it('drops deeply nested data instead of exceeding the call stack', async () => {
        const student = await createStreamableGroup(groupId);
        const fake = createFakeSocket();
        fake.emit.mockImplementation(serializeLikeSocketIo);

        onStreamUpdate(student, fake.socket)({ id: randomUUID(), data: deeplyNested(), roomId: groupId });
        expect(fake.emit).not.toHaveReturned();
    });
});

describe('STREAM_UPDATE to a dynamic room', () => {
    const roomId = randomUUID();

    it.each(malformedPayloads(roomId))('ignores $case', ({ payload }) => {
        const fake = createFakeSocket();
        startDynamicRoomStream(fake.socket, roomId, true);

        fake.streamAnything(payload);
        expect(fake.emit).not.toHaveBeenCalled();
    });
});

describe('STREAM_UPDATE after deleting a group', () => {
    // the database deletes the subgroups with their parent, the cache must follow
    it('does not relay to a subgroup deleted with its parent', async () => {
        const subgroupId = randomUUID();
        const student = await createStreamableGroup(subgroupId);
        const teacher = await createTestUser(Role.TEACHER);
        const parent = await prisma.studentGroup.create({
            data: { name: 'parent', users: { create: { userId: teacher.id, isAdmin: true } } }
        });
        await prisma.studentGroup.update({ where: { id: subgroupId }, data: { parentId: parent.id } });
        const fake = createFakeSocket();

        await agentAs(teacher.id).delete(`${API_URL}/studentGroups/${parent.id}`).expect(200);

        onStreamUpdate(student, fake.socket)({ id: randomUUID(), data: {}, roomId: subgroupId });
        expect(fake.emit).not.toHaveBeenCalled();
    });
});

describe('STREAM_UPDATE after a change of the group whose activities could not be compared', () => {
    // the change is stored already, although the request fails
    it.each([
        { case: 'a removed student', pathOf: (studentId: string) => `/members/${studentId}` },
        { case: 'a student of a deleted group', pathOf: () => '' }
    ])('does not relay from $case', async ({ pathOf }) => {
        const groupId = randomUUID();
        const student = await createStreamableGroup(groupId);
        const admin = await createTestUser(Role.ADMIN);
        const fake = createFakeSocket();
        vi.spyOn(DocumentRoot, '_activityChangesSince').mockRejectedValueOnce(new Error('db down'));

        await agentAs(admin.id)
            .delete(`${API_URL}/studentGroups/${groupId}${pathOf(student.id)}`)
            .expect(500);

        onStreamUpdate(student, fake.socket)({ id: randomUUID(), data: {}, roomId: groupId });
        expect(fake.emit).not.toHaveBeenCalled();
    });
});
