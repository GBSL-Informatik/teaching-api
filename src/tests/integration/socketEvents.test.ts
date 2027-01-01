import { describe, expect, it } from 'vitest';
import { streamRoomOf } from '../../routes/event-handlers/streamUpdate.handler.js';
import { roomSizes } from '../../routes/socketEvents.js';

describe('Connected clients for admins', () => {
    it('lists the rooms with their sizes, without the stream rooms', () => {
        const rooms = new Map([
            ['activity', new Set(['socket-a', 'socket-b'])],
            [streamRoomOf('activity'), new Set(['socket-a'])]
        ]);

        expect(roomSizes(rooms)).toEqual([['activity', 2]]);
    });
});
