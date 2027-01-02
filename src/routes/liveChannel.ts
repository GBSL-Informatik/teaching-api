import { User } from '../../prisma/generated/client.js';
import { LiveAccess } from '../helpers/accessPolicy.js';
import { LiveLimits, LiveRole } from './socketEventTypes.js';
import type { IoNamespace, IoServer, IoSocket } from './socketTypes.js';

/**
 * The live channel of an activity relays messages between its members and its hosts, see ARCHITECTURE.md.
 * Who takes part is held in socket rooms, so socket.io removes a socket on disconnect and counts the hosts.
 * The rooms are internal: JOIN_ROOM and LEAVE_ROOM reject them, and CONNECTED_CLIENTS leaves them out.
 */
const ROLE_ROOM_SUFFIXES: Record<LiveRole, string> = { member: ':members', host: ':hosts' };
/** members who may send to the hosts: a subset of the members room, left together with it */
const SENDER_ROOM_SUFFIX = ':senders';

export const liveRoomOf = (activityId: string, role: LiveRole) => `${activityId}${ROLE_ROOM_SUFFIXES[role]}`;
export const senderRoomOf = (activityId: string) => `${activityId}${SENDER_ROOM_SUFFIX}`;

/** Also for values that are not strings: JOIN_ROOM and LEAVE_ROOM get any value from clients */
export const isLiveRoom = (room: unknown): boolean => {
    if (typeof room !== 'string') {
        return false;
    }
    return [...Object.values(ROLE_ROOM_SUFFIXES), SENDER_ROOM_SUFFIX].some((suffix) => room.endsWith(suffix));
};

/** The activity of a hosts room, `null` for other rooms */
export const activityOfHostsRoom = (room: string): string | null => {
    const suffix = ROLE_ROOM_SUFFIXES.host;
    return room.endsWith(suffix) ? room.slice(0, -suffix.length) : null;
};

/** The ids of the sockets in a room. The in-memory adapter holds all sockets: the api runs as one instance. */
export const socketIdsIn = (nsp: IoNamespace, room: string): string[] => {
    return [...(nsp.adapter.rooms.get(room) ?? [])];
};

interface Participation {
    limits: LiveLimits;
    isWithinRateLimit: () => boolean;
}

/** A join whose access check is running: what happens meanwhile is noted here. */
interface JoinRequest {
    socket: IoSocket;
    activityId: string;
    role: LiveRole;
    isCancelled: boolean;
    hasAccessChanged: boolean;
}

const joinRequests = new Set<JoinRequest>();

/**
 * The participations of a socket per activity it joined, kept after leaving: leaving and joining again must not
 * reset the rate. Who may send is decided by the rooms.
 */
const participationsOf = new WeakMap<IoSocket, Map<string, Participation>>();

/** Every request must be ended with `endJoinRequest` */
export const startJoinRequest = (socket: IoSocket, activityId: string, role: LiveRole): JoinRequest => {
    const request = { socket, activityId, role, isCancelled: false, hasAccessChanged: false };
    joinRequests.add(request);
    return request;
};

export const endJoinRequest = (request: JoinRequest) => {
    joinRequests.delete(request);
};

/** Joining again keeps the limits and the rate of the socket, and sets who may send anew. */
export const join = (
    socket: IoSocket,
    activityId: string,
    role: LiveRole,
    access: LiveAccess,
    limits: LiveLimits
): Participation => {
    const participations = participationsOf.get(socket) ?? new Map<string, Participation>();
    participationsOf.set(socket, participations);
    const participation = participations.get(activityId) ?? {
        limits: limits,
        isWithinRateLimit: createRateLimit(limits.messagesPerSecond)
    };
    participations.set(activityId, participation);
    socket.join(liveRoomOf(activityId, role));
    if (role === 'member') {
        setSender(socket, activityId, access.sender);
    }
    return participation;
};

/** Also cancels a join of this role whose access check is running */
export const leave = (socket: IoSocket, activityId: string, role: LiveRole) => {
    [...joinRequests]
        .filter((r) => r.socket === socket && r.activityId === activityId && r.role === role)
        .forEach((request) => (request.isCancelled = true));
    socket.leave(liveRoomOf(activityId, role));
    if (role === 'member') {
        socket.leave(senderRoomOf(activityId));
    }
};

/** `undefined` if the socket never joined the activity */
export const participationOf = (socket: IoSocket, activityId: string): Participation | undefined => {
    return participationsOf.get(socket)?.get(activityId);
};

export const countHosts = (nsp: IoNamespace, activityId: string): number => {
    return nsp.adapter.rooms.get(liveRoomOf(activityId, 'host'))?.size ?? 0;
};

/**
 * Applies changed access to the sockets of an activity at once: ends the roles they may no longer have, and lets
 * members send who may now. Sockets do not gain a role they did not join. Hosts leave first, so the members
 * who keep their role, or lose it in the same change, still receive LIVE_HOSTS.
 */
export const updateLiveRolesIn = (io: IoServer, activityId: string, accessOf: (user: User) => LiveAccess) => {
    [...joinRequests]
        .filter((request) => request.activityId === activityId)
        .forEach((request) => (request.hasAccessChanged = true));
    const nsp = io.of('/');
    const accessIn = (role: LiveRole) => {
        return socketIdsIn(nsp, liveRoomOf(activityId, role)).flatMap((socketId) => {
            const socket = nsp.sockets.get(socketId);
            return socket ? [{ socket, access: accessOf(socket.data.user) }] : [];
        });
    };

    accessIn('host')
        .filter(({ access }) => !access.host)
        .forEach(({ socket }) => leave(socket, activityId, 'host'));
    accessIn('member').forEach(({ socket, access }) => {
        if (access.member) {
            setSender(socket, activityId, access.sender);
        } else {
            leave(socket, activityId, 'member');
        }
    });
};

const setSender = (socket: IoSocket, activityId: string, isSender: boolean) => {
    if (isSender) {
        socket.join(senderRoomOf(activityId));
    } else {
        socket.leave(senderRoomOf(activityId));
    }
};

const createRateLimit = (maxPerSecond: number) => {
    let recentCalls: number[] = [];
    return (): boolean => {
        const now = performance.now();
        recentCalls = recentCalls.filter((calledAt) => now - calledAt < 1000);
        if (recentCalls.length >= maxPerSecond) {
            return false;
        }
        recentCalls.push(now);
        return true;
    };
};
