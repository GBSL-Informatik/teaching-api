import { randomUUID } from 'crypto';
import { Access, Activity as DbActivity, Prisma, PrismaClient, User } from '../../prisma/generated/client.js';
import { accessToOthers, canManageActivity, NoneAccess, ownAccess } from '../helpers/accessPolicy.js';
import { createDataExtractor } from '../helpers/dataExtractor.js';
import prisma from '../prisma.js';
import { HTTP400Error, HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import DocumentRoot, {
    ApiDocumentRoot,
    ApiDocumentRootWithoutDocuments,
    prepareDocumentRoot
} from './DocumentRoot.js';
import { hasElevatedAccess, Role } from './User.js';

export interface ApiActivity {
    id: string;
    listId: string;
    type: string;
    name: string;
    ownerId: string | null;
    /** for the user who receives the record */
    canManage: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export interface CreateConfig {
    id?: string;
    listId: string;
    type: string;
    name: string;
    sharedAccess: Access;
}

export interface UpdateConfig {
    name?: string;
    ownerId?: string;
}

/** Who receives the records of an activity: its owner and the admins as managers, and its members (#80). */
export interface ActivityAudience {
    ownerId: string | null;
    memberIds: string[];
}

/** What a person may do in an activity, for `JOIN_ROOM` */
export interface ActivityAccess {
    canManage: boolean;
    accessToOthers: Access;
}

const SHARED_ACCESSES = new Set<Access>([
    Access.None_DocumentRoot,
    Access.RO_DocumentRoot,
    Access.RW_DocumentRoot
]);

const getData = createDataExtractor<UpdateConfig>(['name'], ['ownerId']);

const withOwnPermissions = (userId: string) =>
    ({
        documentRoot: {
            include: {
                rootUserPermissions: { where: { userId: userId } },
                rootGroupPermissions: { where: { studentGroup: { users: { some: { userId: userId } } } } }
            }
        }
    }) satisfies Prisma.ActivityInclude;

type ActivityWithOwnPermissions = Prisma.ActivityGetPayload<{
    include: ReturnType<typeof withOwnPermissions>;
}>;

export const prepareActivity = (activity: DbActivity, canManage: boolean): ApiActivity => {
    return {
        id: activity.id,
        listId: activity.listId,
        type: activity.type,
        name: activity.name,
        ownerId: activity.ownerId,
        canManage: canManage,
        createdAt: activity.createdAt,
        updatedAt: activity.updatedAt
    };
};

/** Members see who else has access to an activity, but not who is excluded with access None (D5). */
export const withoutNonePermissions = (
    documentRoot: ApiDocumentRootWithoutDocuments
): ApiDocumentRootWithoutDocuments => {
    return {
        ...documentRoot,
        userPermissions: documentRoot.userPermissions.filter((p) => !NoneAccess.has(p.access)),
        groupPermissions: documentRoot.groupPermissions.filter((p) => !NoneAccess.has(p.access))
    };
};

/** Managers and members find an activity. People with own access None or without access do not, not even its name. */
const canFind = (actor: User, activity: ActivityWithOwnPermissions) => {
    return canManageActivity(actor, activity) || !NoneAccess.has(ownAccess(activity.documentRoot));
};

const validateCreateConfig = (config: CreateConfig) => {
    if (!config.listId || !config.type?.trim() || !config.name?.trim()) {
        throw new HTTP400Error('Missing listId, type or name');
    }
    if (!SHARED_ACCESSES.has(config.sharedAccess)) {
        throw new HTTP400Error('sharedAccess must be an access of a document root');
    }
};

const isUniqueConstraintError = (error: unknown) => {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
};

function Activity(db: PrismaClient['activity']) {
    return Object.assign(db, {
        async all(actor: User, listId: string): Promise<ApiActivity[]> {
            const activities = await db.findMany({
                where: { listId: listId },
                include: withOwnPermissions(actor.id),
                orderBy: { createdAt: 'asc' }
            });
            return activities
                .filter((activity) => canFind(actor, activity))
                .map((activity) => prepareActivity(activity, canManageActivity(actor, activity)));
        },

        /** 404 for activities the actor does not find, and for activities that do not exist */
        async findModel(actor: User, id: string): Promise<ApiActivity> {
            const activity = await this._findOrThrow(actor, id);
            return prepareActivity(activity, canManageActivity(actor, activity));
        },

        /** The root of the activity with all permissions for managers, without those with access None for members */
        async findPermissions(actor: User, id: string): Promise<ApiDocumentRootWithoutDocuments> {
            const activity = await this._findOrThrow(actor, id);
            const documentRoot = await prisma.documentRoot.findUniqueOrThrow({
                where: { id: id },
                include: { rootUserPermissions: true, rootGroupPermissions: true }
            });
            const permissions = prepareDocumentRoot(documentRoot);
            return canManageActivity(actor, activity) ? permissions : withoutNonePermissions(permissions);
        },

        /** `null` if there is no activity with this id */
        async findAccess(actor: User, id: string): Promise<ActivityAccess | null> {
            const activity = await db.findUnique({
                where: { id: id },
                include: withOwnPermissions(actor.id)
            });
            if (!activity) {
                return null;
            }
            return {
                canManage: canManageActivity(actor, activity),
                accessToOthers: accessToOthers(
                    ownAccess(activity.documentRoot),
                    activity.documentRoot.sharedAccess
                )
            };
        },

        async findAudience(id: string): Promise<ActivityAudience> {
            const activity = await db.findUnique({ where: { id: id } });
            if (!activity) {
                return { ownerId: null, memberIds: [] };
            }
            return {
                ownerId: activity.ownerId,
                memberIds: await DocumentRoot.findActivityMemberIds(activity)
            };
        },

        /** Only the owner has access to a new activity: groups are added explicitly (D4). */
        async createModel(
            actor: User,
            config: CreateConfig
        ): Promise<{ activity: ApiActivity; documentRoot: ApiDocumentRoot }> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            validateCreateConfig(config);

            // a nested create runs in one transaction: root, owner permission and activity or nothing (R1)
            const activity = await db
                .create({
                    data: {
                        listId: config.listId,
                        type: config.type.trim(),
                        name: config.name.trim(),
                        owner: { connect: { id: actor.id } },
                        documentRoot: {
                            create: {
                                id: config.id ?? randomUUID(),
                                access: Access.None_DocumentRoot,
                                sharedAccess: config.sharedAccess,
                                rootUserPermissions: { create: { userId: actor.id, access: Access.RW_User } }
                            }
                        }
                    },
                    include: {
                        documentRoot: { include: { rootUserPermissions: true, rootGroupPermissions: true } }
                    }
                })
                .catch((error) => {
                    if (isUniqueConstraintError(error)) {
                        throw new HTTP400Error('The id is already in use');
                    }
                    throw error;
                });

            return {
                activity: prepareActivity(activity, true),
                documentRoot: { ...prepareDocumentRoot(activity.documentRoot), documents: [] }
            };
        },

        /** Managers rename an activity. Admins also change the owner, who gets write access like a creator. */
        async updateModel(actor: User, id: string, data: UpdateConfig): Promise<ApiActivity> {
            const record = await this._findOrThrow(actor, id);
            if (!canManageActivity(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            const update = getData(data, true, actor.role === Role.ADMIN);
            if (update.name !== undefined && !update.name.trim()) {
                throw new HTTP400Error('The name must not be empty');
            }
            if (update.ownerId) {
                await this._ensureCanOwn(update.ownerId);
            }

            const activity = await prisma.$transaction(async (tx) => {
                if (update.ownerId && update.ownerId !== record.ownerId) {
                    await this._grantWriteAccess(tx, id, update.ownerId);
                }
                return tx.activity.update({
                    where: { id: id },
                    data: { name: update.name?.trim(), ownerId: update.ownerId }
                });
            });
            return prepareActivity(activity, canManageActivity(actor, activity));
        },

        /** Deletes the document root, and with it the activity, its permissions and all documents (R3). */
        async deleteModel(actor: User, id: string): Promise<ApiActivity> {
            const activity = await this._findOrThrow(actor, id);
            if (!canManageActivity(actor, activity)) {
                throw new HTTP403Error('Not authorized');
            }
            await prisma.documentRoot.delete({ where: { id: id } });
            return prepareActivity(activity, true);
        },

        async _findOrThrow(actor: User, id: string): Promise<ActivityWithOwnPermissions> {
            const activity = await db.findUnique({
                where: { id: id },
                include: withOwnPermissions(actor.id)
            });
            if (!activity || !canFind(actor, activity)) {
                throw new HTTP404Error('Activity not found');
            }
            return activity;
        },

        async _ensureCanOwn(userId: string) {
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
            if (!user || !hasElevatedAccess(user.role)) {
                throw new HTTP400Error('Only a teacher or an admin can own an activity');
            }
        },

        async _grantWriteAccess(tx: Prisma.TransactionClient, documentRootId: string, userId: string) {
            await tx.rootUserPermission.deleteMany({
                where: { documentRootId: documentRootId, userId: userId }
            });
            await tx.rootUserPermission.create({
                data: { documentRootId: documentRootId, userId: userId, access: Access.RW_User }
            });
        }
    });
}

export default Activity(prisma.activity);
