import { type ApiDocumentRootWithoutDocuments, type RoomMemberChange } from '../models/DocumentRoot.js';
import { type ApiRoom, prepareRoom, type RoomAudience, withoutNonePermissions } from '../models/Room.js';
import { streamRoomOf } from '../routes/event-handlers/streamUpdate.handler.js';
import { IoRoom } from '../routes/socketEvents.js';
import { IoEvent, type Notification, RecordType } from '../routes/socketEventTypes.js';
import { leaveRoom } from '../socketIoServer.js';

// not in the Room model: importing IoRoom there would be circular, as for readerRooms
/**
 * Room records go to resolved users, never to group rooms: a group member with a user permission None
 * must not get the room (#80). Managers get `canManage: true`, members `false`.
 */
export const roomRecordNotifications = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    room: ApiRoom,
    audience: RoomAudience
): Notification[] => {
    const managers: Notification = {
        event: event,
        message: { type: RecordType.Room, record: { ...room, canManage: true } },
        to: managerRooms(audience)
    };
    if (audience.memberIds.length === 0) {
        return [managers];
    }
    const members: Notification = {
        event: event,
        message: { type: RecordType.Room, record: { ...room, canManage: false } },
        to: audience.memberIds
    };
    return [managers, members];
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
    const managers: Notification = {
        event: IoEvent.CHANGED_RECORD,
        message: { type: RecordType.DocumentRoot, record: documentRoot },
        to: managerRooms(audience)
    };
    if (audience.memberIds.length === 0) {
        return [managers];
    }
    const members: Notification = {
        event: IoEvent.CHANGED_RECORD,
        message: { type: RecordType.DocumentRoot, record: withoutNonePermissions(documentRoot) },
        to: audience.memberIds
    };
    return [managers, members];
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

/** Stops the stream of members who may no longer write, and removes those who lost access from the room. */
export const removeLostMembers = (change: RoomMemberChange | null) => {
    if (!change) {
        return;
    }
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
