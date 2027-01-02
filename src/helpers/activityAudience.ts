import { isEqual } from 'es-toolkit/predicate';
import { Access, Activity } from '../../prisma/generated/client.js';
import type { ApiDocumentRootWithoutDocuments } from '../models/DocumentRoot.js';
import {
    accessToOthers,
    asDocumentRootAccess,
    candidateIdsOf,
    DocumentRootWithAllPermissions,
    NoneAccess,
    ownAccessResolver,
    RWAccess
} from './accessPolicy.js';
import { prepareDocumentRoot } from './prepareDocumentRoot.js';

/**
 * Who receives the records of an activity, with their own access to its root as access of a document root.
 * Members are the people with own access other than None, apart from its managers.
 */
export interface ActivityAudience {
    /** its owner and the admins */
    managers: Map<string, Access>;
    members: Map<string, Access>;
}

/**
 * How the audience of an activity changed by a change of its document root's access or of its owner:
 * who gained or lost access, and who keeps it with another own access.
 */
export interface ActivityAudienceChange {
    /** the activity after the change */
    activity: Activity;
    /** its document root after the change, with all permissions */
    documentRoot: ApiDocumentRootWithoutDocuments;
    /** the audience after the change */
    audience: ActivityAudience;
    gainedIds: string[];
    lostIds: string[];
    /** who kept access, with another own access, e.g. from RO to RW */
    changedIds: string[];
    /** who may now stream to the activity: managers, and members with write access to documents of others */
    gainedWriterIds: string[];
    /** who may no longer stream to the activity */
    lostWriterIds: string[];
    /** whether the access of the document root or its permissions changed */
    isRootChanged: boolean;
}

/** An activity with its access at one time, to compare before and after a change */
export interface ActivitySnapshot {
    activity: Activity;
    /** its document root with all permissions */
    documentRoot: ApiDocumentRootWithoutDocuments;
    audience: ActivityAudience;
    /** who may stream to it: its managers and the members who write documents of others */
    writerIds: Set<string>;
}

/** An activity is deleted with its root, so each activity has one */
type ActivityWithRoot = Activity & { documentRoot: DocumentRootWithAllPermissions };

export const snapshotOf = (
    { documentRoot, ...activity }: ActivityWithRoot,
    adminIds: string[],
    allUserIds: string[]
): ActivitySnapshot => {
    const resolveOwnAccess = ownAccessResolver(documentRoot);
    const ownAccessOf = (userId: string) => asDocumentRootAccess(resolveOwnAccess(userId));

    const managerIds = [...(activity.ownerId ? [activity.ownerId] : []), ...adminIds];
    const memberIds = [...new Set(candidateIdsOf(documentRoot, allUserIds))].filter(
        (userId) => !managerIds.includes(userId) && !NoneAccess.has(ownAccessOf(userId))
    );
    const memberWriterIds = memberIds.filter((userId) =>
        RWAccess.has(accessToOthers(ownAccessOf(userId), documentRoot.sharedAccess))
    );
    return {
        activity: activity,
        documentRoot: prepareDocumentRoot(documentRoot),
        audience: {
            managers: new Map(managerIds.map((userId) => [userId, ownAccessOf(userId)])),
            members: new Map(memberIds.map((userId) => [userId, ownAccessOf(userId)]))
        },
        writerIds: new Set([...managerIds, ...memberWriterIds])
    };
};

/** `undefined` for people without access */
export const ownAccessIn = (audience: ActivityAudience, userId: string): Access | undefined => {
    return audience.managers.get(userId) ?? audience.members.get(userId);
};

export const compareSnapshots = (
    before: ActivitySnapshot,
    after: ActivitySnapshot
): ActivityAudienceChange => {
    const everyoneBefore = [...before.audience.managers.keys(), ...before.audience.members.keys()];
    const everyoneAfter = [...after.audience.managers.keys(), ...after.audience.members.keys()];
    return {
        activity: after.activity,
        documentRoot: after.documentRoot,
        audience: after.audience,
        gainedIds: everyoneAfter.filter((userId) => !ownAccessIn(before.audience, userId)),
        lostIds: everyoneBefore.filter((userId) => !ownAccessIn(after.audience, userId)),
        changedIds: everyoneAfter.filter((userId) => {
            const accessBefore = ownAccessIn(before.audience, userId);
            return !!accessBefore && accessBefore !== ownAccessIn(after.audience, userId);
        }),
        gainedWriterIds: [...after.writerIds].filter((userId) => !before.writerIds.has(userId)),
        lostWriterIds: [...before.writerIds].filter((userId) => !after.writerIds.has(userId)),
        isRootChanged: !isEqual(before.documentRoot, after.documentRoot)
    };
};

export const isChanged = (change: ActivityAudienceChange): boolean => {
    const changedUserIds = [
        change.gainedIds,
        change.lostIds,
        change.changedIds,
        change.gainedWriterIds,
        change.lostWriterIds
    ].flat();
    return change.isRootChanged || changedUserIds.length > 0;
};
