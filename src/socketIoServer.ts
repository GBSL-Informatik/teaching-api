import type http from 'http';
import { Server } from 'socket.io';
import { type User } from '../prisma/generated/client.js';
import { type LiveAccess } from './helpers/accessPolicy.js';
import { updateLiveRolesIn } from './routes/liveChannel.js';
import EventRouter from './routes/socketEvents.js';
import type { ClientToServerEvents, Notification, ServerToClientEvents } from './routes/socketEventTypes.js';
import { CORS_ORIGIN } from './utils/originConfig.js';

let _io: Server<ClientToServerEvents, ServerToClientEvents>;

export const initialize = (server: http.Server) => {
    if (_io) {
        return _io;
    }
    _io = new Server<ClientToServerEvents, ServerToClientEvents>(server, {
        cors: { origin: CORS_ORIGIN, credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'] },
        pingInterval: 15_000,
        pingTimeout: 20_000,
        transports: ['websocket', 'webtransport' /* , 'polling' */]
    });
    EventRouter(_io);
    return _io;
};

export const getIo = () => {
    if (!_io) {
        throw new Error('Socket.io not initialized');
    }
    return _io;
};

/** Adds the sockets in the socket rooms `from` (e.g. user ids) to the socket room `roomId`. */
export const joinRoom = (from: string[], roomId: string) => {
    if (from.length === 0) {
        // `in([])` would address every socket
        return;
    }
    getIo().in(from).socketsJoin(roomId);
};

/** Removes the sockets in the socket rooms `from` (e.g. user ids) from the socket room `roomId`. */
export const leaveRoom = (from: string | string[], roomId: string) => {
    if (from.length === 0) {
        // `in([])` would address every socket
        return;
    }
    getIo().in(from).socketsLeave(roomId);
};

/** Applies changed access to the live channel of an activity, see `updateLiveRolesIn` */
export const updateLiveRoles = (activityId: string, accessOf: (user: User) => LiveAccess) => {
    updateLiveRolesIn(getIo(), activityId, accessOf);
};

export const notify = (notification: Notification, sid?: string) => {
    if (notification.to.length === 0) {
        // `to([])` would address every socket
        return;
    }
    const io = getIo();
    const except: string[] = [];
    /** ignore this socket */
    if (!notification.toSelf && sid) {
        except.push(sid);
    }
    io.except(except)
        .to(notification.to)
        .emit(notification.event, notification.message as any);
};
