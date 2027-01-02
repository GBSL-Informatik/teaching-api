/* istanbul ignore file */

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
import onStreamUpdate from './event-handlers/streamUpdate.handler.js';
import { countHosts } from './liveChannel.js';
import { IoClientEvent, IoEvent } from './socketEventTypes.js';
import { activityOfHostsRoom, IoRoom, isInternalRoom, liveRoomOf } from './socketRooms.js';
import type { IoServer, IoSocket } from './socketTypes.js';

/** The socket rooms with the number of their sockets, without the internal rooms */
export const roomSizes = (rooms: Map<string, Set<string>>): [string, number][] => {
    return [...rooms].filter(([id]) => !isInternalRoom(id)).map(([id, sockets]) => [id, sockets.size]);
};

const EventRouter = (io: IoServer) => {
    io.use(async (socket, next) => {
        const token = socket.handshake.auth.token;

        const session = await auth.api.verifyOneTimeToken({ body: { token } }).catch(() => null);

        if (!session?.user) {
            return next(new Error('Unauthorized'));
        }
        socket.data.user = session.user as User;
        next();
    });

    // register all handlers synchronously: clients may send events right after connecting
    io.on('connection', (socket) => {
        const user = socket.data.user;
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
        joinGroupRooms(socket).catch((error) => {
            Logger.error(`Error joining the group rooms of user ${user.id}: ${error}`);
            // without its group rooms the socket would miss events. Clients do not reconnect after `socket.disconnect()`
            socket.conn.close();
        });
    });

    // every join and leave of a hosts room, also by a disconnect or a loss of access, is one change
    const notifyLiveHosts = (room: string) => {
        const activityId = activityOfHostsRoom(room);
        if (!activityId) {
            return;
        }
        io.to([liveRoomOf(activityId, 'member'), room]).emit(IoEvent.LIVE_HOSTS, {
            activityId: activityId,
            count: countHosts(io.of('/'), activityId)
        });
    };

    const notifyRoomSize = (room: string) => {
        const size = io.sockets.adapter.rooms.get(room)?.size || 0;
        io.to([room, IoRoom.ADMIN]).emit(IoEvent.CONNECTED_CLIENTS, {
            rooms: [[room, size]],
            type: 'update'
        });
    };

    const onRoomChange = (room: string) => {
        if (isInternalRoom(room)) {
            return notifyLiveHosts(room);
        }
        notifyRoomSize(room);
    };

    io.of('/').adapter.on('join-room', onRoomChange);
    io.of('/').adapter.on('leave-room', onRoomChange);
};

const joinGroupRooms = async (socket: IoSocket) => {
    const groups = await StudentGroup.all(socket.data.user);
    const groupIds = groups.map((group) => group.id);
    if (groupIds.length > 0) {
        socket.join(groupIds);
    }
};

export default EventRouter;
