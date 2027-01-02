import type { DefaultEventsMap, Namespace, Server, Socket } from 'socket.io';
import type { User } from '../../prisma/generated/client.js';
import type { ClientToServerEvents, IoClientEvent, ServerToClientEvents } from './socketEventTypes.js';

/** What the server keeps on each socket, set by the authentication middleware in `socketEvents.ts` */
export interface SocketData {
    user: User;
}

export type IoServer = Server<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>;
export type IoSocket = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>;
export type IoNamespace = Namespace<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>;

/** Creates the handler of a client event for a connected socket and its user */
export type SocketHandler<E extends IoClientEvent> = (
    user: User,
    socket: IoSocket
) => ClientToServerEvents[E];
