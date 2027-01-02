import {
    Access,
    Activity,
    DocumentRoot as DbDocumentRoot,
    Document,
    PrismaClient,
    RootGroupPermission,
    RootUserPermission,
    User
} from '../../prisma/generated/client.js';
import {
    accessToOthers,
    asDocumentRootAccess,
    asGroupAccess,
    asUserAccess,
    canManageActivity,
    highestAccess,
    NoneAccess,
    ownAccess,
    RWAccess
} from '../helpers/accessPolicy.js';
import prisma from '../prisma.js';
import { HTTP400Error, HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import { ApiDocument } from './Document.js';
import type { ApiGroupPermission } from './RootGroupPermission.js';
import type { ApiUserPermission } from './RootUserPermission.js';
import { hasElevatedAccess, Role, whereStudentGroupAccess } from './User.js';

export type ApiDocumentRoot = DbDocumentRoot & {
    documents: ApiDocument[];
    userPermissions: ApiUserPermission[];
    groupPermissions: ApiGroupPermission[];
};

type Permissions = {
    id: string;
    access: Access;
    sharedAccess: Access;
    userPermissions: ApiUserPermission[];
    groupPermissions: ApiGroupPermission[];
};

export type ApiDocumentRootWithoutDocuments = Omit<ApiDocumentRoot, 'documents'>;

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
}

/** The audience of an activity, and who may stream to it: its managers and the members who write documents of others */
interface ActivityAccesses {
    audience: ActivityAudience;
    writerIds: Set<string>;
}

export interface AccessChange<T> {
    model: T;
    /** `null` for document roots without an activity */
    activityChange: ActivityAudienceChange | null;
}

export interface GroupAccessChange<T> {
    model: T;
    /** the activities whose audience or writers changed */
    activityChanges: ActivityAudienceChange[];
}

export type AccessCheckableDocumentRoot = DbDocumentRoot & {
    rootGroupPermissions: RootGroupPermission[];
    rootUserPermissions: RootUserPermission[];
};

export type AccessCheckableDocumentRootWithDocuments = AccessCheckableDocumentRoot & {
    documents: Document[];
};

export interface Config {
    access?: Access; // Access level of document root
    sharedAccess?: Access; // Access level of shared documents
    userPermissions?: Omit<ApiUserPermission, 'id'>[];
    groupPermissions?: Omit<ApiGroupPermission, 'id'>[];
}

export interface UpdateConfig {
    access?: Access;
    sharedAccess?: Access;
}

const prepareGroupPermission = (
    permission: Omit<RootGroupPermission, 'documentRootId'>
): ApiGroupPermission => {
    return { id: permission.id, access: permission.access, groupId: permission.studentGroupId };
};

const prepareUserPermission = (permission: Omit<RootUserPermission, 'documentRootId'>): ApiUserPermission => {
    return { id: permission.id, access: permission.access, userId: permission.userId };
};

export const prepareDocumentRoot = (
    documentRoot: DbDocumentRoot & {
        rootUserPermissions: RootUserPermission[];
        rootGroupPermissions: RootGroupPermission[];
    }
): ApiDocumentRootWithoutDocuments => {
    return {
        id: documentRoot.id,
        access: documentRoot.access,
        sharedAccess: documentRoot.sharedAccess,
        userPermissions: documentRoot.rootUserPermissions.map((p) => prepareUserPermission(p)),
        groupPermissions: documentRoot.rootGroupPermissions.map((p) => prepareGroupPermission(p))
    };
};

/** People who may receive documents of a document root: everyone connected, or the listed users. */
export interface Readers {
    everyone: boolean;
    userIds: string[];
}

const WITH_ALL_PERMISSIONS = {
    rootUserPermissions: true,
    rootGroupPermissions: {
        include: { studentGroup: { select: { users: { select: { userId: true } } } } }
    }
} as const;

type DocumentRootWithAllPermissions = DbDocumentRoot & {
    rootUserPermissions: RootUserPermission[];
    rootGroupPermissions: (RootGroupPermission & { studentGroup: { users: { userId: string }[] } })[];
};

/** Resolves the own access of each person: the user permission, otherwise the group permission, otherwise the root's. */
const ownAccessResolver = (documentRoot: DocumentRootWithAllPermissions) => {
    const groupAccesses = new Map<string, Access[]>();
    documentRoot.rootGroupPermissions.forEach((permission) => {
        permission.studentGroup.users.forEach(({ userId }) => {
            groupAccesses.set(userId, [...(groupAccesses.get(userId) ?? []), permission.access]);
        });
    });
    const userAccesses = new Map(documentRoot.rootUserPermissions.map((p) => [p.userId, p.access]));

    return (userId: string): Access => {
        const userAccess = userAccesses.get(userId);
        return highestAccess(
            new Set([
                documentRoot.access,
                ...(groupAccesses.get(userId) ?? []),
                ...(userAccess ? [userAccess] : [])
            ])
        );
    };
};

/** Only with access None on the root, those with a permission are all who may have access. */
const needsAllUsers = (documentRoot: DbDocumentRoot): boolean => !NoneAccess.has(documentRoot.access);

/** Everyone who may have access: `allUserIds` is only read if `needsAllUsers` */
const candidateIdsOf = (documentRoot: DocumentRootWithAllPermissions, allUserIds: string[]): string[] => {
    if (needsAllUsers(documentRoot)) {
        return allUserIds;
    }
    return [
        ...documentRoot.rootUserPermissions.map((p) => p.userId),
        ...documentRoot.rootGroupPermissions.flatMap((p) => p.studentGroup.users.map((u) => u.userId))
    ];
};

/** a new value each time: the maps of an audience must not be shared between activities */
const noActivityAccesses = (): ActivityAccesses => ({
    audience: { managers: new Map(), members: new Map() },
    writerIds: new Set()
});

const activityAccessesOf = (
    activity: Activity,
    documentRoot: DocumentRootWithAllPermissions,
    adminIds: string[],
    allUserIds: string[]
): ActivityAccesses => {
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

const compareAccesses = (
    activity: Activity,
    before: ActivityAccesses,
    after: ActivityAccesses
): Omit<ActivityAudienceChange, 'documentRoot'> => {
    const everyoneBefore = [...before.audience.managers.keys(), ...before.audience.members.keys()];
    const everyoneAfter = [...after.audience.managers.keys(), ...after.audience.members.keys()];
    return {
        activity: activity,
        audience: after.audience,
        gainedIds: everyoneAfter.filter((userId) => !ownAccessIn(before.audience, userId)),
        lostIds: everyoneBefore.filter((userId) => !ownAccessIn(after.audience, userId)),
        changedIds: everyoneAfter.filter((userId) => {
            const accessBefore = ownAccessIn(before.audience, userId);
            return !!accessBefore && accessBefore !== ownAccessIn(after.audience, userId);
        }),
        gainedWriterIds: [...after.writerIds].filter((userId) => !before.writerIds.has(userId)),
        lostWriterIds: [...before.writerIds].filter((userId) => !after.writerIds.has(userId))
    };
};

const isChanged = (change: ActivityAudienceChange): boolean => {
    return [
        change.gainedIds,
        change.lostIds,
        change.changedIds,
        change.gainedWriterIds,
        change.lostWriterIds
    ].some((userIds) => userIds.length > 0);
};

const { ADMIN_USER_GROUP_ID } = process.env;
const ADMIN_USER_GROUP = {
    id: null as string | null,
    checked: !ADMIN_USER_GROUP_ID
};

function DocumentRoot(db: PrismaClient['documentRoot']) {
    return Object.assign(db, {
        async findModel(actor: User, id: string): Promise<ApiDocumentRoot | null> {
            const documentRoot = (await prisma.view_UsersDocuments.findUnique({
                where: { id_userId: { id: id, userId: actor.id } }
            })) as ApiDocumentRoot | null;
            if (!documentRoot) {
                /**
                 * The view returns no row when the user has no documents they may see in the requested document root,
                 * e.g. only documents of others with own access None. In this case, we have to load the document root directly.
                 */
                const docRoot = await db.findUnique({
                    where: { id: id },
                    include: {
                        rootUserPermissions: { where: { userId: actor.id } },
                        rootGroupPermissions: {
                            where: { studentGroup: { users: { some: { userId: actor.id } } } }
                        }
                    }
                });
                if (!docRoot) {
                    return null;
                }
                return {
                    ...docRoot,
                    documents: [],
                    userPermissions: docRoot.rootUserPermissions.map((p) => prepareUserPermission(p)),
                    groupPermissions: docRoot.rootGroupPermissions.map((p) => prepareGroupPermission(p))
                };
            }
            delete (documentRoot as any).userId;
            return documentRoot;
        },
        async findManyModels(
            actorId: string,
            ids: string[],
            config: {
                ignoreMissingRoots?: boolean;
                documentType?: string;
            } = {}
        ): Promise<ApiDocumentRoot[] | null> {
            if (!actorId) {
                throw new HTTP403Error('Not authorized');
            }
            const documentRoots = (await prisma.view_UsersDocuments.findMany({
                where: { id: { in: ids }, userId: actorId },
                relationLoadStrategy: 'query'
            })) as unknown as ApiDocumentRoot[];
            const response = documentRoots
                .filter((docRoot) => docRoot !== null)
                .map((docRoot) => {
                    delete (docRoot as any).userId;
                    if (config.documentType) {
                        docRoot.documents = docRoot.documents.filter(
                            (doc) => doc.type === config.documentType
                        );
                    }
                    return docRoot;
                });
            const missingDocumentRoots = ids.filter(
                (id) => !documentRoots.find((docRoot) => docRoot.id === id)
            );
            /**
             * The view returns no row for document roots without documents the user may see,
             * e.g. only documents of others with own access None. In this case, we have to load these documentRoots too.
             */
            if (missingDocumentRoots.length > 0 && !config.ignoreMissingRoots) {
                const docRoots = await db.findMany({
                    where: { id: { in: missingDocumentRoots } },
                    include: {
                        rootUserPermissions: { where: { userId: actorId } },
                        rootGroupPermissions: {
                            where: { studentGroup: { users: { some: { userId: actorId } } } }
                        }
                    }
                });
                response.push(
                    ...docRoots.map((docRoot) => ({
                        ...docRoot,
                        documents: [],
                        userPermissions: docRoot.rootUserPermissions.map((p) => prepareUserPermission(p)),
                        groupPermissions: docRoot.rootGroupPermissions.map((p) => prepareGroupPermission(p))
                    }))
                );
            }
            return response;
        },
        async createModel(id: string, config: Config = {}): Promise<ApiDocumentRootWithoutDocuments> {
            const groupPermissions = config.groupPermissions || [];
            const access = asDocumentRootAccess(config.access);
            if (!ADMIN_USER_GROUP.checked) {
                await this._checkAdminUserGroup();
            }
            if (
                access !== Access.RW_DocumentRoot &&
                ADMIN_USER_GROUP.id &&
                !groupPermissions.some((gp) => gp.groupId === ADMIN_USER_GROUP.id)
            ) {
                groupPermissions.push({ groupId: ADMIN_USER_GROUP.id, access: Access.RW_DocumentRoot });
            }
            const model = await db.create({
                data: {
                    id: id,
                    access: access,
                    sharedAccess: config.sharedAccess || Access.None_DocumentRoot,
                    /* 0 is falsey in JS (since TS strictNullChecks is on, `grouPermissions?.length > 0` is not valid) */
                    rootGroupPermissions: groupPermissions.length
                        ? {
                              createMany: {
                                  data: groupPermissions.map((p) => ({
                                      access: asGroupAccess(p.access),
                                      studentGroupId: p.groupId
                                  }))
                              }
                          }
                        : undefined,
                    rootUserPermissions: config.userPermissions?.length
                        ? {
                              createMany: {
                                  data: config.userPermissions.map((p) => ({
                                      ...p,
                                      access: asUserAccess(p.access)
                                  }))
                              }
                          }
                        : undefined
                },
                include: { rootGroupPermissions: true, rootUserPermissions: true }
            });

            return prepareDocumentRoot(model);
        },
        async updateModel(
            actor: User,
            id: string,
            data: UpdateConfig
        ): Promise<AccessChange<ApiDocumentRootWithoutDocuments>> {
            return this.changeAccess(actor, id, async () => {
                const model = await db.update({
                    where: { id: id },
                    data: { access: asDocumentRootAccess(data.access), sharedAccess: data.sharedAccess },
                    include: { rootGroupPermissions: true, rootUserPermissions: true }
                });
                return prepareDocumentRoot(model);
            });
        },
        /**
         * Runs `write`, which changes the access to the document root. The access to the root of an activity
         * is changed by its managers only, and the result tells who gained or lost access to the activity.
         */
        async changeAccess<T>(actor: User, id: string, write: () => Promise<T>): Promise<AccessChange<T>> {
            const activity = await prisma.activity.findUnique({ where: { id: id } });
            if (!activity) {
                return { model: await write(), activityChange: null };
            }
            if (!canManageActivity(actor, activity)) {
                throw new HTTP403Error('Not authorized');
            }

            const before = await this._findActivityAccesses([activity]);
            const model = await write();
            const [activityChange] = await this._activityChangesSince(before);
            if (!activityChange) {
                // deleted meanwhile: `null` would say the root has no activity, and send it to everyone
                throw new HTTP404Error('Activity not found');
            }
            return { model: model, activityChange: activityChange };
        },
        /**
         * Runs `write`, which changes who is in the student groups, and tells how the audience of the activities
         * with a permission for one of these groups changed. The caller checks that the actor may change the groups.
         */
        async changeGroupMembers<T>(
            groupIds: string[],
            write: () => Promise<T>
        ): Promise<GroupAccessChange<T>> {
            const activities = await prisma.activity.findMany({
                where: {
                    documentRoot: { rootGroupPermissions: { some: { studentGroupId: { in: groupIds } } } }
                }
            });
            const before = await this._findActivityAccesses(activities);
            const model = await write();
            const changes = await this._activityChangesSince(before);
            return { model: model, activityChanges: changes.filter(isChanged) };
        },
        async findActivityAudience(activity: Activity): Promise<ActivityAudience> {
            const accesses = await this._findActivityAccesses([activity]);
            return (accesses.get(activity.id) ?? noActivityAccesses()).audience;
        },
        /**
         * The access of the actor itself (document root, the actor's groups and user permission),
         * not the access of the students the actor administrates. `null` if the document root does not exist.
         */
        async findAccess(actor: User, id: string): Promise<Access | null> {
            const documentRoot = await db.findUnique({
                where: { id: id },
                select: {
                    access: true,
                    rootUserPermissions: { where: { userId: actor.id }, select: { access: true } },
                    rootGroupPermissions: {
                        where: { studentGroup: { users: { some: { userId: actor.id } } } },
                        select: { access: true }
                    }
                }
            });
            if (!documentRoot) {
                return null;
            }
            return ownAccess(documentRoot);
        },
        /**
         * Who may receive documents of the given author in this document root, live through sockets.
         * Without an author, only those who may read documents of others.
         */
        async findReaders(id: string, authorId?: string): Promise<Readers> {
            const documentRoot = await db.findUnique({ where: { id: id }, include: WITH_ALL_PERMISSIONS });
            if (!documentRoot) {
                return { everyone: false, userIds: [] };
            }
            const ownAccessOf = ownAccessResolver(documentRoot);
            const othersReaders = await this._findReadersOfOthers(documentRoot, ownAccessOf);
            if (!authorId) {
                return othersReaders;
            }

            const author = NoneAccess.has(ownAccessOf(authorId)) ? [] : [authorId];
            const teachers = await prisma.user.findMany({
                where: {
                    role: Role.TEACHER,
                    studentGroups: {
                        some: { isAdmin: true, studentGroup: { users: { some: { userId: authorId } } } }
                    }
                },
                select: { id: true }
            });
            return {
                everyone: othersReaders.everyone,
                userIds: [...author, ...teachers.map((t) => t.id), ...othersReaders.userIds]
            };
        },
        async getPermissions(actor: User, ids: string[]): Promise<Permissions[]> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            const permissions = await db.findMany({
                where: { id: { in: ids } },
                include: {
                    rootUserPermissions: {
                        select: { id: true, access: true, userId: true },
                        where:
                            actor.role === Role.ADMIN ? {} : { user: whereStudentGroupAccess(actor.id, true) }
                    },
                    rootGroupPermissions: {
                        select: { id: true, access: true, studentGroupId: true },
                        where:
                            actor.role === Role.ADMIN
                                ? {}
                                : { studentGroup: { users: { some: { userId: actor.id, isAdmin: true } } } }
                    },
                    activity: { select: { ownerId: true } }
                }
            });
            // members never receive the permissions of others
            const visible = permissions.filter((p) => !p.activity || canManageActivity(actor, p.activity));
            return visible.map((p) => ({
                id: p.id,
                access: p.access,
                sharedAccess: p.sharedAccess,
                userPermissions: p.rootUserPermissions.map(prepareUserPermission),
                groupPermissions: p.rootGroupPermissions.map(prepareGroupPermission)
            }));
        },
        async deleteModel(actor: User, id: string) {
            const record = await this.findModel(actor, id);
            if (!record) {
                throw new HTTP404Error('DocumentRoot not found');
            }
            if (actor.role !== Role.ADMIN) {
                throw new HTTP403Error('Not authorized');
            }
            // only deleting the activity tells its members and closes its socket rooms
            if (await prisma.activity.findUnique({ where: { id: id } })) {
                throw new HTTP400Error('Delete the activity instead');
            }

            const model = await db.delete({
                where: { id: id },
                include: {
                    rootGroupPermissions: { select: { access: true, studentGroupId: true } },
                    rootUserPermissions: { select: { access: true, userId: true } }
                }
            });
            return model;
        },
        async _findReadersOfOthers(
            documentRoot: DocumentRootWithAllPermissions,
            ownAccessOf: (userId: string) => Access
        ): Promise<Readers> {
            if (NoneAccess.has(documentRoot.sharedAccess)) {
                return { everyone: false, userIds: [] };
            }
            const someoneHasNoAccess =
                NoneAccess.has(documentRoot.access) ||
                documentRoot.rootUserPermissions.some((p) => NoneAccess.has(p.access)) ||
                documentRoot.rootGroupPermissions.some((p) => NoneAccess.has(p.access));
            if (!someoneHasNoAccess) {
                return { everyone: true, userIds: [] };
            }

            // excluding the rooms of those without access is not enough: a group room also holds its teachers
            const candidateIds = await this._findCandidateIds(documentRoot);
            const readerIds = candidateIds.filter(
                (userId) => !NoneAccess.has(accessToOthers(ownAccessOf(userId), documentRoot.sharedAccess))
            );
            return { everyone: false, userIds: [...new Set(readerIds)] };
        },
        async _findCandidateIds(documentRoot: DocumentRootWithAllPermissions): Promise<string[]> {
            const allUserIds = needsAllUsers(documentRoot) ? await this._findAllUserIds() : [];
            return candidateIdsOf(documentRoot, allUserIds);
        },
        async _findAllUserIds(): Promise<string[]> {
            return (await prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
        },
        /** How the accesses of these activities changed since `before`, leaving out activities deleted meanwhile */
        async _activityChangesSince(
            before: Map<string, ActivityAccesses>
        ): Promise<ActivityAudienceChange[]> {
            if (before.size === 0) {
                return [];
            }
            // the write may change the owner, and with it the managers
            const activities = await prisma.activity.findMany({ where: { id: { in: [...before.keys()] } } });
            const documentRoots = await this._findRootsWithAllPermissions(activities);
            const after = await this._accessesOf(activities, documentRoots);
            return activities.flatMap((activity) => {
                const documentRoot = documentRoots.get(activity.id);
                if (!documentRoot) {
                    return [];
                }
                const change = compareAccesses(
                    activity,
                    before.get(activity.id) ?? noActivityAccesses(),
                    after.get(activity.id) ?? noActivityAccesses()
                );
                return [{ ...change, documentRoot: prepareDocumentRoot(documentRoot) }];
            });
        },
        /** The accesses of each activity by its id, with a fixed number of queries however many activities */
        async _findActivityAccesses(activities: Activity[]): Promise<Map<string, ActivityAccesses>> {
            return this._accessesOf(activities, await this._findRootsWithAllPermissions(activities));
        },
        async _findRootsWithAllPermissions(
            activities: Activity[]
        ): Promise<Map<string, DocumentRootWithAllPermissions>> {
            if (activities.length === 0) {
                return new Map();
            }
            const documentRoots = await db.findMany({
                where: { id: { in: activities.map((activity) => activity.id) } },
                include: WITH_ALL_PERMISSIONS
            });
            return new Map(documentRoots.map((documentRoot) => [documentRoot.id, documentRoot]));
        },
        async _accessesOf(
            activities: Activity[],
            documentRoots: Map<string, DocumentRootWithAllPermissions>
        ): Promise<Map<string, ActivityAccesses>> {
            if (documentRoots.size === 0) {
                return new Map();
            }
            const admins = await prisma.user.findMany({ where: { role: Role.ADMIN }, select: { id: true } });
            const adminIds = admins.map((admin) => admin.id);
            const allUserIds = [...documentRoots.values()].some(needsAllUsers)
                ? await this._findAllUserIds()
                : [];
            return new Map(
                activities.map((activity) => {
                    const documentRoot = documentRoots.get(activity.id);
                    const accesses = documentRoot
                        ? activityAccessesOf(activity, documentRoot, adminIds, allUserIds)
                        : noActivityAccesses();
                    return [activity.id, accesses];
                })
            );
        },
        async _checkAdminUserGroup(): Promise<boolean> {
            if (!ADMIN_USER_GROUP_ID || ADMIN_USER_GROUP.checked) {
                return Promise.resolve(false);
            }
            const group = await prisma.studentGroup.findUnique({
                where: { id: ADMIN_USER_GROUP_ID },
                select: { id: true }
            });
            ADMIN_USER_GROUP.checked = true;
            ADMIN_USER_GROUP.id = group?.id || null;
            return !!group;
        }
    });
}

export default DocumentRoot(prisma.documentRoot);
