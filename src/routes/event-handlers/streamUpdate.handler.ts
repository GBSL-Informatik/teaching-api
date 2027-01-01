import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import { StreamableGroupUserCacheStore } from '../../models/StudentGroup.js';
import Logger from '../../utils/logger.js';
import {
    ChangedDocument,
    ClientToServerEvents,
    IoClientEvent,
    IoEvent,
    ServerToClientEvents,
    StreamedDynamicDocument
} from '../socketEventTypes.js';

const onStreamUpdate: (
    user: User,
    socket: Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>
) => ClientToServerEvents[IoClientEvent.STREAM_UPDATE] = (user, socket) => (payload) => {
    if (!isValidStreamUpdate(payload) || !StreamableGroupUserCacheStore.get(payload.roomId)?.has(user.id)) {
        return;
    }
    relay(socket, payload, `${user.name} (${user.id})`);
};

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;
type StreamListener = ClientToServerEvents[IoClientEvent.STREAM_UPDATE];

/**
 * Sockets in this socket room may stream to the room `roomId`. Adding or removing them starts or stops
 * their stream while they keep receiving, e.g. when a member's write access changes.
 */
const STREAM_ROOM_SUFFIX = ':stream';
export const streamRoomOf = (roomId: string) => `${roomId}${STREAM_ROOM_SUFFIX}`;
export const isStreamRoom = (room: string) => room.endsWith(STREAM_ROOM_SUFFIX);

const dynamicRoomStreams = new WeakMap<SocketType, Map<string, StreamListener>>();

/**
 * Relays STREAM_UPDATEs of the socket to a dynamic room (e.g. a text message room) where no
 * shared student group is available, while the socket is in the room's stream room.
 * Joining the room again keeps the single listener and sets the stream room anew.
 */
export const startDynamicRoomStream = (socket: SocketType, roomId: string, canStream: boolean) => {
    const streams = dynamicRoomStreams.get(socket) ?? new Map<string, StreamListener>();
    dynamicRoomStreams.set(socket, streams);
    // also leave: a socket may still be in the stream room from an upgrade of its user's access
    if (canStream) {
        socket.join(streamRoomOf(roomId));
    } else {
        socket.leave(streamRoomOf(roomId));
    }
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
        if (!isValidStreamUpdate(payload)) {
            return;
        }
        if (roomId !== payload.roomId || !socket.rooms.has(streamRoomOf(roomId))) {
            return;
        }
        relay(socket, payload, 'dynamic');
    };

const isValidStreamUpdate = (
    payload?: Partial<StreamedDynamicDocument> | null
): payload is StreamedDynamicDocument => {
    return typeof payload?.roomId === 'string' && typeof payload.id === 'string';
};

const relay = (socket: SocketType, payload: StreamedDynamicDocument, sender: string) => {
    const pkg: ChangedDocument = {
        data: payload.data,
        id: payload.id,
        updatedAt: new Date().toISOString() as unknown as Date
    };
    if (payload.meta) {
        pkg.meta = payload.meta;
    }
    try {
        Logger.debug(`[${pkg.updatedAt}] ${sender} @ room ${payload.roomId} -> ${JSON.stringify(pkg)}`);
        socket.to(payload.roomId).except(socket.id).emit(IoEvent.CHANGED_DOCUMENT, pkg);
    } catch (error) {
        // serializing deeply nested data exceeds the call stack, which would stop the server
        Logger.error(`Error relaying a stream update to room ${payload.roomId}: ${error}`);
    }
};

export default onStreamUpdate;
