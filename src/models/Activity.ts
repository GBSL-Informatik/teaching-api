import { randomUUID } from 'crypto';
import { Access, Activity as DbActivity, Prisma, PrismaClient, User } from '../../prisma/generated/client.js';
import {
    accessToOthers,
    asDocumentRootAccess,
    canManageActivity,
    LiveAccess,
    liveAccess,
    NoneAccess,
    ownAccess
} from '../helpers/accessPolicy.js';
import { createDataExtractor } from '../helpers/dataExtractor.js';
import prisma from '../prisma.js';
import type { LiveLimits } from '../routes/socketEventTypes.js';
import { HTTP400Error, HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import DocumentRoot, {
    AccessChange,
    ActivityAudience,
    ApiDocumentRoot,
    ApiDocumentRootWithoutDocuments,
    prepareDocumentRoot
} from './DocumentRoot.js';
import { hasElevatedAccess } from './User.js';

export interface ApiActivity {
    id: string;
    listId: string;
    type: string;
    name: string;
    ownerId: string | null;
    /** for the user who receives the record */
    canManage: boolean;
    /** own access to the activity's root of the user who receives the record, as access of a document root */
    access: Access;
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

/** What a person may do in an activity, for `JOIN_ROOM` and `LIVE_JOIN` */
export interface ActivityAccess {
    canManage: boolean;
    accessToOthers: Access;
    live: LiveAccess;
    liveLimits: LiveLimits;
}

const DEFAULT_LIVE_LIMITS: LiveLimits = { messagesPerSecond: 50, maxMessageBytes: 256 * 1024 };

/** The limits of the live channel: the same for every activity so far, they may become a field of the activity */
const liveLimitsOf = (_activity: DbActivity): LiveLimits => {
    return DEFAULT_LIVE_LIMITS;
};

const SHARED_ACCESSES = new Set<Access>([
    Access.None_DocumentRoot,
    Access.RO_DocumentRoot,
    Access.RW_DocumentRoot
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const getData = createDataExtractor<UpdateConfig>(['name', 'ownerId']);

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

export const prepareActivity = (activity: DbActivity, canManage: boolean, access: Access): ApiActivity => {
    return {
        id: activity.id,
        listId: activity.listId,
        type: activity.type,
        name: activity.name,
        ownerId: activity.ownerId,
        canManage: canManage,
        access: access,
        createdAt: activity.createdAt,
        updatedAt: activity.updatedAt
    };
};

const prepareFor = (actor: User, activity: ActivityWithOwnPermissions): ApiActivity => {
    return prepareActivity(
        activity,
        canManageActivity(actor, activity),
        asDocumentRootAccess(ownAccess(activity.documentRoot))
    );
};

/** Members see who else has access to an activity, but not who is excluded with access None. */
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

/** All permissions for managers, those other than None for members */
const visiblePermissions = (
    actor: User,
    activity: DbActivity,
    documentRoot: ApiDocumentRootWithoutDocuments
): ApiDocumentRootWithoutDocuments => {
    return canManageActivity(actor, activity) ? documentRoot : withoutNonePermissions(documentRoot);
};

/** Also for values that are not strings: a JSON body may hold any value */
const isBlank = (value: unknown) => {
    return typeof value !== 'string' || !value.trim();
};

/** Prisma rejects other values for a UUID column with an error that would answer 500 */
const ensureUuid = (value: unknown, field: string) => {
    if (typeof value !== 'string' || !UUID.test(value)) {
        throw new HTTP400Error(`${field} must be a UUID`);
    }
};

const validateCreateConfig = (config: CreateConfig) => {
    if (!config.listId || isBlank(config.type) || isBlank(config.name)) {
        throw new HTTP400Error('Missing listId, type or name');
    }
    ensureUuid(config.listId, 'listId');
    if (config.id !== undefined) {
        ensureUuid(config.id, 'id');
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
            ensureUuid(listId, 'listId');
            const activities = await db.findMany({
                where: { listId: listId },
                include: withOwnPermissions(actor.id),
                orderBy: { createdAt: 'asc' }
            });
            return activities
                .filter((activity) => canFind(actor, activity))
                .map((activity) => prepareFor(actor, activity));
        },

        /** The permissions of the activities of a list the actor finds, as `findPermissions` answers them */
        async allPermissions(actor: User, listId: string): Promise<ApiDocumentRootWithoutDocuments[]> {
            ensureUuid(listId, 'listId');
            const activities = await db.findMany({
                where: { listId: listId },
                include: withOwnPermissions(actor.id)
            });
            const found = activities.filter((activity) => canFind(actor, activity));
            const documentRoots = await prisma.documentRoot.findMany({
                where: { id: { in: found.map((activity) => activity.id) } },
                include: { rootUserPermissions: true, rootGroupPermissions: true }
            });
            const activityOf = new Map(found.map((activity) => [activity.id, activity]));
            return documentRoots.flatMap((documentRoot) => {
                const activity = activityOf.get(documentRoot.id);
                return activity
                    ? [visiblePermissions(actor, activity, prepareDocumentRoot(documentRoot))]
                    : [];
            });
        },

        /** 404 for activities the actor does not find, and for activities that do not exist */
        async findModel(actor: User, id: string): Promise<ApiActivity> {
            const activity = await this._findOrThrow(actor, id);
            return prepareFor(actor, activity);
        },

        /** The root of the activity with all permissions for managers, without those with access None for members */
        async findPermissions(actor: User, id: string): Promise<ApiDocumentRootWithoutDocuments> {
            const activity = await this._findOrThrow(actor, id);
            const documentRoot = await prisma.documentRoot.findUniqueOrThrow({
                where: { id: id },
                include: { rootUserPermissions: true, rootGroupPermissions: true }
            });
            return visiblePermissions(actor, activity, prepareDocumentRoot(documentRoot));
        },

        /** `null` if there is no activity with this id */
        async findAccess(actor: User, id: string): Promise<ActivityAccess | null> {
            const activity = await this._findWithOwnPermissions(actor, id);
            if (!activity) {
                return null;
            }
            const own = ownAccess(activity.documentRoot);
            return {
                canManage: canManageActivity(actor, activity),
                accessToOthers: accessToOthers(own, activity.documentRoot.sharedAccess),
                live: liveAccess(actor, activity, own),
                liveLimits: liveLimitsOf(activity)
            };
        },

        async findAudience(id: string): Promise<ActivityAudience> {
            const activity = UUID.test(id) ? await db.findUnique({ where: { id: id } }) : null;
            if (!activity) {
                return { managers: new Map(), members: new Map() };
            }
            return DocumentRoot.findActivityAudience(activity);
        },

        /** Only the owner has access to a new activity: groups are added explicitly. */
        async createModel(
            actor: User,
            config: CreateConfig
        ): Promise<{ activity: ApiActivity; documentRoot: ApiDocumentRoot }> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            validateCreateConfig(config);

            // a nested create runs in one transaction: root, owner permission and activity or nothing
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
                // the owner's permission is the only one of a new root: it is the own access of the actor
                activity: prepareFor(actor, activity),
                documentRoot: { ...prepareDocumentRoot(activity.documentRoot), documents: [] }
            };
        },

        /**
         * Managers rename an activity and transfer it to a teacher or an admin, who gets write access like a creator.
         * The previous owner keeps their permission, as a member.
         */
        async updateModel(actor: User, id: string, data: UpdateConfig): Promise<AccessChange<ApiActivity>> {
            const record = await this._findOrThrow(actor, id);
            if (!canManageActivity(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            const update = getData(data, true);
            if (update.name !== undefined && isBlank(update.name)) {
                throw new HTTP400Error('The name must not be empty');
            }
            if (update.ownerId) {
                await this._ensureCanOwn(update.ownerId);
            }

            return DocumentRoot.changeAccess(actor, id, async () => {
                const activity = await prisma.$transaction(async (tx) => {
                    if (update.ownerId && update.ownerId !== record.ownerId) {
                        await this._grantWriteAccess(tx, id, update.ownerId);
                    }
                    return tx.activity.update({
                        where: { id: id },
                        data: { name: update.name?.trim(), ownerId: update.ownerId },
                        include: withOwnPermissions(actor.id)
                    });
                });
                return prepareFor(actor, activity);
            });
        },

        /** Deletes the document root, and with it the activity, its permissions and all documents. */
        async deleteModel(actor: User, id: string): Promise<ApiActivity> {
            const activity = await this._findOrThrow(actor, id);
            if (!canManageActivity(actor, activity)) {
                throw new HTTP403Error('Not authorized');
            }
            await prisma.documentRoot.delete({ where: { id: id } });
            return prepareFor(actor, activity);
        },

        async _findOrThrow(actor: User, id: string): Promise<ActivityWithOwnPermissions> {
            const activity = await this._findWithOwnPermissions(actor, id);
            if (!activity || !canFind(actor, activity)) {
                throw new HTTP404Error('Activity not found');
            }
            return activity;
        },

        /** `null` also for an id that is not a UUID, which Prisma rejects for a UUID column */
        async _findWithOwnPermissions(actor: User, id: string): Promise<ActivityWithOwnPermissions | null> {
            if (!UUID.test(id)) {
                return null;
            }
            return db.findUnique({ where: { id: id }, include: withOwnPermissions(actor.id) });
        },

        async _ensureCanOwn(userId: string) {
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
            if (!user || !hasElevatedAccess(user.role)) {
                throw new HTTP400Error('Only a teacher or an admin can own an activity');
            }
        },

        async _grantWriteAccess(tx: Prisma.TransactionClient, documentRootId: string, userId: string) {
            await tx.rootUserPermission.upsert({
                where: { documentRootId_userId: { documentRootId: documentRootId, userId: userId } },
                create: { documentRootId: documentRootId, userId: userId, access: Access.RW_User },
                update: { access: Access.RW_User }
            });
        }
    });
}

export default Activity(prisma.activity);
