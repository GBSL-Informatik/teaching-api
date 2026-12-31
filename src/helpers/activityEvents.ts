import { type Access, type Activity } from '../../prisma/generated/client.js';
import { prepareActivity, withoutNonePermissions } from '../models/Activity.js';
import {
    type ActivityAudience,
    type ActivityAudienceChange,
    type ApiDocumentRootWithoutDocuments
} from '../models/DocumentRoot.js';
import { streamRoomOf } from '../routes/event-handlers/streamUpdate.handler.js';
import { IoEvent, type NewRecord, type Notification, RecordType } from '../routes/socketEventTypes.js';
import { joinRoom, leaveRoom } from '../socketIoServer.js';

// The socket notifications and socket room changes of activities (#80).
// Not in the Activity model: importing the socket server there would be circular.

/**
 * Activity records go to resolved users, never to group rooms: a group member with a user permission None
 * must not get the activity. Managers get `canManage: true`, members `false`, everyone their own access.
 */
export const activityRecordNotifications = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    activity: Activity,
    audience: ActivityAudience
): Notification[] => {
    return recordsTo(event, activity, audience, everyoneIn(audience));
};

export const activityDeletedNotifications = (id: string, audience: ActivityAudience): Notification[] => {
    const to = everyoneIn(audience);
    return withUsers([
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.Activity, id: id }, to: to },
        // open pages of the activity notice that its content is gone (R4)
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.DocumentRoot, id: id }, to: to }
    ]);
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

/**
 * Gaining access to an activity counts as a new activity for that person, losing it as a deleted one (R9, R10).
 * Who keeps access with another own access gets the changed activity (#85).
 */
export const activityAccessNotifications = (change: ActivityAudienceChange | null): Notification[] => {
    if (!change) {
        return [];
    }
    return audienceChangeNotifications(change, change.changedIds);
};

/** A renamed or transferred activity (#86): everyone who keeps access gets the changed activity. */
export const activityUpdateNotifications = (change: ActivityAudienceChange | null): Notification[] => {
    if (!change) {
        return [];
    }
    const keptIds = everyoneIn(change.audience).filter((userId) => !change.gainedIds.includes(userId));
    return audienceChangeNotifications(change, keptIds);
};

/**
 * Starts or stops the streams of members whose write access changed, and removes those who lost access
 * from the activity's socket room. All sockets of a gained writer join the stream room, also those not in the room:
 * socket.io cannot address the intersection, and `JOIN_ROOM` sets the stream room anew.
 */
export const updateActivitySockets = (change: ActivityAudienceChange | null) => {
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

const everyoneIn = (audience: ActivityAudience): string[] => {
    return [...audience.managers.keys(), ...audience.members.keys()];
};

const audienceChangeNotifications = (
    change: ActivityAudienceChange,
    changedIds: string[]
): Notification[] => {
    const { activity, audience } = change;
    return withUsers([
        ...recordsTo(IoEvent.NEW_RECORD, activity, audience, change.gainedIds),
        ...recordsTo(IoEvent.CHANGED_RECORD, activity, audience, changedIds),
        {
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.Activity, id: activity.id },
            to: change.lostIds
        }
    ]);
};

/** The records for these users: with `canManage` and the own access of each one */
const recordsTo = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    activity: Activity,
    audience: ActivityAudience,
    userIds: string[]
): Notification[] => {
    return [
        ...recordsByAccess(event, activity, true, only(audience.managers, userIds)),
        ...recordsByAccess(event, activity, false, only(audience.members, userIds))
    ];
};

const only = (accesses: Map<string, Access>, userIds: string[]): Map<string, Access> => {
    return new Map([...accesses].filter(([userId]) => userIds.includes(userId)));
};

/** One record per own access: a record tells the user who receives it their own access (#85) */
const recordsByAccess = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    activity: Activity,
    canManage: boolean,
    accesses: Map<string, Access>
): Notification[] => {
    const userIdsByAccess = new Map<Access, string[]>();
    accesses.forEach((access, userId) => {
        userIdsByAccess.set(access, [...(userIdsByAccess.get(access) ?? []), userId]);
    });
    return [...userIdsByAccess].map(([access, userIds]) => ({
        event: event,
        message: { type: RecordType.Activity, record: prepareActivity(activity, canManage, access) },
        to: userIds
    }));
};

const toManagersAndMembers = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    forManagers: NewRecord<RecordType>,
    forMembers: NewRecord<RecordType>,
    audience: ActivityAudience
): Notification[] => {
    return withUsers([
        { event: event, message: forManagers, to: [...audience.managers.keys()] },
        { event: event, message: forMembers, to: [...audience.members.keys()] }
    ]);
};

/** Leaves out notifications for nobody, e.g. when no one lost access */
const withUsers = (notifications: Notification[]): Notification[] => {
    return notifications.filter((notification) => notification.to.length > 0);
};
