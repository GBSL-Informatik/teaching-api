import { Role } from '../models/User.js';
import prisma from '../prisma.js';

interface Actor {
    id: string;
    role?: string | null;
}

/**
 * Whether `actor` may manage the password login (set, link or revoke) of the user `targetUserId`.
 *
 * - Admins may manage the password of any user.
 * - Teachers may manage the password of a student only if they administrate a student group
 *   that the student belongs to. They may never manage the password of a teacher or an admin.
 * - Everyone else may not manage passwords.
 */
export const canManageUserPassword = async (actor: Actor | null | undefined, targetUserId: string) => {
    if (!actor) {
        return false;
    }
    if (actor.role === Role.ADMIN) {
        return true;
    }
    if (actor.role !== Role.TEACHER || actor.id === targetUserId) {
        return false;
    }
    const membership = await prisma.userStudentGroup.findFirst({
        where: {
            userId: targetUserId,
            user: { role: Role.STUDENT },
            studentGroup: {
                users: { some: { userId: actor.id, isAdmin: true } }
            }
        },
        select: { userId: true }
    });
    return !!membership;
};
