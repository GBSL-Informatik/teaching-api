import type { DefaultEventsMap, Namespace, Server, Socket } from 'socket.io';
import { User } from '../../prisma/generated/client.js';
import { LiveAccess } from '../helpers/accessPolicy.js';
import { ClientToServerEvents, LiveLimits, LiveRole, ServerToClientEvents } from './socketEventTypes.js';

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;
type NamespaceType = Namespace<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

/**
 * The live channel of an activity relays messages between its members and its screens, see ARCHITECTURE.md.
 * Who takes part is held in socket rooms, so socket.io removes a socket on disconnect and counts the screens.
 * The rooms are internal: JOIN_ROOM and LEAVE_ROOM reject them, and CONNECTED_CLIENTS leaves them out.
 */
const ROLE_ROOM_SUFFIXES: Record<LiveRole, string> = { member: ':members', screen: ':screens' };
/** members who may send to the screens: a subset of the members room, left together with it */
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

/** The activity of a screens room, `null` for other rooms */
export const activityOfScreensRoom = (room: string): string | null => {
    const suffix = ROLE_ROOM_SUFFIXES.screen;
    return room.endsWith(suffix) ? room.slice(0, -suffix.length) : null;
};

/** The ids of the sockets in a room. The in-memory adapter holds all sockets: the api runs as one instance. */
export const socketIdsIn = (nsp: NamespaceType, room: string): string[] => {
    return [...(nsp.adapter.rooms.get(room) ?? [])];
};

interface Participation {
    limits: LiveLimits;
    isWithinRateLimit: () => boolean;
}

/** A join whose access check is running, see `requestJoin` */
export interface JoinRequest {
    leaves: number;
    accessChanges: number;
}

interface SocketState {
    /** per activity the socket takes part in, with either role */
    participations: Map<string, Participation>;
    /** per activity and role: how often the socket left it, so a join that was checking meanwhile does not join */
    leaves: Map<string, number>;
}

const socketStates = new WeakMap<SocketType, SocketState>();

/** counts the access changes of all activities, so a join that was checking meanwhile checks again */
let accessChanges = 0;

const stateOf = (socket: SocketType): SocketState => {
    const state = socketStates.get(socket) ?? { participations: new Map(), leaves: new Map() };
    socketStates.set(socket, state);
    return state;
};

const leavesOf = (socket: SocketType, activityId: string, role: LiveRole): number => {
    return stateOf(socket).leaves.get(liveRoomOf(activityId, role)) ?? 0;
};

export const requestJoin = (socket: SocketType, activityId: string, role: LiveRole): JoinRequest => {
    return { leaves: leavesOf(socket, activityId, role), accessChanges: accessChanges };
};

/** A leave or a disconnect during the access check wins over the join */
export const isCancelled = (socket: SocketType, activityId: string, role: LiveRole, request: JoinRequest) => {
    // socket.io also ignores `join` after a disconnect, but does not document it
    return !socket.connected || leavesOf(socket, activityId, role) !== request.leaves;
};

export const accessChangedSince = (request: JoinRequest): boolean => {
    return accessChanges !== request.accessChanges;
};

/** Joining again keeps the limits and the rate of the socket, and sets who may send anew. */
export const join = (
    socket: SocketType,
    activityId: string,
    role: LiveRole,
    access: LiveAccess,
    limits: LiveLimits
): Participation => {
    const { participations } = stateOf(socket);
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

export const leave = (socket: SocketType, activityId: string, role: LiveRole) => {
    const state = stateOf(socket);
    const room = liveRoomOf(activityId, role);
    state.leaves.set(room, (state.leaves.get(room) ?? 0) + 1);
    socket.leave(room);
    if (role === 'member') {
        socket.leave(senderRoomOf(activityId));
    }
    if (!takesPart(socket, activityId)) {
        state.participations.delete(activityId);
    }
};

/** `undefined` if the socket does not take part in the activity */
export const participationOf = (socket: SocketType, activityId: string): Participation | undefined => {
    return socketStates.get(socket)?.participations.get(activityId);
};

export const countScreens = (nsp: NamespaceType, activityId: string): number => {
    return nsp.adapter.rooms.get(liveRoomOf(activityId, 'screen'))?.size ?? 0;
};

/**
 * Applies changed access to the sockets of an activity at once: ends the roles they may no longer have, and lets
 * members send who may now. Sockets do not gain a role they did not join. Screens close first, so the members
 * who keep their role, or lose it in the same change, still receive LIVE_SCREENS.
 */
export const updateLiveRolesIn = (
    io: Server<ClientToServerEvents, ServerToClientEvents>,
    activityId: string,
    accessOf: (user: User) => LiveAccess
) => {
    accessChanges += 1;
    const nsp = io.of('/');
    const accessIn = (role: LiveRole) => {
        return socketIdsIn(nsp, liveRoomOf(activityId, role)).flatMap((socketId) => {
            const socket = nsp.sockets.get(socketId);
            return socket ? [{ socket, access: accessOf(socket.data.user as User) }] : [];
        });
    };

    accessIn('screen')
        .filter(({ access }) => !access.screen)
        .forEach(({ socket }) => leave(socket, activityId, 'screen'));
    accessIn('member').forEach(({ socket, access }) => {
        if (access.member) {
            setSender(socket, activityId, access.sender);
        } else {
            leave(socket, activityId, 'member');
        }
    });
};

const setSender = (socket: SocketType, activityId: string, isSender: boolean) => {
    if (isSender) {
        socket.join(senderRoomOf(activityId));
    } else {
        socket.leave(senderRoomOf(activityId));
    }
};

const takesPart = (socket: SocketType, activityId: string): boolean => {
    return (
        socket.rooms.has(liveRoomOf(activityId, 'member')) ||
        socket.rooms.has(liveRoomOf(activityId, 'screen'))
    );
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
