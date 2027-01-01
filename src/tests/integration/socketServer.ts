import http from 'http';
import type { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { vi } from 'vitest';
import { updateLiveRolesIn } from '../../routes/liveChannel.js';
import EventRouter from '../../routes/socketEvents.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    IoEvent,
    LiveMessage,
    LivePublication,
    LiveRole,
    LiveScreens,
    ServerToClientEvents
} from '../../routes/socketEventTypes.js';
import type { IoServer } from '../../routes/socketTypes.js';
import { updateLiveRoles } from '../../socketIoServer.js';

const ACK_TIMEOUT_MS = 5_000;

/**
 * Starts a real socket.io server with the handlers of the api, for tests that depend on the connection
 * itself. Use `createFakeSocket` in ./helpers.ts to test a single handler.
 */
export const startSocketServer = async () => {
    const httpServer = http.createServer();
    const io: IoServer = new Server(httpServer);
    EventRouter(io);
    // ./setup.ts mocks the socket server of the api: access changes of REST requests reach this one
    vi.mocked(updateLiveRoles).mockImplementation((activityId, accessOf) =>
        updateLiveRolesIn(io, activityId, accessOf)
    );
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
        const messages: LiveMessage[] = [];
        const screens: LiveScreens[] = [];
        socket.on(IoEvent.LIVE_MESSAGE, (message) => messages.push(message));
        socket.on(IoEvent.LIVE_SCREENS, (message) => screens.push(message));
        /** emits with a timeout, so a missing acknowledgement fails the test instead of hanging */
        const withAck = socket.timeout(ACK_TIMEOUT_MS);

        return {
            socket,
            withAck,
            /** the LIVE_MESSAGEs and LIVE_SCREENS received so far */
            messages,
            screens,
            join: (activityId: string, as: LiveRole) =>
                withAck.emitWithAck(IoClientEvent.LIVE_JOIN, { activityId, as }),
            leave: (activityId: string, as: LiveRole) =>
                socket.emit(IoClientEvent.LIVE_LEAVE, { activityId, as }),
            send: (publication: LivePublication) => withAck.emitWithAck(IoClientEvent.LIVE_SEND, publication),
            /** events are handled in order: once acknowledged, all earlier events were sent and received */
            flush: () => withAck.emitWithAck(IoClientEvent.LIVE_SEND, null as never)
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
