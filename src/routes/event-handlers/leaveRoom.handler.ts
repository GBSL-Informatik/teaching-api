import { User } from '../../../prisma/generated/client.js';
import Activity from '../../models/Activity.js';
import { hasElevatedAccess } from '../../models/User.js';
import prisma from '../../prisma.js';
import Logger from '../../utils/logger.js';
import { IoClientEvent } from '../socketEventTypes.js';
import { isInternalRoom } from '../socketRooms.js';
import type { SocketHandler } from '../socketTypes.js';
import { stopDynamicRoomStream } from './streamUpdate.handler.js';

const onLeaveRoom: SocketHandler<IoClientEvent.LEAVE_ROOM> = (user, socket) => async (roomId, callback) => {
    if (typeof callback !== 'function') {
        return;
    }
    if (isInternalRoom(roomId)) {
        return callback(false);
    }
    const canLeave = await canLeaveRoom(user, roomId).catch((error) => {
        Logger.error(`Error checking membership of room ${roomId}: ${error}`);
        return false;
    });
    if (!canLeave) {
        return callback(false);
    }
    socket.leave(roomId);
    stopDynamicRoomStream(socket, roomId);
    callback(true);
};

/** Students stay in the rooms of their own groups, which the server joined for them. */
const canLeaveRoom = async (user: User, roomId: string): Promise<boolean> => {
    if (hasElevatedAccess(user.role)) {
        return true;
    }
    // members of an activity joined its room themselves
    if (await Activity.findAccess(user, roomId)) {
        return true;
    }
    const roomMembers = await prisma.userStudentGroup.findMany({
        where: { studentGroupId: roomId },
        select: { userId: true },
        distinct: ['userId']
    });
    // a room with members is a group room
    return roomMembers.length > 0 && !roomMembers.some((member) => member.userId === user.id);
};

export default onLeaveRoom;
