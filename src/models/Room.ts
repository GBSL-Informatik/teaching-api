import { randomUUID } from 'crypto';
import { Access, Room as DbRoom, Prisma, PrismaClient, User } from '../../prisma/generated/client.js';
import { accessToOthers, canManageRoom, NoneAccess, ownAccess } from '../helpers/accessPolicy.js';
import { createDataExtractor } from '../helpers/dataExtractor.js';
import prisma from '../prisma.js';
import { HTTP400Error, HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import DocumentRoot, {
    ApiDocumentRoot,
    ApiDocumentRootWithoutDocuments,
    prepareDocumentRoot
} from './DocumentRoot.js';
import { hasElevatedAccess, Role } from './User.js';

export interface ApiRoom {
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

/** Who receives the records of a room: its owner and the admins as managers, and its members (#80). */
export interface RoomAudience {
    ownerId: string | null;
    memberIds: string[];
}

/** What a person may do in a room, for `JOIN_ROOM` */
export interface RoomAccess {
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
    }) satisfies Prisma.RoomInclude;

type RoomWithOwnPermissions = Prisma.RoomGetPayload<{ include: ReturnType<typeof withOwnPermissions> }>;

export const prepareRoom = (room: DbRoom, canManage: boolean): ApiRoom => {
    return {
        id: room.id,
        listId: room.listId,
        type: room.type,
        name: room.name,
        ownerId: room.ownerId,
        canManage: canManage,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt
    };
};

/** Members see who else has access to a room, but not who is excluded with access None (D5). */
export const withoutNonePermissions = (
    documentRoot: ApiDocumentRootWithoutDocuments
): ApiDocumentRootWithoutDocuments => {
    return {
        ...documentRoot,
        userPermissions: documentRoot.userPermissions.filter((p) => !NoneAccess.has(p.access)),
        groupPermissions: documentRoot.groupPermissions.filter((p) => !NoneAccess.has(p.access))
    };
};

/** Managers and members find a room. People with own access None or without access do not, not even its name. */
const canFind = (actor: User, room: RoomWithOwnPermissions) => {
    return canManageRoom(actor, room) || !NoneAccess.has(ownAccess(room.documentRoot));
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

function Room(db: PrismaClient['room']) {
    return Object.assign(db, {
        async all(actor: User, listId: string): Promise<ApiRoom[]> {
            const rooms = await db.findMany({
                where: { listId: listId },
                include: withOwnPermissions(actor.id),
                orderBy: { createdAt: 'asc' }
            });
            return rooms
                .filter((room) => canFind(actor, room))
                .map((room) => prepareRoom(room, canManageRoom(actor, room)));
        },

        /** 404 for rooms the actor does not find, and for rooms that do not exist */
        async findModel(actor: User, id: string): Promise<ApiRoom> {
            const room = await this._findOrThrow(actor, id);
            return prepareRoom(room, canManageRoom(actor, room));
        },

        /** The root of the room with all permissions for managers, without those with access None for members */
        async findPermissions(actor: User, id: string): Promise<ApiDocumentRootWithoutDocuments> {
            const room = await this._findOrThrow(actor, id);
            const documentRoot = await prisma.documentRoot.findUniqueOrThrow({
                where: { id: id },
                include: { rootUserPermissions: true, rootGroupPermissions: true }
            });
            const permissions = prepareDocumentRoot(documentRoot);
            return canManageRoom(actor, room) ? permissions : withoutNonePermissions(permissions);
        },

        /** `null` if there is no room with this id */
        async findAccess(actor: User, id: string): Promise<RoomAccess | null> {
            const room = await db.findUnique({ where: { id: id }, include: withOwnPermissions(actor.id) });
            if (!room) {
                return null;
            }
            return {
                canManage: canManageRoom(actor, room),
                accessToOthers: accessToOthers(ownAccess(room.documentRoot), room.documentRoot.sharedAccess)
            };
        },

        async findAudience(id: string): Promise<RoomAudience> {
            const room = await db.findUnique({ where: { id: id } });
            if (!room) {
                return { ownerId: null, memberIds: [] };
            }
            return { ownerId: room.ownerId, memberIds: await DocumentRoot.findRoomMemberIds(room) };
        },

        /** Only the owner has access to a new room: groups are added explicitly (D4). */
        async createModel(
            actor: User,
            config: CreateConfig
        ): Promise<{ room: ApiRoom; documentRoot: ApiDocumentRoot }> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            validateCreateConfig(config);

            // a nested create runs in one transaction: root, owner permission and room or nothing (R1)
            const room = await db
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
                room: prepareRoom(room, true),
                documentRoot: { ...prepareDocumentRoot(room.documentRoot), documents: [] }
            };
        },

        /** Managers rename a room. Admins also change the owner, who gets write access like a creator. */
        async updateModel(actor: User, id: string, data: UpdateConfig): Promise<ApiRoom> {
            const record = await this._findOrThrow(actor, id);
            if (!canManageRoom(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            const update = getData(data, true, actor.role === Role.ADMIN);
            if (update.name !== undefined && !update.name.trim()) {
                throw new HTTP400Error('The name must not be empty');
            }
            if (update.ownerId) {
                await this._ensureCanOwn(update.ownerId);
            }

            const room = await prisma.$transaction(async (tx) => {
                if (update.ownerId && update.ownerId !== record.ownerId) {
                    await this._grantWriteAccess(tx, id, update.ownerId);
                }
                return tx.room.update({
                    where: { id: id },
                    data: { name: update.name?.trim(), ownerId: update.ownerId }
                });
            });
            return prepareRoom(room, canManageRoom(actor, room));
        },

        /** Deletes the document root, and with it the room, its permissions and all documents (R3). */
        async deleteModel(actor: User, id: string): Promise<ApiRoom> {
            const room = await this._findOrThrow(actor, id);
            if (!canManageRoom(actor, room)) {
                throw new HTTP403Error('Not authorized');
            }
            await prisma.documentRoot.delete({ where: { id: id } });
            return prepareRoom(room, true);
        },

        async _findOrThrow(actor: User, id: string): Promise<RoomWithOwnPermissions> {
            const room = await db.findUnique({ where: { id: id }, include: withOwnPermissions(actor.id) });
            if (!room || !canFind(actor, room)) {
                throw new HTTP404Error('Room not found');
            }
            return room;
        },

        async _ensureCanOwn(userId: string) {
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
            if (!user || !hasElevatedAccess(user.role)) {
                throw new HTTP400Error('Only a teacher or an admin can own a room');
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

export default Room(prisma.room);
