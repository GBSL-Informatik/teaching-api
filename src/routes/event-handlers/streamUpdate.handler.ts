import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import { StreamableGroupUserCacheStore } from '../../models/StudentGroup.js';
import Logger from '../../utils/logger.js';
import {
    ChangedDocument,
    ClientToServerEvents,
    IoClientEvent,
    IoEvent,
    ServerToClientEvents
} from '../socketEventTypes.js';

const onStreamUpdate: (
    user: User,
    socket: Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>
) => ClientToServerEvents[IoClientEvent.STREAM_UPDATE] = (user, socket) => (payload) => {
    if (!StreamableGroupUserCacheStore.get(payload.roomId)?.has(user.id)) {
        return;
    }
    const pkg: ChangedDocument = {
        data: payload.data,
        id: payload.id,
        updatedAt: new Date().toISOString() as unknown as Date
    };
    if (payload.meta) {
        pkg.meta = payload.meta;
    }

    Logger.debug(
        `[${pkg.updatedAt}] ${user.name} (${user.id}) @ room ${payload.roomId} -> ${JSON.stringify(pkg)}`
    );

    socket.to(payload.roomId).except(socket.id).emit(IoEvent.CHANGED_DOCUMENT, pkg);
};

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;
type StreamListener = ClientToServerEvents[IoClientEvent.STREAM_UPDATE];

/**
 * Sockets in this socket room may stream to the room `roomId`. Removing them from it stops their stream
 * while they keep receiving, e.g. when a member's write access is withdrawn (#80).
 */
const STREAM_ROOM_SUFFIX = ':stream';
export const streamRoomOf = (roomId: string) => `${roomId}${STREAM_ROOM_SUFFIX}`;
export const isStreamRoom = (room: string) => room.endsWith(STREAM_ROOM_SUFFIX);

const dynamicRoomStreams = new WeakMap<SocketType, Map<string, StreamListener>>();

/**
 * Relays STREAM_UPDATEs of the socket to a dynamic room (e.g. a text message room) where no
 * shared student group is available. Joining the room again keeps the single listener.
 */
export const startDynamicRoomStream = (socket: SocketType, roomId: string) => {
    const streams = dynamicRoomStreams.get(socket) ?? new Map<string, StreamListener>();
    dynamicRoomStreams.set(socket, streams);
    socket.join(streamRoomOf(roomId));
    if (streams.has(roomId)) {
        return;
    }
    const listener = onStreamDynamicRoomUpdate(roomId, socket);
    streams.set(roomId, listener);
    socket.on(IoClientEvent.STREAM_UPDATE, listener);
};

export const stopDynamicRoomStream = (socket: SocketType, roomId: string) => {
    const streams = dynamicRoomStreams.get(socket);
    const listener = streams?.get(roomId);
    socket.leave(streamRoomOf(roomId));
    if (!streams || !listener) {
        return;
    }
    streams.delete(roomId);
    socket.off(IoClientEvent.STREAM_UPDATE, listener);
};

const onStreamDynamicRoomUpdate: (roomId: string, socket: SocketType) => StreamListener =
    (roomId, socket) => (payload) => {
        if (roomId !== payload.roomId || !socket.rooms.has(streamRoomOf(roomId))) {
            return;
        }
        const pkg: ChangedDocument = {
            data: payload.data,
            id: payload.id,
            updatedAt: new Date().toISOString() as unknown as Date
        };
        if (payload.meta) {
            pkg.meta = payload.meta;
        }
        Logger.debug(`[${pkg.updatedAt}] dynamic ${pkg.id} @ room ${roomId} -> ${JSON.stringify(pkg.data)}`);

        socket.to(payload.roomId).except(socket.id).emit(IoEvent.CHANGED_DOCUMENT, pkg);
    };

export default onStreamUpdate;
