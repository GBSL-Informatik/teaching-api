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
import { HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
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

/** Who gained and who lost access to an activity by a change of its document root's access, see #80. */
export interface ActivityMemberChange {
    activity: Activity;
    gainedIds: string[];
    lostIds: string[];
    /** members who may now stream to the activity: they gained write access to documents of others */
    gainedWriterIds: string[];
    /** members who may no longer stream to the activity: they lost access, or write access to documents of others */
    lostWriterIds: string[];
}

export interface AccessChange<T> {
    model: T;
    /** `null` for document roots without an activity */
    activityMembers: ActivityMemberChange | null;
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
                 * e.g. only documents of others with own access None (#79). In this case, we have to load the document root directly.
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
             * e.g. only documents of others with own access None (#79). In this case, we have to load these documentRoots too.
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
         * is changed by its managers only, and the result tells who gained or lost access to the activity (#80).
         */
        async changeAccess<T>(actor: User, id: string, write: () => Promise<T>): Promise<AccessChange<T>> {
            const activity = await prisma.activity.findUnique({ where: { id: id } });
            if (!activity) {
                return { model: await write(), activityMembers: null };
            }
            if (!canManageActivity(actor, activity)) {
                throw new HTTP403Error('Not authorized');
            }

            const before = await this._findActivityMembers(activity);
            const model = await write();
            const after = await this._findActivityMembers(activity);

            const writesBefore = (userId: string) => RWAccess.has(before.get(userId));
            const writesAfter = (userId: string) => RWAccess.has(after.get(userId));
            return {
                model: model,
                activityMembers: {
                    activity: activity,
                    gainedIds: [...after.keys()].filter((userId) => !before.has(userId)),
                    lostIds: [...before.keys()].filter((userId) => !after.has(userId)),
                    gainedWriterIds: [...after.entries()]
                        .filter(([userId, access]) => RWAccess.has(access) && !writesBefore(userId))
                        .map(([userId]) => userId),
                    lostWriterIds: [...before.entries()]
                        .filter(([userId, access]) => RWAccess.has(access) && !writesAfter(userId))
                        .map(([userId]) => userId)
                }
            };
        },
        /** Members of an activity: people with own access other than None to its root, apart from its managers (#80). */
        async findActivityMemberIds(activity: Activity): Promise<string[]> {
            return [...(await this._findActivityMembers(activity)).keys()];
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
         * Who may receive documents of the given author in this document root, live through sockets (#77).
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
            // members never receive the permissions of others, see #80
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
        /** Everyone who may have access: with access None on the root, only those with a permission. */
        async _findCandidateIds(documentRoot: DocumentRootWithAllPermissions): Promise<string[]> {
            if (!NoneAccess.has(documentRoot.access)) {
                return (await prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
            }
            return [
                ...documentRoot.rootUserPermissions.map((p) => p.userId),
                ...documentRoot.rootGroupPermissions.flatMap((p) => p.studentGroup.users.map((u) => u.userId))
            ];
        },
        /** The members of an activity, with what they may do with documents of others */
        async _findActivityMembers(activity: Activity): Promise<Map<string, Access>> {
            const documentRoot = await db.findUnique({
                where: { id: activity.id },
                include: WITH_ALL_PERMISSIONS
            });
            if (!documentRoot) {
                return new Map();
            }
            const ownAccessOf = ownAccessResolver(documentRoot);
            const candidateIds = await this._findCandidateIds(documentRoot);
            const withAccess = candidateIds.filter((userId) => !NoneAccess.has(ownAccessOf(userId)));
            const members = await prisma.user.findMany({
                where: {
                    id: { in: withAccess, not: activity.ownerId ?? undefined },
                    role: { not: Role.ADMIN }
                },
                select: { id: true }
            });
            return new Map(
                members.map(({ id }) => [id, accessToOthers(ownAccessOf(id), documentRoot.sharedAccess)])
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
