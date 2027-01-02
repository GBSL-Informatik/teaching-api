import {
    Access,
    DocumentRoot as DbDocumentRoot,
    Document,
    Prisma,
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
    candidateIdsOf,
    canManageActivity,
    DocumentRootWithAllPermissions,
    isOpenToEveryone,
    NoneAccess,
    ownAccess,
    ownAccessResolver
} from '../helpers/accessPolicy.js';
import {
    ActivityAudience,
    ActivityAudienceChange,
    ActivitySnapshot,
    compareSnapshots,
    isChanged,
    snapshotOf
} from '../helpers/activityAudience.js';
import {
    prepareDocumentRoot,
    prepareGroupPermission,
    prepareUserPermission
} from '../helpers/prepareDocumentRoot.js';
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

/** The result of a write that may change who has access to activities */
export interface AccessChange<T> {
    model: T;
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
         * There are no `activityChanges` only for a root without an activity.
         */
        async changeAccess<T>(actor: User, id: string, write: () => Promise<T>): Promise<AccessChange<T>> {
            const activity = await prisma.activity.findUnique({ where: { id: id } });
            if (!activity) {
                return { model: await write(), activityChanges: [] };
            }
            if (!canManageActivity(actor, activity)) {
                throw new HTTP403Error('Not authorized');
            }

            const before = await this._findSnapshots({ id: id });
            const model = await write();
            const activityChanges = await this._activityChangesSince(before);
            if (activityChanges.length === 0) {
                // deleted meanwhile: no changes would say the root has no activity, and send it to everyone
                throw new HTTP404Error('Activity not found');
            }
            return { model: model, activityChanges: activityChanges };
        },
        /**
         * Runs `write`, which changes who is in the student groups, and tells how the audience of the activities
         * with a permission for one of these groups changed, without those that stay the same.
         * The caller checks that the actor may change the groups, and updates the `StudentGroupCache` in `write`:
         * the queries after it may fail, when the members are already changed.
         */
        async changeGroupMembers<T>(groupIds: string[], write: () => Promise<T>): Promise<AccessChange<T>> {
            const before = await this._findSnapshots({
                documentRoot: { rootGroupPermissions: { some: { studentGroupId: { in: groupIds } } } }
            });
            const model = await write();
            const changes = await this._activityChangesSince(before);
            return { model: model, activityChanges: changes.filter(isChanged) };
        },
        async findActivityAudience(id: string): Promise<ActivityAudience | null> {
            const [snapshot] = await this._findSnapshots({ id: id });
            return snapshot?.audience ?? null;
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
            const allUserIds = isOpenToEveryone(documentRoot) ? await this._findAllUserIds() : [];
            return candidateIdsOf(documentRoot, allUserIds);
        },
        async _findAllUserIds(): Promise<string[]> {
            return (await prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
        },
        /** With a fixed number of queries however many activities */
        async _findSnapshots(where: Prisma.ActivityWhereInput): Promise<ActivitySnapshot[]> {
            const activities = await prisma.activity.findMany({
                where: where,
                include: { documentRoot: { include: WITH_ALL_PERMISSIONS } }
            });
            if (activities.length === 0) {
                return [];
            }
            const admins = await prisma.user.findMany({ where: { role: Role.ADMIN }, select: { id: true } });
            const adminIds = admins.map((admin) => admin.id);
            const needsAllUsers = activities.some((activity) => isOpenToEveryone(activity.documentRoot));
            const allUserIds = needsAllUsers ? await this._findAllUserIds() : [];
            return activities.map((activity) => snapshotOf(activity, adminIds, allUserIds));
        },
        /** How the activities changed since `before`, leaving out activities deleted meanwhile */
        async _activityChangesSince(before: ActivitySnapshot[]): Promise<ActivityAudienceChange[]> {
            if (before.length === 0) {
                return [];
            }
            const after = await this._findSnapshots({ id: { in: before.map((s) => s.activity.id) } });
            const afterById = new Map(after.map((snapshot) => [snapshot.activity.id, snapshot]));
            return before.flatMap((snapshotBefore) => {
                const snapshotAfter = afterById.get(snapshotBefore.activity.id);
                return snapshotAfter ? [compareSnapshots(snapshotBefore, snapshotAfter)] : [];
            });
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
