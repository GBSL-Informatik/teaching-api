import { type Access, type Activity } from '../../prisma/generated/client.js';
import { prepareActivity, withoutNonePermissions } from '../models/Activity.js';
import { type ApiDocumentRootWithoutDocuments } from '../models/DocumentRoot.js';
import { IoEvent, type NewRecord, type Notification, RecordType } from '../routes/socketEventTypes.js';
import { streamRoomOf } from '../routes/socketRooms.js';
import { joinRoom, leaveRoom, updateLiveRoles } from '../socketIoServer.js';
import { liveAccess, NO_LIVE_ACCESS } from './accessPolicy.js';
import { type ActivityAudience, type ActivityAudienceChange, ownAccessIn } from './activityAudience.js';

// The socket notifications and socket room changes of activities.
// Not in the Activity model: importing the socket server there would be circular.

/**
 * For each change of who has access to activities: applies it to the open sockets at once,
 * and returns the notifications about it for `res.notifications`.
 */
export const applyActivityChanges = (changes: ActivityAudienceChange[]): Notification[] => {
    changes.forEach(updateActivitySockets);
    return changes.flatMap(activityAccessNotifications);
};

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
    return [
        { event: IoEvent.DELETED_RECORD, message: { type: RecordType.Activity, id: id }, to: to },
        // open pages of the activity notice that its content is gone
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

/**
 * Gaining access to an activity counts as a new activity for that person, losing it as a deleted one.
 * Who keeps access with another own access gets the changed activity. The changed root goes to
 * everyone with access, an unchanged one only to those whose own access changed: clients take their permissions from it.
 */
const activityAccessNotifications = (change: ActivityAudienceChange): Notification[] => {
    return audienceChangeNotifications(change, change.changedIds);
};

/**
 * A renamed or transferred activity: everyone who keeps access gets the changed activity, and the changed root,
 * since a transfer replaces the new owner's permission.
 */
export const activityUpdateNotifications = (change: ActivityAudienceChange): Notification[] => {
    const keptIds = everyoneIn(change.audience).filter((userId) => !change.gainedIds.includes(userId));
    return audienceChangeNotifications(change, keptIds);
};

/**
 * Starts or stops the streams of members whose write access changed, and removes those who lost access
 * from the activity's socket room. All sockets of a gained writer join the stream room, also those not in the room:
 * socket.io cannot address the intersection, and `JOIN_ROOM` sets the stream room anew.
 * The live channel checks everyone taking part: a transfer can end the host role of the previous owner
 * without changing their own access.
 */
export const updateActivitySockets = (change: ActivityAudienceChange) => {
    joinRoom(change.gainedWriterIds, streamRoomOf(change.activity.id));
    leaveRoom(change.lostWriterIds, streamRoomOf(change.activity.id));
    leaveRoom(change.lostIds, change.activity.id);
    const { activity, audience } = change;
    updateLiveRoles(activity.id, (user) => liveAccess(user, activity, ownAccessIn(audience, user.id)));
};

/** Removes every socket from the socket rooms of a deleted activity, streams first: they are found through the activity's room. */
export const closeActivity = (id: string) => {
    leaveRoom(id, streamRoomOf(id));
    leaveRoom(id, id);
    updateLiveRoles(id, () => NO_LIVE_ACCESS);
};

const everyoneIn = (audience: ActivityAudience): string[] => {
    return [...audience.managers.keys(), ...audience.members.keys()];
};

const audienceChangeNotifications = (
    change: ActivityAudienceChange,
    changedIds: string[]
): Notification[] => {
    const { activity, audience } = change;
    const rootAudience = change.isRootChanged
        ? audience
        : audienceOf(audience, [...change.gainedIds, ...changedIds]);
    return [
        ...recordsTo(IoEvent.NEW_RECORD, activity, audience, change.gainedIds),
        ...recordsTo(IoEvent.CHANGED_RECORD, activity, audience, changedIds),
        {
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.Activity, id: activity.id },
            to: change.lostIds
        },
        ...activityRootNotifications(change.documentRoot, rootAudience)
    ];
};

/** The records for these users: with `canManage` and the own access of each one */
const recordsTo = (
    event: IoEvent.NEW_RECORD | IoEvent.CHANGED_RECORD,
    activity: Activity,
    audience: ActivityAudience,
    userIds: string[]
): Notification[] => {
    const { managers, members } = audienceOf(audience, userIds);
    return [
        ...recordsByAccess(event, activity, true, managers),
        ...recordsByAccess(event, activity, false, members)
    ];
};

/** Only these users of the audience */
const audienceOf = (audience: ActivityAudience, userIds: string[]): ActivityAudience => {
    return { managers: only(audience.managers, userIds), members: only(audience.members, userIds) };
};

const only = (accesses: Map<string, Access>, userIds: string[]): Map<string, Access> => {
    return new Map([...accesses].filter(([userId]) => userIds.includes(userId)));
};

/** One record per own access: a record tells the user who receives it their own access */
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
    return [
        { event: event, message: forManagers, to: [...audience.managers.keys()] },
        { event: event, message: forMembers, to: [...audience.members.keys()] }
    ];
};
