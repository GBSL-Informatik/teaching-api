import { randomUUID } from 'crypto';
import type { DefaultEventsMap, Socket } from 'socket.io';
import request from 'supertest';
import { vi } from 'vitest';
import app from '../../app.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    ServerToClientEvents,
    StreamedDynamicDocument
} from '../../routes/socketEventTypes.js';

export const API_URL = '/api/v1';

/**
 * Builds a supertest agent that authenticates as the given user by setting the
 * `x-test-user-id` header, which is picked up by the mocked auth session in ./setup.ts.
 */
export const agentAs = (userId: string) => {
    const withHeader = (req: request.Test) => req.set('x-test-user-id', userId);
    return {
        get: (url: string) => withHeader(request(app).get(url)),
        post: (url: string) => withHeader(request(app).post(url)),
        put: (url: string) => withHeader(request(app).put(url)),
        delete: (url: string) => withHeader(request(app).delete(url))
    };
};

type StreamListener = (payload: StreamedDynamicDocument) => void;
type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

/**
 * Stands in for a socket.io socket, since socket.io is not started in the tests. Pass `socket` to a
 * handler factory, then inspect the mocks and send STREAM_UPDATEs with `streamUpdate`.
 */
export const createFakeSocket = () => {
    const id = randomUUID();
    const streamListeners = new Set<StreamListener>();
    const emit = vi.fn();
    const except = vi.fn((_socketId: string) => ({ emit }));
    const rooms = new Set<string>([id]);
    const mocks = {
        join: vi.fn((room: string | string[]) => [room].flat().forEach((r) => rooms.add(r))),
        leave: vi.fn((room: string) => rooms.delete(room)),
        to: vi.fn((_rooms: string | string[]) => ({ except })),
        except,
        emit
    };
    const socket = {
        id,
        rooms,
        ...mocks,
        on: (event: string, listener: StreamListener) => {
            if (event === IoClientEvent.STREAM_UPDATE) {
                streamListeners.add(listener);
            }
        },
        off: (event: string, listener: StreamListener) => {
            if (event === IoClientEvent.STREAM_UPDATE) {
                streamListeners.delete(listener);
            }
        }
    };
    const streamUpdate = (roomId: string) => {
        streamListeners.forEach((listener) => listener({ id: randomUUID(), data: {}, roomId }));
    };
    /** sends a payload that a client may send, whatever its type */
    const streamAnything = (payload: unknown) => {
        streamListeners.forEach((listener) => (listener as (payload: unknown) => void)(payload));
    };
    return { id, socket: socket as unknown as SocketType, ...mocks, streamUpdate, streamAnything };
};

/**
 * Calls a socket event handler with arguments of any type, as a client may send them.
 * Returns what the handler returns, a promise for async handlers.
 */
export const sendAnything = <Args extends unknown[]>(
    handler: (...args: Args) => void,
    ...args: unknown[]
) => {
    return (handler as unknown as (...args: unknown[]) => unknown)(...args);
};

export type FakeSocket = ReturnType<typeof createFakeSocket>;

export const createTestUser = async (role: Role = Role.STUDENT) => {
    const id = randomUUID();
    return prisma.user.create({
        data: {
            id,
            email: `${id}@test.gbsl.ch`,
            firstName: 'Test',
            lastName: 'User',
            name: 'Test User',
            role
        }
    });
};

export const createTestStudentGroup = async (name: string, adminIds: string[], userIds: string[]) => {
    const id = randomUUID();
    return prisma.studentGroup.create({
        data: {
            id,
            name,
            users: {
                createMany: {
                    data: [
                        ...adminIds.map((userId) => ({ userId, isAdmin: true })),
                        ...userIds.map((userId) => ({ userId, isAdmin: false }))
                    ]
                }
            }
        }
    });
};

export const resetDatabase = async () => {
    await prisma.$executeRawUnsafe(`
        DO $reset$
        DECLARE
            tables text;
        BEGIN
            SELECT string_agg(
                format('TRUNCATE TABLE %I.%I RESTART IDENTITY CASCADE', schemaname, tablename),
                '; '
            )
            INTO tables
            FROM pg_tables
            WHERE schemaname = 'public'
              AND tablename <> '_prisma_migrations';

            IF tables IS NOT NULL THEN
                EXECUTE tables;
            END IF;
        END
        $reset$;
    `);
};
