import type { DefaultEventsMap, Socket } from 'socket.io';
import { User as DbUser } from '../../../prisma/generated/client.js';
import { NoneAccess, RWAccess } from '../../helpers/accessPolicy.js';
import Activity from '../../models/Activity.js';
import DocumentRoot from '../../models/DocumentRoot.js';
import StudentGroup from '../../models/StudentGroup.js';
import User, { Role } from '../../models/User.js';
import Logger from '../../utils/logger.js';
import { isLiveRoom } from '../liveChannel.js';
import { ClientToServerEvents, IoClientEvent, ServerToClientEvents } from '../socketEventTypes.js';
import { startDynamicRoomStream } from './streamUpdate.handler.js';
type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

interface RoomAccess {
    canJoin: boolean;
    canStream: boolean;
}

const NO_ACCESS: RoomAccess = { canJoin: false, canStream: false };

const onJoinRoom: (user: DbUser, socket: SocketType) => ClientToServerEvents[IoClientEvent.JOIN_ROOM] =
    (user, socket) => async (roomId: string, callback: (joined: boolean) => void) => {
        if (typeof callback !== 'function') {
            return;
        }
        // admins may join any room, but the live rooms only through LIVE_JOIN
        if (isLiveRoom(roomId)) {
            return callback(false);
        }
        const access = await getRoomAccess(user, roomId).catch((error) => {
            Logger.error(`Error checking access to room ${roomId}: ${error}`);
            return NO_ACCESS;
        });
        if (!access.canJoin) {
            return callback(false);
        }
        socket.join(roomId);
        // also without write access: the stream starts once the socket joins the stream room
        startDynamicRoomStream(socket, roomId, access.canStream);
        callback(true);
    };

/**
 * One rule per kind of room, see https://github.com/GBSL-Informatik/teaching-api/issues/72
 */
const getRoomAccess = async (user: DbUser, roomId: string): Promise<RoomAccess> => {
    // activities: the same rule for every role, so members stream too
    const activity = await Activity.findAccess(user, roomId);
    if (activity) {
        if (activity.canManage) {
            return { canJoin: true, canStream: true };
        }
        return {
            canJoin: !NoneAccess.has(activity.accessToOthers),
            canStream: RWAccess.has(activity.accessToOthers)
        };
    }

    if (user.role === Role.ADMIN) {
        const documentRootAccess = await DocumentRoot.findAccess(user, roomId);
        return { canJoin: true, canStream: !!documentRootAccess };
    }

    // members already stream to their groups with STREAM_UPDATE, checked by the StudentGroupCache
    const group = await StudentGroup.findModel(user, roomId);
    if (group) {
        return { canJoin: true, canStream: false };
    }

    if (await User.administrates(user, roomId)) {
        return { canJoin: true, canStream: false };
    }

    if (user.role !== Role.TEACHER) {
        return NO_ACCESS;
    }
    const documentRootAccess = await DocumentRoot.findAccess(user, roomId);
    if (!documentRootAccess) {
        return NO_ACCESS;
    }
    return { canJoin: !NoneAccess.has(documentRootAccess), canStream: RWAccess.has(documentRootAccess) };
};

export default onJoinRoom;
