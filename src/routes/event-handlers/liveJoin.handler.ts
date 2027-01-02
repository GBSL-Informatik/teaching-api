import { User } from '../../../prisma/generated/client.js';
import Activity from '../../models/Activity.js';
import Logger from '../../utils/logger.js';
import { countHosts, endJoinRequest, join, startJoinRequest } from '../liveChannel.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    LiveJoinResult,
    LiveParticipation
} from '../socketEventTypes.js';
import type { IoSocket } from '../socketTypes.js';

const NOT_JOINED: LiveJoinResult = { ok: false };

/** a change of access during each check is unlikely, so this is only a guard against checking forever */
const MAX_ACCESS_CHECKS = 3;

const onLiveJoin: (user: User, socket: IoSocket) => ClientToServerEvents[IoClientEvent.LIVE_JOIN] =
    (user, socket) => async (participation, callback) => {
        if (typeof callback !== 'function') {
            return;
        }
        if (!isValidParticipation(participation)) {
            return callback(NOT_JOINED);
        }
        const result = await joinIfAllowed(user, socket, participation).catch((error) => {
            Logger.error(`Error checking the live access to activity ${participation.activityId}: ${error}`);
            return NOT_JOINED;
        });
        callback(result);
    };

/**
 * Checks again if the access changed during the check: the socket must not join with an access it lost.
 * A leave or a disconnect during the check wins over the join.
 */
const joinIfAllowed = async (
    user: User,
    socket: IoSocket,
    { activityId, as }: LiveParticipation
): Promise<LiveJoinResult> => {
    const request = startJoinRequest(socket, activityId, as);
    try {
        for (let check = 0; check < MAX_ACCESS_CHECKS; check++) {
            request.hasAccessChanged = false;
            const access = await Activity.findAccess(user, activityId);
            // socket.io also ignores `join` after a disconnect, but does not document it
            if (request.isCancelled || !socket.connected) {
                return NOT_JOINED;
            }
            if (request.hasAccessChanged) {
                continue;
            }
            if (!access?.live[as]) {
                return NOT_JOINED;
            }
            const { limits } = join(socket, activityId, as, access.live, access.liveLimits);
            return { ok: true, hosts: countHosts(socket.nsp, activityId), limits: limits };
        }
        return NOT_JOINED;
    } finally {
        endJoinRequest(request);
    }
};

export const isValidParticipation = (
    participation?: Partial<LiveParticipation> | null
): participation is LiveParticipation => {
    return (
        typeof participation?.activityId === 'string' &&
        (participation.as === 'member' || participation.as === 'host')
    );
};

export default onLiveJoin;
