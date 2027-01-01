import { hashPassword } from 'better-auth/crypto';
import prisma from '../src/prisma.js';
import { documentRoots as seedDocumentRoots } from './seed-files/document-roots.js';
import { documents as seedDocuments } from './seed-files/documents.js';
import {
    ALL_USERS_GROUP_ID,
    CLASS_GROUP_ID,
    PROJECT_GROUP_ID,
    studentGroups as seedStudentGroups
} from './seed-files/student-groups.js';
import { FOO_BAR_ID, TEST_USER_ID, users as seedUsers } from './seed-files/users.js';

const { USER_ID, USER_EMAIL, SEED_USER_PASSWORD } = process.env;

async function main() {
    if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'test') {
        return;
    }

    const users = await prisma.user.createMany({
        data: seedUsers.map((user) => ({
            ...user,
            email: user.email.toLowerCase(),
            name: `${user.firstName} ${user.lastName}`,
            emailVerified: true
        }))
    });
    console.log('Created users:\n' + seedUsers.map((u) => `- ${u.email}`).join('\n'));
    await createPasswordLogins();

    const documentRoots = await prisma.documentRoot.createMany({
        data: seedDocumentRoots
    });

    const documents = await prisma.document.createMany({
        data: seedDocuments
    });

    const groups = await prisma.studentGroup.createMany({
        data: seedStudentGroups
    });

    console.log('Created student groups:\n' + seedStudentGroups.map((g) => `- ${g.name}`).join('\n'));

    /** Connect users and student groups. */
    // TODO: Is there a more elegant way to add entries to the implicit _StudentGroupToUser join table?
    const allUsersGroupMembers = [{ id: FOO_BAR_ID }, { id: TEST_USER_ID }];
    if (USER_EMAIL && USER_ID) {
        allUsersGroupMembers.push({ id: USER_ID });
    }
    const allUsersGroupUpdate = await prisma.studentGroup.update({
        where: { id: ALL_USERS_GROUP_ID },
        data: {
            users: {
                connectOrCreate: allUsersGroupMembers.map((user) => ({
                    where: {
                        id: { studentGroupId: ALL_USERS_GROUP_ID, userId: user.id }
                    },
                    create: { userId: user.id }
                }))
            }
        }
    });
    const classGroupUpdate = await prisma.studentGroup.update({
        where: { id: CLASS_GROUP_ID },
        data: {
            users: {
                connectOrCreate: [
                    {
                        where: {
                            id: { studentGroupId: CLASS_GROUP_ID, userId: FOO_BAR_ID }
                        },
                        create: { userId: FOO_BAR_ID }
                    },
                    {
                        where: {
                            id: { studentGroupId: CLASS_GROUP_ID, userId: FOO_BAR_ID }
                        },
                        create: { userId: TEST_USER_ID }
                    }
                ]
            }
        }
    });
    const projectGroupUpdate = await prisma.studentGroup.update({
        where: { id: PROJECT_GROUP_ID },
        data: {
            users: {
                connectOrCreate: [
                    {
                        where: {
                            id: { studentGroupId: PROJECT_GROUP_ID, userId: FOO_BAR_ID }
                        },
                        create: { userId: FOO_BAR_ID }
                    }
                ]
            }
        }
    });
    if (process.env.USER_ID && process.env.USER_EMAIL && process.env.ADMIN_USER_GROUP_ID) {
        await prisma.studentGroup.update({
            where: { id: ALL_USERS_GROUP_ID },
            data: {
                users: {
                    connectOrCreate: seedUsers
                        .filter((u) => u.role === 'admin')
                        .map((user) => ({
                            where: {
                                id: { studentGroupId: ALL_USERS_GROUP_ID, userId: user.id! }
                            },
                            create: { userId: user.id! }
                        }))
                }
            }
        });
    }
}

/** Lets every seeded user sign in with their email and SEED_USER_PASSWORD, in local development only. */
async function createPasswordLogins() {
    if (process.env.NODE_ENV !== 'development') {
        return;
    }
    if (!SEED_USER_PASSWORD) {
        console.log('SEED_USER_PASSWORD is not set: the users have no email/password login');
        return;
    }
    // better-auth's default hash, as `auth.ts` sets no own `password.hash`; `setUserPassword` needs a session
    const password = await hashPassword(SEED_USER_PASSWORD);
    const users = await prisma.user.findMany({
        where: { email: { in: seedUsers.map((user) => user.email.toLowerCase()) } }
    });
    await prisma.account.createMany({
        data: users.map((user) => ({
            providerId: 'credential',
            accountId: user.id,
            userId: user.id,
            password
        }))
    });
    console.log('The users can sign in with their email and SEED_USER_PASSWORD');
}

main()
    .then(async () => {
        await prisma.$disconnect();
    })
    .catch(async (e) => {
        console.error(e);
        await prisma.$disconnect();
        process.exit(1);
    });
