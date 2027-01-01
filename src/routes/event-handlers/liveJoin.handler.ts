import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import Activity from '../../models/Activity.js';
import Logger from '../../utils/logger.js';
import { accessChangedSince, countScreens, isCancelled, join, requestJoin } from '../liveChannel.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    LiveJoinResult,
    LiveParticipation,
    ServerToClientEvents
} from '../socketEventTypes.js';

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

const NOT_JOINED: LiveJoinResult = { ok: false };

/** a change of access during each check is unlikely, so this is only a guard against checking forever */
const MAX_ACCESS_CHECKS = 3;

const onLiveJoin: (user: User, socket: SocketType) => ClientToServerEvents[IoClientEvent.LIVE_JOIN] =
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

/** Checks again if the access changed during the check: the socket must not join with an access it lost. */
const joinIfAllowed = async (
    user: User,
    socket: SocketType,
    { activityId, as }: LiveParticipation
): Promise<LiveJoinResult> => {
    for (let check = 0; check < MAX_ACCESS_CHECKS; check++) {
        const request = requestJoin(socket, activityId, as);
        const access = await Activity.findAccess(user, activityId);
        if (isCancelled(socket, activityId, as, request)) {
            return NOT_JOINED;
        }
        if (accessChangedSince(request)) {
            continue;
        }
        if (!access?.live[as]) {
            return NOT_JOINED;
        }
        const { limits } = join(socket, activityId, as, access.live, access.liveLimits);
        return { ok: true, screens: countScreens(socket.nsp, activityId), limits: limits };
    }
    return NOT_JOINED;
};

export const isValidParticipation = (
    participation?: Partial<LiveParticipation> | null
): participation is LiveParticipation => {
    return (
        typeof participation?.activityId === 'string' &&
        (participation.as === 'member' || participation.as === 'screen')
    );
};

export default onLiveJoin;
