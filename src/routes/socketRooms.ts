import type { LiveRole } from './socketEventTypes.js';

export enum IoRoom {
    ADMIN = 'admin',
    ALL = 'all'
}

/** sockets that may stream to the room, see `startDynamicRoomStream` */
const STREAM_ROOM_SUFFIX = ':stream';
/** who takes part in the live channel of an activity, see `liveChannel.ts` */
const LIVE_ROOM_SUFFIXES: Record<LiveRole, string> = { member: ':members', host: ':hosts' };
/** members who may send to the hosts: a subset of the members room, left together with it */
const SENDER_ROOM_SUFFIX = ':senders';

const INTERNAL_ROOM_SUFFIXES = [STREAM_ROOM_SUFFIX, ...Object.values(LIVE_ROOM_SUFFIXES), SENDER_ROOM_SUFFIX];

export const streamRoomOf = (roomId: string) => `${roomId}${STREAM_ROOM_SUFFIX}`;
export const liveRoomOf = (activityId: string, role: LiveRole) => `${activityId}${LIVE_ROOM_SUFFIXES[role]}`;
export const senderRoomOf = (activityId: string) => `${activityId}${SENDER_ROOM_SUFFIX}`;

/**
 * Internal rooms mark what a socket may do in an activity: JOIN_ROOM and LEAVE_ROOM reject them, and
 * CONNECTED_CLIENTS leaves them out. Also for values that are not strings: clients may send any value.
 */
export const isInternalRoom = (room: unknown): boolean => {
    return typeof room === 'string' && INTERNAL_ROOM_SUFFIXES.some((suffix) => room.endsWith(suffix));
};

/** The activity of a hosts room, `null` for other rooms */
export const activityOfHostsRoom = (room: string): string | null => {
    const suffix = LIVE_ROOM_SUFFIXES.host;
    return room.endsWith(suffix) ? room.slice(0, -suffix.length) : null;
};
