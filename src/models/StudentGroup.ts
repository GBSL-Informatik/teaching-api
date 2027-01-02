import { JsonObject } from '@prisma/client/runtime/client';
import { StudentGroup as DbStudentGroup, Prisma, PrismaClient, User } from '../../prisma/generated/client.js';
import { createDataExtractor } from '../helpers/dataExtractor.js';
import asApiRecord, { type ApiStudentGroup } from '../helpers/StudentGroup.asApiRecord.js';
import prisma from '../prisma.js';
import { HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import StudentGroupCache from '../utils/StudentGroup.cache.js';
import DocumentRoot, { type AccessChange } from './DocumentRoot.js';
import { hasElevatedAccess, Role } from './User.js';

export const StreamableGroupUserCacheStore = new StudentGroupCache();

const getData = createDataExtractor<Prisma.StudentGroupUncheckedUpdateInput>(
    ['description', 'name'],
    ['parentId', 'canPresent', 'presentedDocument']
);

/**
 * returns true if the user can administer the group.
 * The user is either
 * - an admin, or
 * - a teacher and an admin of the group
 */
const hasAdminAccess = (actor: User, record?: ApiStudentGroup | null): record is ApiStudentGroup => {
    const elevatedAccess = hasElevatedAccess(actor.role);
    if (!record) {
        if (!elevatedAccess) {
            return false;
        }
        // only users with elevated access should be able to see that the group does not exist
        throw new HTTP404Error('Group not found');
    }
    if (actor.role !== Role.ADMIN && !record.adminIds.includes(actor.id)) {
        return false;
    }
    return true;
};

function StudentGroup(db: PrismaClient['studentGroup']) {
    return Object.assign(db, {
        async findModel(actor: User, id: string): Promise<ApiStudentGroup | null> {
            const adminAccess = actor.role === Role.ADMIN;
            const model = await db.findUnique({
                where: adminAccess ? { id } : { id: id, users: { some: { userId: actor.id } } },
                include: { users: { select: { userId: true, isAdmin: true } } }
            });
            return asApiRecord(model);
        },

        /** Which of these groups the actor administrates. Admins may address any room, so they get all ids back. */
        async findAdministratedIds(actor: User, ids: string[]): Promise<string[]> {
            if (actor.role === Role.ADMIN) {
                return ids;
            }
            const groups = await db.findMany({
                where: { id: { in: ids }, users: { some: { userId: actor.id, isAdmin: true } } },
                select: { id: true }
            });
            return groups.map((group) => group.id);
        },

        async updateModel(
            actor: User,
            id: string,
            data: Partial<Omit<DbStudentGroup, 'presentedDocument'> & { presentedDocument: JsonObject }>
        ): Promise<ApiStudentGroup> {
            const record = await this.findModel(actor, id);
            if (!hasAdminAccess(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            /** remove fields not updatable*/
            const sanitized = getData(data, false, hasElevatedAccess(actor.role));

            const parentId =
                typeof sanitized.parentId === 'string' ? sanitized.parentId : sanitized.parentId?.set;
            if (parentId && actor.role !== Role.ADMIN) {
                const isParentAdmin = await prisma.userStudentGroup.findFirst({
                    where: { studentGroupId: parentId, userId: actor.id, isAdmin: true }
                });
                if (!isParentAdmin) {
                    throw new HTTP403Error('Not authorized to create subgroup in this group');
                }
            }
            if (sanitized.canPresent === false) {
                sanitized.presentedDocument = null as unknown as Prisma.NullableJsonNullValueInput;
            }
            const result = await db.update({
                where: { id: id },
                data: sanitized,
                include: { users: { select: { userId: true, isAdmin: true } } }
            });
            const resultApi = asApiRecord(result);
            if (resultApi.canPresent !== record.canPresent) {
                StreamableGroupUserCacheStore.setStreamableGroupUsers(resultApi);
            }
            return resultApi;
        },

        async setAdminRole(
            actor: User,
            id: string,
            userId: string,
            isAdmin: boolean
        ): Promise<ApiStudentGroup> {
            const record = await this.findModel(actor, id);
            if (!hasAdminAccess(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            if (
                actor.id === userId &&
                !isAdmin &&
                record!.adminIds.includes(userId) &&
                record!.adminIds.length === 1
            ) {
                throw new HTTP403Error('Cannot remove admin role from self if the last admin');
            }

            /** remove fields not updatable*/
            const result = await db.update({
                where: { id: id },
                data: {
                    users: {
                        update: {
                            where: { id: { userId: userId, studentGroupId: record.id } },
                            data: { isAdmin: isAdmin }
                        }
                    }
                },
                include: { users: { select: { userId: true, isAdmin: true } } }
            });
            return asApiRecord(result)!;
        },

        async addUser(actor: User, id: string, userId: string): Promise<AccessChange<ApiStudentGroup>> {
            const record = await this.findModel(actor, id);
            if (!hasAdminAccess(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            const change = await DocumentRoot.changeGroupMembers([id], async () => {
                const result = await db.update({
                    where: { id: id },
                    data: {
                        users: {
                            connectOrCreate: {
                                where: { id: { userId: userId, studentGroupId: record.id } },
                                create: { userId: userId }
                            }
                        }
                    },
                    include: { users: { select: { userId: true, isAdmin: true } } }
                });
                return asApiRecord(result);
            });
            StreamableGroupUserCacheStore.get(id)?.add(userId);
            return change;
        },

        async removeUser(actor: User, id: string, userId: string): Promise<AccessChange<ApiStudentGroup>> {
            const record = await this.findModel(actor, id);
            if (!hasAdminAccess(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            if (actor.id === userId && record!.adminIds.includes(userId) && record!.adminIds.length === 1) {
                throw new HTTP403Error('Cannot remove self from group if the last admin');
            }
            const change = await DocumentRoot.changeGroupMembers([id], async () => {
                const result = await db.update({
                    where: { id: id },
                    data: { users: { delete: { id: { userId: userId, studentGroupId: record.id } } } },
                    include: { users: { select: { userId: true, isAdmin: true } } }
                });
                return asApiRecord(result);
            });
            StreamableGroupUserCacheStore.get(id)?.delete(userId);
            return change;
        },

        async all(actor: User): Promise<ApiStudentGroup[]> {
            // TODO: Does this behaviour make sense?
            //  Yes, it might be useful (a) for an admin to get all groups, and (b) for a user or admin to get all
            //  groups containing a specific user. However, this method now combines two separate behaviors and can't
            //  be used to get the groups that an admin is part of (which may not be required, but the behavior is still
            //  somewhat unexpected). Also, do we want to return the user IDs or not?
            //
            // user IDs should be provided, otherwise the frontend will not be able to relate the groups to the users
            const all = await db.findMany({
                ...(actor.role === Role.ADMIN ? {} : { where: { users: { some: { userId: actor.id } } } }),
                include: { users: { select: { userId: true, isAdmin: true } } }
            });
            return all.map((group) => asApiRecord(group)!);
        },

        async createModel(
            actor: User,
            name: string,
            description: string,
            parentId: string | null
        ): Promise<ApiStudentGroup> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            if (actor.role !== Role.ADMIN && parentId) {
                const isParentAdmin = await prisma.userStudentGroup.findFirst({
                    where: { studentGroupId: parentId, userId: actor.id, isAdmin: true }
                });
                if (!isParentAdmin) {
                    throw new HTTP403Error('Not authorized to create subgroup in this group');
                }
            }
            const model = await db.create({
                data: {
                    name: name,
                    description: description,
                    parentId: parentId,
                    users: { create: { userId: actor.id, isAdmin: true } }
                },
                include: { users: { select: { userId: true, isAdmin: true } } }
            });
            const result = asApiRecord(model)!;
            StreamableGroupUserCacheStore.setStreamableGroupUsers(result);
            return result;
        },

        /** Also deletes the subgroups, with their permissions */
        async deleteModel(actor: User, id: string): Promise<AccessChange<DbStudentGroup>> {
            const record = await this.findModel(actor, id);
            if (!hasAdminAccess(actor, record)) {
                throw new HTTP403Error('Not authorized');
            }
            const groupIds = await this._withSubgroups(id);
            const change = await DocumentRoot.changeGroupMembers(groupIds, () =>
                db.delete({ where: { id: id } })
            );
            groupIds.forEach((groupId) => StreamableGroupUserCacheStore.delete(groupId));
            return change;
        },

        async _withSubgroups(id: string): Promise<string[]> {
            const groupIds = [id];
            let parentIds = [id];
            while (parentIds.length > 0) {
                const children = await db.findMany({
                    where: { parentId: { in: parentIds } },
                    select: { id: true }
                });
                parentIds = children
                    .map((child) => child.id)
                    .filter((childId) => !groupIds.includes(childId));
                groupIds.push(...parentIds);
            }
            return groupIds;
        }
    });
}

export default StudentGroup(prisma.studentGroup);
