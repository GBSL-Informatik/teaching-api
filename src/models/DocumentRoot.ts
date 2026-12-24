import {
    Access,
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
    highestAccess,
    NoneAccess
} from '../helpers/accessPolicy.js';
import prisma from '../prisma.js';
import { HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import { ApiDocument } from './Document.js';
import { ApiGroupPermission } from './RootGroupPermission.js';
import { ApiUserPermission } from './RootUserPermission.js';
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

/** People who may receive documents of a document root: everyone connected, or the listed users. */
export interface Readers {
    everyone: boolean;
    userIds: string[];
}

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

            return {
                id: model.id,
                access: model.access,
                sharedAccess: model.sharedAccess,
                userPermissions: model.rootUserPermissions.map((p) => prepareUserPermission(p)),
                groupPermissions: model.rootGroupPermissions.map((p) => prepareGroupPermission(p))
            };
        },
        async updateModel(id: string, data: UpdateConfig): Promise<ApiDocumentRootWithoutDocuments> {
            const model = await db.update({
                where: { id: id },
                data: { access: asDocumentRootAccess(data.access), sharedAccess: data.sharedAccess },
                include: { rootGroupPermissions: true, rootUserPermissions: true }
            });

            return {
                id: model.id,
                access: model.access,
                sharedAccess: model.sharedAccess,
                userPermissions: model.rootUserPermissions.map((p) => prepareUserPermission(p)),
                groupPermissions: model.rootGroupPermissions.map((p) => prepareGroupPermission(p))
            };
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
            return highestAccess(
                new Set([
                    documentRoot.access,
                    ...documentRoot.rootGroupPermissions.map((p) => p.access),
                    ...documentRoot.rootUserPermissions.map((p) => p.access)
                ])
            );
        },
        /**
         * Who may receive documents of the given author in this document root, live through sockets (#77).
         * Without an author, only those who may read documents of others.
         */
        async findReaders(id: string, authorId?: string): Promise<Readers> {
            const documentRoot = await db.findUnique({
                where: { id: id },
                include: {
                    rootUserPermissions: true,
                    rootGroupPermissions: {
                        include: { studentGroup: { select: { users: { select: { userId: true } } } } }
                    }
                }
            });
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
                    }
                }
            });
            return permissions.map((p) => ({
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
            const candidateIds = NoneAccess.has(documentRoot.access)
                ? [
                      ...documentRoot.rootUserPermissions.map((p) => p.userId),
                      ...documentRoot.rootGroupPermissions.flatMap((p) =>
                          p.studentGroup.users.map((u) => u.userId)
                      )
                  ]
                : (await prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
            const readerIds = candidateIds.filter(
                (userId) => !NoneAccess.has(accessToOthers(ownAccessOf(userId), documentRoot.sharedAccess))
            );
            return { everyone: false, userIds: [...new Set(readerIds)] };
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
