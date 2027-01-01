import {
    Access,
    RootUserPermission as DbRootUserPermission,
    PrismaClient,
    User
} from '../../prisma/generated/client.js';
import { asUserAccess } from '../helpers/accessPolicy.js';
import prisma from '../prisma.js';
import { HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';
import DocumentRoot, { AccessChange } from './DocumentRoot.js';
import { hasElevatedAccess, Role, whereStudentGroupAccess } from './User.js';

// TODO: Consider checking existence of documentRoot / user to provide better error messages / exceptions.

export type ApiUserPermission = { id: string; userId: string; access: Access };

const ensureAccessOrThrow = async (actor: User, userId: string) => {
    const user = await prisma.user.findUnique({
        where: { id: userId, ...whereStudentGroupAccess(actor.id, true) }
    });
    if (!user) {
        throw new HTTP403Error('Not authorized');
    }
};

function RootUserPermission(db: PrismaClient['rootUserPermission']) {
    return Object.assign(db, {
        /** Creates the permission of the user, or changes the access of the one they already have. */
        async createModel(
            actor: User,
            documentRootId: string,
            userId: string,
            access: Access
        ): Promise<AccessChange<DbRootUserPermission> & { isNew: boolean }> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            if (actor.role === Role.TEACHER) {
                await ensureAccessOrThrow(actor, userId);
            }

            const key = { documentRootId_userId: { documentRootId: documentRootId, userId: userId } };
            const existing = await db.findUnique({ where: key });
            const change = await DocumentRoot.changeAccess(actor, documentRootId, () =>
                db.upsert({
                    where: key,
                    create: { documentRootId: documentRootId, userId: userId, access: asUserAccess(access) },
                    update: { access: asUserAccess(access) }
                })
            );
            return { ...change, isNew: !existing };
        },

        async updateModel(
            actor: User,
            id: string,
            access: Access
        ): Promise<AccessChange<DbRootUserPermission>> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            const record = await db.findUnique({ where: { id: id } });
            if (!record) {
                throw new HTTP404Error('User permission not found');
            }
            if (actor.role === Role.TEACHER) {
                await ensureAccessOrThrow(actor, record.userId);
            }
            return DocumentRoot.changeAccess(actor, record.documentRootId, () =>
                db.update({ where: { id: id }, data: { access: asUserAccess(access) } })
            );
        },

        async deleteModel(actor: User, id: string): Promise<AccessChange<DbRootUserPermission>> {
            if (!hasElevatedAccess(actor.role)) {
                throw new HTTP403Error('Not authorized');
            }
            const record = await db.findUnique({ where: { id: id } });
            if (!record) {
                throw new HTTP404Error('User permission not found');
            }
            if (actor.role === Role.TEACHER) {
                await ensureAccessOrThrow(actor, record.userId);
            }
            return DocumentRoot.changeAccess(actor, record.documentRootId, () =>
                db.delete({ where: { id: id } })
            );
        }
    });
}

export default RootUserPermission(prisma.rootUserPermission);
