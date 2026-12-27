import { type ApiDocumentRootWithoutDocuments, type RoomMemberChange } from '../models/DocumentRoot.js';
import { type ApiRoom, prepareRoom, type RoomAudience, withoutNonePermissions } from '../models/Room.js';
import { streamRoomOf } from '../routes/event-handlers/streamUpdate.handler.js';
import { IoRoom } from '../routes/socketEvents.js';
import { IoEvent, type NewRecord, type Notification, RecordType } from '../routes/socketEventTypes.js';
import { joinRoom, leaveRoom } from '../socketIoServer.js';

// The socket notifications and socket room changes of rooms (#80).
// Not in the Room model: importing IoRoom there would be circular, as for readerRooms.

/**
 * Room records go to resolved users, never to group rooms: a group member with a user permission None
 * must not get the room. Managers get `canManage: true`, members `false`.
 */
export const roomRecordNotifications = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    room: ApiRoom,
    audience: RoomAudience
): Notification[] => {
    return toManagersAndMembers(
        event,
        { type: RecordType.Room, record: { ...room, canManage: true } },
        { type: RecordType.Room, record: { ...room, canManage: false } },
        audience
    );
};

export const roomDeletedNotifications = (id: string, audience: RoomAudience): Notification[] => {
    const to = [...managerRooms(audience), ...audience.memberIds];
    return [
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.Room, id: id }, to: to },
        // open pages of the room notice that its content is gone (R4)
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.DocumentRoot, id: id }, to: to }
    ];
};

/** The changed root of a room: with all permissions for its managers, without those with access None for members */
export const roomRootNotifications = (
    documentRoot: ApiDocumentRootWithoutDocuments,
    audience: RoomAudience
): Notification[] => {
    return toManagersAndMembers(
        IoEvent.CHANGED_RECORD,
        { type: RecordType.DocumentRoot, record: documentRoot },
        { type: RecordType.DocumentRoot, record: withoutNonePermissions(documentRoot) },
        audience
    );
};

/** Gaining access to a room counts as a new room for that person, losing it as a deleted one (R9, R10). */
export const roomMemberNotifications = (change: RoomMemberChange | null): Notification[] => {
    if (!change) {
        return [];
    }
    const notifications: Notification[] = [];
    if (change.gainedIds.length > 0) {
        notifications.push({
            event: IoEvent.NEW_RECORD,
            message: { type: RecordType.Room, record: prepareRoom(change.room, false) },
            to: change.gainedIds
        });
    }
    if (change.lostIds.length > 0) {
        notifications.push({
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.Room, id: change.room.id },
            to: change.lostIds
        });
    }
    return notifications;
};

/**
 * Starts or stops the streams of members whose write access changed, and removes those who lost access
 * from the room. All sockets of a gained writer join the stream room, also those not in the room:
 * socket.io cannot address the intersection, and `JOIN_ROOM` sets the stream room anew.
 */
export const updateRoomSockets = (change: RoomMemberChange | null) => {
    if (!change) {
        return;
    }
    joinRoom(change.gainedWriterIds, streamRoomOf(change.room.id));
    leaveRoom(change.lostWriterIds, streamRoomOf(change.room.id));
    leaveRoom(change.lostIds, change.room.id);
};

/** Removes every socket from a deleted room, streams first: they are found through the room itself. */
export const closeRoom = (id: string) => {
    leaveRoom(id, streamRoomOf(id));
    leaveRoom(id, id);
};

const managerRooms = (audience: RoomAudience): string[] => {
    return audience.ownerId ? [audience.ownerId, IoRoom.ADMIN] : [IoRoom.ADMIN];
};

const toManagersAndMembers = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    forManagers: NewRecord<RecordType>,
    forMembers: NewRecord<RecordType>,
    audience: RoomAudience
): Notification[] => {
    const managers: Notification = { event: event, message: forManagers, to: managerRooms(audience) };
    if (audience.memberIds.length === 0) {
        return [managers];
    }
    return [managers, { event: event, message: forMembers, to: audience.memberIds }];
};
