import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auth } from '../../auth.js';
import { Role } from '../../models/User.js';
import { streamRoomOf } from '../../routes/event-handlers/streamUpdate.handler.js';
import { liveRoomOf, senderRoomOf } from '../../routes/liveChannel.js';
import { roomSizes } from '../../routes/socketEvents.js';
import { IoClientEvent } from '../../routes/socketEventTypes.js';
import { createTestStudentGroup, createTestUser } from './helpers.js';
import { SocketServer, startSocketServer } from './socketServer.js';

describe('Connected clients for admins', () => {
    it('lists the rooms with their sizes, without the stream and live rooms', () => {
        const rooms = new Map([
            ['activity', new Set(['socket-a', 'socket-b'])],
            [streamRoomOf('activity'), new Set(['socket-a'])],
            ...(['member', 'screen'] as const).map(
                (role) => [liveRoomOf('activity', role), new Set(['socket-a'])] as const
            ),
            [senderRoomOf('activity'), new Set(['socket-a'])]
        ]);

        expect(roomSizes(rooms)).toEqual([['activity', 2]]);
    });
});

describe('Connecting', () => {
    let server: SocketServer;

    beforeEach(async () => {
        server = await startSocketServer();
    });

    afterEach(async () => {
        await server.stop();
    });

    it('handles an event sent directly after connecting', async () => {
        const student = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [student.id]);

        // a slow token check: the event arrives while the server still authenticates the socket
        const verify = auth.api.verifyOneTimeToken;
        vi.spyOn(auth.api, 'verifyOneTimeToken').mockImplementationOnce(async (...args) => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return verify(...args);
        });

        // the client buffers the event and sends it as soon as it is connected
        const client = server.connectAs(student.id);
        expect(client.socket.connected).toBe(false);
        expect(await client.withAck.emitWithAck(IoClientEvent.JOIN_ROOM, group.id)).toBe(true);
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
