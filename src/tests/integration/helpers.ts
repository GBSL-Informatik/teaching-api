import { randomUUID } from 'crypto';
import request from 'supertest';
import { vi } from 'vitest';
import app from '../../app.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { StreamedDynamicDocument } from '../../routes/socketEventTypes.js';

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

/**
 * Stands in for a socket.io socket, since socket.io is not started in the tests. Pass `socket` to a
 * handler factory and inspect joined rooms, STREAM_UPDATE listeners and relayed events (`emit`).
 */
export const createFakeSocket = () => {
    const listeners = new Set<StreamListener>();
    const emit = vi.fn();
    const socket = {
        id: randomUUID(),
        join: vi.fn(),
        leave: vi.fn(),
        on: vi.fn((_event: string, listener: StreamListener) => listeners.add(listener)),
        off: vi.fn((_event: string, listener: StreamListener) => listeners.delete(listener)),
        to: () => ({ except: () => ({ emit }) })
    };
    const streamUpdate = (roomId: string) => {
        listeners.forEach((listener) => listener({ id: randomUUID(), data: {}, roomId }));
    };
    return { socket, emit, streamUpdate };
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
