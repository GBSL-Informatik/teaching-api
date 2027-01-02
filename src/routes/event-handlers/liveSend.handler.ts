import { User } from '../../../prisma/generated/client.js';
import isListOfIds from '../../helpers/isListOfIds.js';
import Logger from '../../utils/logger.js';
import { isWithinRateLimit, LIVE_LIMITS, socketIdsIn } from '../liveChannel.js';
import { IoClientEvent, IoEvent, LiveMessage, LivePublication, LiveSendResult } from '../socketEventTypes.js';
import { liveRoomOf, senderRoomOf } from '../socketRooms.js';
import type { IoSocket, SocketHandler } from '../socketTypes.js';

const REJECTED: LiveSendResult = { ok: false, receivers: 0 };

/**
 * Synchronous on purpose: awaiting before the relay could change the order of the messages.
 * Never logs the payload.
 */
const onLiveSend: SocketHandler<IoClientEvent.LIVE_SEND> = (user, socket) => (publication, callback) => {
    if (typeof callback !== 'function') {
        return;
    }
    if (!isValidPublication(publication) || !maySend(socket, publication)) {
        return callback(REJECTED);
    }
    if (!isWithinRateLimit(socket, publication.activityId)) {
        return callback(REJECTED);
    }
    try {
        if (Buffer.byteLength(JSON.stringify(publication)) > LIVE_LIMITS.maxMessageBytes) {
            return callback(REJECTED);
        }
        callback({ ok: true, receivers: relay(user, socket, publication) });
    } catch (error) {
        // serializing deeply nested data exceeds the call stack, which would stop the server
        Logger.error(`Error relaying a live message of user ${user.id}: ${error}`);
        callback(REJECTED);
    }
};

/** Members with write access send to the hosts, hosts to the members */
const maySend = (socket: IoSocket, { activityId, to }: LivePublication): boolean => {
    if (to === 'hosts') {
        return socket.rooms.has(senderRoomOf(activityId));
    }
    return socket.rooms.has(liveRoomOf(activityId, 'host'));
};

/** returns the number of sockets the message was sent to, never to the sending one */
const relay = (
    sender: User,
    socket: IoSocket,
    { activityId, to, userIds, data }: LivePublication
): number => {
    const room = liveRoomOf(activityId, to === 'hosts' ? 'host' : 'member');
    const onlyUserIds = userIds ? new Set(userIds) : null;
    const receiverIds = socketIdsIn(socket.nsp, room).filter((socketId) => {
        if (socketId === socket.id) {
            return false;
        }
        // socket.io cannot address the sockets of some users within a room
        return !onlyUserIds || onlyUserIds.has(socket.nsp.sockets.get(socketId)?.data.user.id);
    });
    if (receiverIds.length === 0) {
        // `to([])` would address every socket
        return 0;
    }
    // `to` was checked against the roles of the socket: it tells a client with both roles who sent the message
    const message: LiveMessage = { activityId: activityId, to: to, userId: sender.id, data: data };
    socket.nsp.to(receiverIds).emit(IoEvent.LIVE_MESSAGE, message);
    return receiverIds.length;
};

const isValidPublication = (
    publication?: Partial<LivePublication> | null
): publication is LivePublication => {
    if (typeof publication?.activityId !== 'string') {
        return false;
    }
    if (publication.to === 'hosts') {
        return publication.userIds === undefined;
    }
    return (
        publication.to === 'members' &&
        (publication.userIds === undefined || isListOfIds(publication.userIds))
    );
};

export default onLiveSend;
