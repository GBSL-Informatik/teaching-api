/* istanbul ignore file */

import { Server } from 'socket.io';
import { type User } from '../../prisma/generated/client.js';
import { auth } from '../auth.js';
import StudentGroup from '../models/StudentGroup.js';
import { hasElevatedAccess, Role } from '../models/User.js';
import Logger from '../utils/logger.js';
import onAction from './event-handlers/action.handler.js';
import onJoinRoom from './event-handlers/joinRoom.handler.js';
import onLeaveRoom from './event-handlers/leaveRoom.handler.js';
import onLiveJoin from './event-handlers/liveJoin.handler.js';
import onLiveLeave from './event-handlers/liveLeave.handler.js';
import onLiveSend from './event-handlers/liveSend.handler.js';
import onStreamUpdate, { isStreamRoom } from './event-handlers/streamUpdate.handler.js';
import { activityOfScreensRoom, countScreens, isLiveRoom, liveRoomOf } from './liveChannel.js';
import { ClientToServerEvents, IoClientEvent, IoEvent, ServerToClientEvents } from './socketEventTypes.js';

export enum IoRoom {
    ADMIN = 'admin',
    ALL = 'all'
}

/** stream and live rooms mark what a socket may do in an activity, their size is of no interest to admins */
const isInternalRoom = (room: string) => isStreamRoom(room) || isLiveRoom(room);

/** The socket rooms with the number of their sockets, without the internal rooms */
export const roomSizes = (rooms: Map<string, Set<string>>): [string, number][] => {
    return [...rooms].filter(([id]) => !isInternalRoom(id)).map(([id, sockets]) => [id, sockets.size]);
};

const EventRouter = (io: Server<ClientToServerEvents, ServerToClientEvents>) => {
    io.use(async (socket, next) => {
        const token = socket.handshake.auth.token;

        const session = await auth.api.verifyOneTimeToken({ body: { token } }).catch(() => null);

        if (!session?.user) {
            return next(new Error('Unauthorized'));
        }
        socket.data.user = session.user;
        next();
    });

    // register all handlers before the first await: clients may send events right after connecting
    io.on('connection', async (socket) => {
        const user = socket.data.user as User;
        socket.join(user.id);
        if (user.role === Role.ADMIN) {
            socket.join(IoRoom.ADMIN);
            const rooms = roomSizes(io.sockets.adapter.rooms);
            io.to(IoRoom.ADMIN).emit(IoEvent.CONNECTED_CLIENTS, { rooms: rooms, type: 'full' });
        }
        if (hasElevatedAccess(user.role)) {
            socket.on(IoClientEvent.ACTION, onAction(user, socket));
        }
        socket.join(IoRoom.ALL);
        socket.on(IoClientEvent.JOIN_ROOM, onJoinRoom(user, socket));
        socket.on(IoClientEvent.LEAVE_ROOM, onLeaveRoom(user, socket));
        socket.on(IoClientEvent.STREAM_UPDATE, onStreamUpdate(user, socket));
        socket.on(IoClientEvent.LIVE_JOIN, onLiveJoin(user, socket));
        socket.on(IoClientEvent.LIVE_LEAVE, onLiveLeave(user, socket));
        socket.on(IoClientEvent.LIVE_SEND, onLiveSend(user, socket));
        const groups = await StudentGroup.all(user);
        const groupIds = groups.map((group) => group.id);
        if (groupIds.length > 0) {
            socket.join(groupIds);
        }
    });

    io.on('disconnect', (socket) => {
        Logger.info(`Socket.io disconnect ${socket.id}`);
    });

    io.on('error', (socket) => {
        Logger.error(`Socket.io error ${socket.id}`);
    });

    io.on('reconnect', (socket) => {
        Logger.info(`Socket.io reconnect ${socket.id}`);
    });

    // every join and leave of a screens room, also by a disconnect or a loss of access, is one change
    const notifyLiveScreens = (room: string) => {
        const activityId = activityOfScreensRoom(room);
        if (!activityId) {
            return;
        }
        io.to([liveRoomOf(activityId, 'member'), room]).emit(IoEvent.LIVE_SCREENS, {
            activityId: activityId,
            count: countScreens(io.of('/'), activityId)
        });
    };

    io.of('/').adapter.on('join-room', (room, id) => {
        if (isInternalRoom(room)) {
            return notifyLiveScreens(room);
        }
        const size = io.sockets.adapter.rooms.get(room)?.size || 0;
        io.to([room, IoRoom.ADMIN]).emit(IoEvent.CONNECTED_CLIENTS, {
            rooms: [[room, size]],
            type: 'update'
        });
    });
    io.of('/').adapter.on('leave-room', (room, id) => {
        if (isInternalRoom(room)) {
            return notifyLiveScreens(room);
        }
        const size = io.sockets.adapter.rooms.get(room)?.size || 0;
        io.to([room, IoRoom.ADMIN]).emit(IoEvent.CONNECTED_CLIENTS, {
            rooms: [[room, size]],
            type: 'update'
        });
    });
};

export default EventRouter;
