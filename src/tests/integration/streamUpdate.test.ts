import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';
import asApiRecord from '../../helpers/StudentGroup.asApiRecord.js';
import { StreamableGroupUserCacheStore } from '../../models/StudentGroup.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import onStreamUpdate, { startDynamicRoomStream } from '../../routes/event-handlers/streamUpdate.handler.js';
import { createFakeSocket, createTestUser, sendAnything } from './helpers.js';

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

    it('drops deeply nested data instead of exceeding the call stack', () => {
        const fake = createFakeSocket();
        fake.emit.mockImplementation(serializeLikeSocketIo);
        startDynamicRoomStream(fake.socket, roomId, true);

        fake.streamAnything({ id: randomUUID(), data: deeplyNested(), roomId });
        expect(fake.emit).not.toHaveReturned();
    });
});
