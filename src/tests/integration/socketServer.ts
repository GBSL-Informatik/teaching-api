import http from 'http';
import type { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import EventRouter from '../../routes/socketEvents.js';
import { ClientToServerEvents, ServerToClientEvents } from '../../routes/socketEventTypes.js';
import type { IoServer } from '../../routes/socketTypes.js';

const ACK_TIMEOUT_MS = 5_000;

/**
 * Starts a real socket.io server with the handlers of the api, for tests that depend on the connection
 * itself. Use `createFakeSocket` in ./helpers.ts to test a single handler.
 */
export const startSocketServer = async () => {
    const httpServer = http.createServer();
    const io: IoServer = new Server(httpServer);
    EventRouter(io);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
    const clients: ClientSocket[] = [];

    /** returns a client that is still connecting, the mocked auth in ./setup.ts accepts a user id as token */
    const connectAs = (token: string) => {
        const socket: ClientSocket<ServerToClientEvents, ClientToServerEvents> = createClient(url, {
            auth: { token },
            transports: ['websocket'],
            forceNew: true,
            reconnectionDelay: 10
        });
        clients.push(socket);

        return {
            socket,
            /** emits with a timeout, so a missing acknowledgement fails the test instead of hanging */
            withAck: socket.timeout(ACK_TIMEOUT_MS)
        };
    };

    const stop = async () => {
        clients.forEach((client) => client.disconnect());
        await io.close();
    };

    return { io, connectAs, stop };
};

export type SocketServer = Awaited<ReturnType<typeof startSocketServer>>;
export type TestClient = ReturnType<SocketServer['connectAs']>;
