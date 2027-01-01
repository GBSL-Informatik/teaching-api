import { Access, User } from '../../prisma/generated/client.js';
import { hasElevatedAccess, Role } from '../models/User.js';

export const NoneAccess = new Set<Access | undefined>([
    Access.None_DocumentRoot,
    Access.None_User,
    Access.None_StudentGroup
]);
export const RWAccess = new Set<Access | undefined>([
    Access.RW_DocumentRoot,
    Access.RW_User,
    Access.RW_StudentGroup
]);
export const ROAccess = new Set<Access | undefined>([
    Access.RO_DocumentRoot,
    Access.RO_User,
    Access.RO_StudentGroup
]);

export const AccessLevels = new Map<Access, number>([
    [Access.RO_DocumentRoot, 0],
    [Access.RW_DocumentRoot, 1],
    [Access.None_DocumentRoot, 2],
    [Access.RO_StudentGroup, 3],
    [Access.RW_StudentGroup, 4],
    [Access.None_StudentGroup, 5],
    [Access.RO_User, 6],
    [Access.RW_User, 7],
    [Access.None_User, 8]
]);

const AccessLevelsInverse = new Map<number, Access>([
    [0, Access.RO_DocumentRoot],
    [1, Access.RW_DocumentRoot],
    [2, Access.None_DocumentRoot],
    [3, Access.RO_StudentGroup],
    [4, Access.RW_StudentGroup],
    [5, Access.None_StudentGroup],
    [6, Access.RO_User],
    [7, Access.RW_User],
    [8, Access.None_User]
]);

export const asDocumentRootAccess = (access?: Access) => {
    if (!access) {
        return Access.RW_DocumentRoot;
    }
    return AccessLevelsInverse.get(AccessLevels.get(access)! % 3)!;
};

export const asGroupAccess = (access: Access) => {
    return AccessLevelsInverse.get((AccessLevels.get(access)! % 3) + 3)!;
};

export const asUserAccess = (access: Access) => {
    return AccessLevelsInverse.get((AccessLevels.get(access)! % 3) + 6)!;
};

/** The winning permission of a person: user over group over document root, None over RW over RO on one level. */
export const highestAccess = (permissions: Set<Access>): Access => {
    if (permissions.size === 0) {
        return Access.RO_DocumentRoot;
    }
    return [...permissions].sort((a, b) => AccessLevels.get(b)! - AccessLevels.get(a)!)[0];
};

/** The own access of a person to a document root, from the root's access and the person's own group and user permissions. */
export const ownAccess = (documentRoot: {
    access: Access;
    rootGroupPermissions: { access: Access }[];
    rootUserPermissions: { access: Access }[];
}): Access => {
    return highestAccess(
        new Set([
            documentRoot.access,
            ...documentRoot.rootGroupPermissions.map((p) => p.access),
            ...documentRoot.rootUserPermissions.map((p) => p.access)
        ])
    );
};

/** Managers of an activity: its owner and admins. */
export const canManageActivity = (actor: User, activity: { ownerId: string | null }): boolean => {
    return actor.role === Role.ADMIN || activity.ownerId === actor.id;
};

/** What a person may do in the live channel of an activity */
export interface LiveAccess {
    /** join as member: receives messages to members */
    member: boolean;
    /** send to the screens, as member */
    sender: boolean;
    /** join as screen: receives messages to screens and sends to members */
    screen: boolean;
}

export const NO_LIVE_ACCESS: LiveAccess = { member: false, sender: false, screen: false };

/**
 * Only the own access decides, not the shared access or the role in a student group. The owner always
 * opens a screen, other teachers and admins need own access RW.
 */
export const liveAccess = (
    actor: Pick<User, 'id' | 'role'>,
    activity: { ownerId: string | null },
    ownAccess: Access | undefined
): LiveAccess => {
    const canRead = !!ownAccess && !NoneAccess.has(ownAccess);
    const canWrite = RWAccess.has(ownAccess);
    return {
        member: canRead,
        sender: canWrite,
        screen: activity.ownerId === actor.id || (canWrite && hasElevatedAccess(actor.role))
    };
};

/** What a person may do with documents of others: the stricter of their own and the shared access. */
export const accessToOthers = (ownAccess: Access, sharedAccess: Access): Access => {
    const accesses = [asDocumentRootAccess(ownAccess), asDocumentRootAccess(sharedAccess)];
    if (accesses.includes(Access.None_DocumentRoot)) {
        return Access.None_DocumentRoot;
    }
    if (accesses.includes(Access.RO_DocumentRoot)) {
        return Access.RO_DocumentRoot;
    }
    return Access.RW_DocumentRoot;
};
