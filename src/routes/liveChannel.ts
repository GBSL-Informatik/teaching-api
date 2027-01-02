import { User } from '../../prisma/generated/client.js';
import { LiveAccess } from '../helpers/accessPolicy.js';
import { LiveLimits, LiveParticipation, LiveRole } from './socketEventTypes.js';
import { liveRoomOf, senderRoomOf } from './socketRooms.js';
import type { IoNamespace, IoServer, IoSocket } from './socketTypes.js';

/**
 * The live channel of an activity relays messages between its members and its hosts, see ARCHITECTURE.md.
 * Who takes part is held in socket rooms, so socket.io removes a socket on disconnect and counts the hosts.
 */

export const LIVE_LIMITS: LiveLimits = { messagesPerSecond: 50, maxMessageBytes: 256 * 1024 };

/** The ids of the sockets in a room. The in-memory adapter holds all sockets: the api runs as one instance. */
export const socketIdsIn = (nsp: IoNamespace, room: string): string[] => {
    return [...(nsp.adapter.rooms.get(room) ?? [])];
};

export const isValidParticipation = (
    participation?: Partial<LiveParticipation> | null
): participation is LiveParticipation => {
    return (
        typeof participation?.activityId === 'string' &&
        (participation.as === 'member' || participation.as === 'host')
    );
};

/** A join whose access check is running: what happens meanwhile is noted here. */
interface JoinRequest {
    socket: IoSocket;
    activityId: string;
    role: LiveRole;
    isCancelled: boolean;
    hasAccessChanged: boolean;
}

const joinRequests = new Set<JoinRequest>();

type RateLimit = () => boolean;

/** Per socket and activity it joined, kept after leaving: leaving and joining again must not reset the rate. */
const rateLimits = new WeakMap<IoSocket, Map<string, RateLimit>>();

/** Every request must be ended with `endJoinRequest` */
export const startJoinRequest = (socket: IoSocket, activityId: string, role: LiveRole): JoinRequest => {
    const request = { socket, activityId, role, isCancelled: false, hasAccessChanged: false };
    joinRequests.add(request);
    return request;
};

export const endJoinRequest = (request: JoinRequest) => {
    joinRequests.delete(request);
};

/** Joining again keeps the rate of the socket, and sets who may send anew. */
export const join = (socket: IoSocket, activityId: string, role: LiveRole, access: LiveAccess) => {
    const limitsOfSocket = rateLimits.get(socket) ?? new Map<string, RateLimit>();
    rateLimits.set(socket, limitsOfSocket);
    if (!limitsOfSocket.has(activityId)) {
        limitsOfSocket.set(activityId, createRateLimit(LIVE_LIMITS.messagesPerSecond));
    }
    socket.join(liveRoomOf(activityId, role));
    if (role === 'member') {
        setSender(socket, activityId, access.sender);
    }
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

/** Counts a message of the socket, `false` if it exceeds the rate or the socket never joined the activity */
export const isWithinRateLimit = (socket: IoSocket, activityId: string): boolean => {
    return rateLimits.get(socket)?.get(activityId)?.() ?? false;
};

export const countHosts = (nsp: IoNamespace, activityId: string): number => {
    return socketIdsIn(nsp, liveRoomOf(activityId, 'host')).length;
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

const createRateLimit = (maxPerSecond: number): RateLimit => {
    let recentCalls: number[] = [];
    return () => {
        const now = performance.now();
        recentCalls = recentCalls.filter((calledAt) => now - calledAt < 1000);
        if (recentCalls.length >= maxPerSecond) {
            return false;
        }
        recentCalls.push(now);
        return true;
    };
};
