import {
    type ActivityAudience,
    type ApiActivity,
    prepareActivity,
    withoutNonePermissions
} from '../models/Activity.js';
import { type ActivityMemberChange, type ApiDocumentRootWithoutDocuments } from '../models/DocumentRoot.js';
import { streamRoomOf } from '../routes/event-handlers/streamUpdate.handler.js';
import { IoRoom } from '../routes/socketEvents.js';
import { IoEvent, type NewRecord, type Notification, RecordType } from '../routes/socketEventTypes.js';
import { joinRoom, leaveRoom } from '../socketIoServer.js';

// The socket notifications and socket room changes of activities (#80).
// Not in the Activity model: importing IoRoom there would be circular, as for readerRooms.

/**
 * Activity records go to resolved users, never to group rooms: a group member with a user permission None
 * must not get the activity. Managers get `canManage: true`, members `false`.
 */
export const activityRecordNotifications = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    activity: ApiActivity,
    audience: ActivityAudience
): Notification[] => {
    return toManagersAndMembers(
        event,
        { type: RecordType.Activity, record: { ...activity, canManage: true } },
        { type: RecordType.Activity, record: { ...activity, canManage: false } },
        audience
    );
};

export const activityDeletedNotifications = (id: string, audience: ActivityAudience): Notification[] => {
    const to = [...managerRooms(audience), ...audience.memberIds];
    return [
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.Activity, id: id }, to: to },
        // open pages of the activity notice that its content is gone (R4)
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.DocumentRoot, id: id }, to: to }
    ];
};

/** The changed root of an activity: with all permissions for its managers, without those with access None for members */
export const activityRootNotifications = (
    documentRoot: ApiDocumentRootWithoutDocuments,
    audience: ActivityAudience
): Notification[] => {
    return toManagersAndMembers(
        IoEvent.CHANGED_RECORD,
        { type: RecordType.DocumentRoot, record: documentRoot },
        { type: RecordType.DocumentRoot, record: withoutNonePermissions(documentRoot) },
        audience
    );
};

/** Gaining access to an activity counts as a new activity for that person, losing it as a deleted one (R9, R10). */
export const activityMemberNotifications = (change: ActivityMemberChange | null): Notification[] => {
    if (!change) {
        return [];
    }
    const notifications: Notification[] = [];
    if (change.gainedIds.length > 0) {
        notifications.push({
            event: IoEvent.NEW_RECORD,
            message: { type: RecordType.Activity, record: prepareActivity(change.activity, false) },
            to: change.gainedIds
        });
    }
    if (change.lostIds.length > 0) {
        notifications.push({
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.Activity, id: change.activity.id },
            to: change.lostIds
        });
    }
    return notifications;
};

/**
 * Starts or stops the streams of members whose write access changed, and removes those who lost access
 * from the activity's socket room. All sockets of a gained writer join the stream room, also those not in the room:
 * socket.io cannot address the intersection, and `JOIN_ROOM` sets the stream room anew.
 */
export const updateActivitySockets = (change: ActivityMemberChange | null) => {
    if (!change) {
        return;
    }
    joinRoom(change.gainedWriterIds, streamRoomOf(change.activity.id));
    leaveRoom(change.lostWriterIds, streamRoomOf(change.activity.id));
    leaveRoom(change.lostIds, change.activity.id);
};

/** Removes every socket from the socket rooms of a deleted activity, streams first: they are found through the activity's room. */
export const closeActivity = (id: string) => {
    leaveRoom(id, streamRoomOf(id));
    leaveRoom(id, id);
};

const managerRooms = (audience: ActivityAudience): string[] => {
    return audience.ownerId ? [audience.ownerId, IoRoom.ADMIN] : [IoRoom.ADMIN];
};

const toManagersAndMembers = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    forManagers: NewRecord<RecordType>,
    forMembers: NewRecord<RecordType>,
    audience: ActivityAudience
): Notification[] => {
    const managers: Notification = { event: event, message: forManagers, to: managerRooms(audience) };
    if (audience.memberIds.length === 0) {
        return [managers];
    }
    return [managers, { event: event, message: forMembers, to: audience.memberIds }];
};
