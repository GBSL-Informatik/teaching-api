import http from 'http';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { IoEvent, type Notification, RecordType } from '../../routes/socketEventTypes.js';

type Addressed = { rooms: string | string[]; action: string };

const { addressed } = vi.hoisted(() => ({ addressed: [] as Addressed[] }));

// records which rooms each call addresses: an empty list of rooms would reach every socket
vi.mock('socket.io', () => ({
    Server: class {
        use() {}
        on() {}
        of() {
            return { adapter: { on() {} } };
        }
        in(rooms: string | string[]) {
            return {
                socketsJoin: (room: string) => addressed.push({ rooms, action: `join ${room}` }),
                socketsLeave: (room: string) => addressed.push({ rooms, action: `leave ${room}` })
            };
        }
        except() {
            return {
                to: (rooms: string | string[]) => ({
                    emit: (event: string) => addressed.push({ rooms, action: `emit ${event}` })
                })
            };
        }
    }
}));

// setup.ts mocks this module for all other tests
const { initialize, joinRoom, leaveRoom, notify } =
    await vi.importActual<typeof import('../../socketIoServer.js')>('../../socketIoServer.js');

const deleted = (to: string[]): Notification => ({
    event: IoEvent.DELETED_RECORD,
    message: { type: RecordType.Activity, id: 'activity' },
    to: to
});

beforeAll(() => {
    initialize(http.createServer());
});

describe('Socket server with an empty list of rooms', () => {
    it.each([
        { call: 'notify', send: (to: string[]) => notify(deleted(to)), action: 'emit DELETED_RECORD' },
        { call: 'joinRoom', send: (from: string[]) => joinRoom(from, 'room'), action: 'join room' },
        { call: 'leaveRoom', send: (from: string[]) => leaveRoom(from, 'room'), action: 'leave room' }
    ])('$call addresses only the given rooms, and no socket for none', ({ send, action }) => {
        addressed.length = 0;

        send(['alice']);
        send([]);

        expect(addressed).toEqual([{ rooms: ['alice'], action: action }]);
    });
});
