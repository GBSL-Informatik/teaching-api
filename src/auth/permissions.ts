import { adminAc, defaultAc } from 'better-auth/plugins/admin/access';

const revokedTeacherPermissions: (typeof adminAc.statements)['user'][number][] = [
    'ban',
    'delete',
    'set-role',
    'impersonate'
];

// 'set-password' is further restricted to the teacher's own students by the before-hook in auth.ts
export const teacher = defaultAc.newRole({
    ...adminAc.statements,
    user: adminAc.statements.user.filter((action) => !revokedTeacherPermissions.includes(action))
});
