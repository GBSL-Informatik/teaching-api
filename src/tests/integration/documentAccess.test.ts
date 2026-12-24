import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Access, type User } from '../../../prisma/generated/client.js';
import { accessToOthers } from '../../helpers/accessPolicy.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoEvent } from '../../routes/socketEventTypes.js';
import { IoRoom } from '../../routes/socketEvents.js';
import { notify } from '../../socketIoServer.js';
import { API_URL, agentAs, createTestStudentGroup, createTestUser } from './helpers.js';

type Level = 'None' | 'RO' | 'RW';
type Permission = { on: 'user' | 'group'; access: Access } | null;

const levelOf = (access: Access) => access.split('_')[0] as Level;

/** The expected access to documents of others, by own access and `sharedAccess`, see #77 */
const ACCESS_TO_OTHERS: Record<Level, Record<Level, Level>> = {
    None: { None: 'None', RO: 'None', RW: 'None' },
    RO: { None: 'None', RO: 'RO', RW: 'RO' },
    RW: { None: 'None', RO: 'RO', RW: 'RW' }
};

const ROOT_ACCESSES = [Access.None_DocumentRoot, Access.RO_DocumentRoot, Access.RW_DocumentRoot];

const PERMISSIONS: Permission[] = [
    null,
    { on: 'user', access: Access.RO_User },
    { on: 'user', access: Access.RW_User },
    { on: 'user', access: Access.None_User },
    { on: 'group', access: Access.RO_StudentGroup },
    { on: 'group', access: Access.RW_StudentGroup },
    { on: 'group', access: Access.None_StudentGroup }
];

const COMBINATIONS = ROOT_ACCESSES.flatMap((access) =>
    ROOT_ACCESSES.flatMap((sharedAccess) =>
        PERMISSIONS.map((permission) => ({
            access,
            sharedAccess,
            permission,
            name: `access ${access}, shared ${sharedAccess}, permission ${permission?.access ?? 'none'}`
        }))
    )
);

const grant = async (documentRootId: string, userId: string, permission: Permission) => {
    if (!permission) {
        return;
    }
    if (permission.on === 'user') {
        await prisma.rootUserPermission.create({
            data: { documentRootId, userId, access: permission.access }
        });
        return;
    }
    const group = await createTestStudentGroup('Permission group', [], [userId]);
    await prisma.rootGroupPermission.create({
        data: { documentRootId, studentGroupId: group.id, access: permission.access }
    });
};

const createDocumentOf = async (author: User, access: Access, sharedAccess: Access) => {
    const root = await prisma.documentRoot.create({ data: { id: randomUUID(), access, sharedAccess } });
    return prisma.document.create({
        data: { authorId: author.id, documentRootId: root.id, type: 'access-test', data: { secret: 42 } }
    });
};

/** The rooms that the only event of this type reached */
const audienceOf = (event: IoEvent) => {
    const calls = vi.mocked(notify).mock.calls.filter(([notification]) => notification.event === event);
    expect(calls).toHaveLength(1);
    const to = calls[0][0].to;
    return new Set(typeof to === 'string' ? [to] : to);
};

beforeEach(() => {
    vi.mocked(notify).mockClear();
});

describe('accessToOthers', () => {
    it.each(ROOT_ACCESSES.flatMap((own) => ROOT_ACCESSES.map((shared) => ({ own, shared }))))(
        'gives $own with shared $shared the stricter of both',
        ({ own, shared }) => {
            const expected = ACCESS_TO_OTHERS[levelOf(own)][levelOf(shared)];
            expect(levelOf(accessToOthers(own, shared))).toBe(expected);
        }
    );

    it('ignores the level of the own access', () => {
        expect(accessToOthers(Access.RW_User, Access.RO_DocumentRoot)).toBe(Access.RO_DocumentRoot);
        expect(accessToOthers(Access.None_StudentGroup, Access.RW_DocumentRoot)).toBe(
            Access.None_DocumentRoot
        );
    });
});

describe('Access to documents of others', () => {
    const createFixture = async (access: Access, sharedAccess: Access, permission: Permission) => {
        const author = await createTestUser();
        const reader = await createTestUser();
        const document = await createDocumentOf(author, access, sharedAccess);
        await grant(document.documentRootId, reader.id, permission);
        const ownAccess = permission ? permission.access : access;
        return { reader, document, expected: ACCESS_TO_OTHERS[levelOf(ownAccess)][levelOf(sharedAccess)] };
    };

    describe('[get]/documents/:id', () => {
        it.each(COMBINATIONS)('$name', async ({ access, sharedAccess, permission }) => {
            const { reader, document, expected } = await createFixture(access, sharedAccess, permission);

            const res = await agentAs(reader.id).get(`${API_URL}/documents/${document.id}`);

            expect(res.status).toBe(200);
            if (expected === 'None') {
                expect(res.body).toBeNull();
                return;
            }
            expect(levelOf(res.body.highestPermission)).toBe(expected);
            expect(res.body.document.data).toEqual({ secret: 42 });
        });
    });

    describe('[put]/documents/:id', () => {
        it.each(COMBINATIONS)('$name', async ({ access, sharedAccess, permission }) => {
            const { reader, document, expected } = await createFixture(access, sharedAccess, permission);

            const res = await agentAs(reader.id)
                .put(`${API_URL}/documents/${document.id}`)
                .send({ data: { secret: 0 } });

            const persisted = await prisma.document.findUniqueOrThrow({ where: { id: document.id } });
            if (expected === 'RW') {
                expect(res.status).toBe(204);
                expect(persisted.data).toEqual({ secret: 0 });
                return;
            }
            expect([403, 404]).toContain(res.status);
            expect(persisted.data).toEqual({ secret: 42 });
        });
    });

    describe('[post]/users/:id/documentRoots', () => {
        it.each(COMBINATIONS)('$name', async ({ access, sharedAccess, permission }) => {
            const { reader, document, expected } = await createFixture(access, sharedAccess, permission);

            const res = await agentAs(reader.id)
                .post(`${API_URL}/users/${reader.id}/documentRoots`)
                .send({ documentRootIds: [document.documentRootId] });

            expect(res.status).toBe(200);
            const found = res.body[0].documents.find((d: { id: string }) => d.id === document.id);
            if (expected === 'None') {
                expect(found).toBeUndefined();
                return;
            }
            expect(found.data).toEqual({ secret: 42 });
        });
    });

    describe('[post]/documents/multiple', () => {
        it.each(COMBINATIONS)('$name', async ({ access, sharedAccess, permission }) => {
            const { reader, document, expected } = await createFixture(access, sharedAccess, permission);

            const res = await agentAs(reader.id)
                .post(`${API_URL}/documents/multiple`)
                .send({ documentRootIds: [document.documentRootId] });

            expect(res.status).toBe(200);
            const found = res.body.find((d: { id: string }) => d.id === document.id);
            if (expected === 'None') {
                expect(found).toBeUndefined();
                return;
            }
            expect(found.data).toEqual({ secret: 42 });
        });
    });

    it.each([
        {
            name: 'a user RO over a group None',
            user: Access.RO_User,
            group: Access.None_StudentGroup,
            expected: 'RO'
        },
        {
            name: 'a user None over a group RW',
            user: Access.None_User,
            group: Access.RW_StudentGroup,
            expected: 'None'
        }
    ])('lets $name decide', async ({ user, group, expected }) => {
        const { reader, document } = await createFixture(Access.RW_DocumentRoot, Access.RW_DocumentRoot, {
            on: 'group',
            access: group
        });
        await grant(document.documentRootId, reader.id, { on: 'user', access: user });

        const res = await agentAs(reader.id).get(`${API_URL}/documents/${document.id}`);

        expect(res.status).toBe(200);
        expect(res.body?.highestPermission ? levelOf(res.body.highestPermission) : 'None').toBe(expected);
    });
});

describe('Documents of others with own access None, see #79', () => {
    const NONE_PERMISSIONS = PERMISSIONS.filter((p) => p !== null && levelOf(p.access) === 'None');
    const CASES = [Access.RO_DocumentRoot, Access.RW_DocumentRoot].flatMap((sharedAccess) =>
        NONE_PERMISSIONS.map((permission) => ({
            sharedAccess,
            permission: permission!,
            name: `shared ${sharedAccess}, permission ${permission!.access}`
        }))
    );

    /** Carol has no access but writes her own document too, so the root comes from the view */
    const createFixture = async (sharedAccess: Access, permission: Permission) => {
        const alice = await createTestUser();
        const carol = await createTestUser();
        const aliceDocument = await createDocumentOf(alice, Access.RW_DocumentRoot, sharedAccess);
        const documentRootId = aliceDocument.documentRootId;
        const carolDocument = await prisma.document.create({
            data: { authorId: carol.id, documentRootId, type: 'access-test', data: { secret: 7 } }
        });
        await grant(documentRootId, carol.id, permission);
        return { carol, documentRootId, aliceDocument, carolDocument };
    };

    const expectedPermissionsOf = async (documentRootId: string, userId: string) => {
        const userPermissions = await prisma.rootUserPermission.findMany({
            where: { documentRootId, userId }
        });
        const groupPermissions = await prisma.rootGroupPermission.findMany({
            where: { documentRootId, studentGroup: { users: { some: { userId } } } }
        });
        return {
            userPermissions: userPermissions.map((p) => ({ id: p.id, access: p.access, userId: p.userId })),
            groupPermissions: groupPermissions.map((p) => ({
                id: p.id,
                access: p.access,
                groupId: p.studentGroupId
            }))
        };
    };

    it.each(CASES)(
        '[post]/users/:id/documentRoots returns the root and own documents only: $name',
        async ({ sharedAccess, permission }) => {
            const { carol, documentRootId, carolDocument } = await createFixture(sharedAccess, permission);

            const res = await agentAs(carol.id)
                .post(`${API_URL}/users/${carol.id}/documentRoots`)
                .send({ documentRootIds: [documentRootId] });

            expect(res.status).toBe(200);
            expect(res.body).toHaveLength(1);
            const root = res.body[0];
            expect(root.id).toBe(documentRootId);
            expect(root.documents.map((d: { id: string }) => d.id)).toEqual([carolDocument.id]);
            expect(root.documents[0].data).toBeNull();
            const expected = await expectedPermissionsOf(documentRootId, carol.id);
            expect(root.userPermissions).toEqual(expected.userPermissions);
            expect(root.groupPermissions).toEqual(expected.groupPermissions);
        }
    );

    it.each(CASES)(
        '[post]/users/:id/documentRoots returns the root without documents: $name',
        async ({ sharedAccess, permission }) => {
            const { carol, documentRootId, carolDocument } = await createFixture(sharedAccess, permission);
            await prisma.document.delete({ where: { id: carolDocument.id } });

            const res = await agentAs(carol.id)
                .post(`${API_URL}/users/${carol.id}/documentRoots`)
                .send({ documentRootIds: [documentRootId] });

            expect(res.status).toBe(200);
            expect(res.body).toHaveLength(1);
            const root = res.body[0];
            expect(root.id).toBe(documentRootId);
            expect(root.documents).toEqual([]);
            const expected = await expectedPermissionsOf(documentRootId, carol.id);
            expect(root.userPermissions).toEqual(expected.userPermissions);
            expect(root.groupPermissions).toEqual(expected.groupPermissions);
        }
    );

    it.each(CASES)(
        '[post]/documents/multiple returns own documents only: $name',
        async ({ sharedAccess, permission }) => {
            const { carol, documentRootId, carolDocument } = await createFixture(sharedAccess, permission);

            const res = await agentAs(carol.id)
                .post(`${API_URL}/documents/multiple`)
                .send({ documentRootIds: [documentRootId] });

            expect(res.status).toBe(200);
            expect(res.body.map((d: { id: string }) => d.id)).toEqual([carolDocument.id]);
            expect(res.body[0].data).toBeNull();
        }
    );
});

describe('Access of the author to own documents', () => {
    it.each(COMBINATIONS)('$name', async ({ access, sharedAccess, permission }) => {
        const author = await createTestUser();
        const document = await createDocumentOf(author, access, sharedAccess);
        await grant(document.documentRootId, author.id, permission);
        const ownAccess = permission ? permission.access : access;

        const read = await agentAs(author.id).get(`${API_URL}/documents/${document.id}`);
        const write = await agentAs(author.id)
            .put(`${API_URL}/documents/${document.id}`)
            .send({ data: { secret: 0 } });

        expect(read.status).toBe(200);
        expect(read.body.highestPermission).toBe(ownAccess);
        expect(read.body.document.data).toEqual(levelOf(ownAccess) === 'None' ? null : { secret: 42 });
        expect(write.status).toBe(levelOf(ownAccess) === 'RW' ? 204 : 403);
    });
});

describe('Receivers of document events', () => {
    /**
     * Class 3a: the teacher administrates the author and a classmate, a guest teacher is only a member.
     * Class 3b: another teacher administrates a stranger. The locked out student is in no class.
     */
    const createSchool = async () => {
        const admin = await createTestUser(Role.ADMIN);
        const teacher = await createTestUser(Role.TEACHER);
        const otherTeacher = await createTestUser(Role.TEACHER);
        const guestTeacher = await createTestUser(Role.TEACHER);
        const author = await createTestUser();
        const mate = await createTestUser();
        const stranger = await createTestUser();
        const lockedOut = await createTestUser();
        const classGroup = await createTestStudentGroup(
            '3a',
            [teacher.id],
            [author.id, mate.id, guestTeacher.id]
        );
        await createTestStudentGroup('3b', [otherTeacher.id], [stranger.id]);
        const people = { admin, teacher, otherTeacher, guestTeacher, author, mate, stranger, lockedOut };
        return { people, classGroup };
    };
    type School = Awaited<ReturnType<typeof createSchool>>;
    type Person = keyof School['people'];

    const roomsOf = (school: School, people: Person[], rooms: IoRoom[] = []) =>
        new Set([...people.map((person) => school.people[person].id), IoRoom.ADMIN, ...rooms]);

    type Scenario = {
        name: string;
        access: Access;
        sharedAccess: Access;
        classAccess?: Access;
        authorAccess?: Access;
        lockedOutAccess?: Access;
        actor: Person;
        receivers: Person[];
        rooms?: IoRoom[];
    };

    const setUp = async (school: School, scenario: Scenario) => {
        const { people, classGroup } = school;
        const document = await createDocumentOf(people.author, scenario.access, scenario.sharedAccess);
        const documentRootId = document.documentRootId;
        if (scenario.classAccess) {
            await prisma.rootGroupPermission.create({
                data: { documentRootId, studentGroupId: classGroup.id, access: scenario.classAccess }
            });
        }
        if (scenario.authorAccess) {
            await grant(documentRootId, people.author.id, { on: 'user', access: scenario.authorAccess });
        }
        if (scenario.lockedOutAccess) {
            await grant(documentRootId, people.lockedOut.id, {
                on: 'user',
                access: scenario.lockedOutAccess
            });
        }
        return document;
    };

    const SCENARIOS: Scenario[] = [
        {
            name: 'the group but not its members when nothing is shared',
            access: Access.None_DocumentRoot,
            sharedAccess: Access.None_DocumentRoot,
            classAccess: Access.RW_StudentGroup,
            actor: 'author',
            receivers: ['author', 'teacher']
        },
        {
            name: 'everyone when it is shared and nobody has access None',
            access: Access.RO_DocumentRoot,
            sharedAccess: Access.RO_DocumentRoot,
            authorAccess: Access.RW_User,
            actor: 'author',
            receivers: ['author', 'teacher'],
            rooms: [IoRoom.ALL]
        },
        {
            name: 'everyone but a person with access None',
            access: Access.RO_DocumentRoot,
            sharedAccess: Access.RW_DocumentRoot,
            authorAccess: Access.RW_User,
            lockedOutAccess: Access.None_User,
            actor: 'author',
            receivers: ['author', 'teacher', 'mate', 'guestTeacher', 'stranger', 'otherTeacher', 'admin']
        },
        {
            name: 'only the group when it is shared but the general access is None',
            access: Access.None_DocumentRoot,
            sharedAccess: Access.RO_DocumentRoot,
            classAccess: Access.RW_StudentGroup,
            actor: 'author',
            receivers: ['author', 'teacher', 'mate', 'guestTeacher']
        },
        {
            name: 'not the author with access None, changed on behalf by the teacher',
            access: Access.RW_DocumentRoot,
            sharedAccess: Access.None_DocumentRoot,
            authorAccess: Access.None_User,
            actor: 'teacher',
            receivers: ['teacher']
        },
        {
            name: 'the teacher of the author whose group has access None',
            access: Access.RW_DocumentRoot,
            sharedAccess: Access.RO_DocumentRoot,
            classAccess: Access.None_StudentGroup,
            actor: 'admin',
            receivers: ['admin', 'teacher', 'stranger', 'otherTeacher', 'lockedOut']
        }
    ];

    it.each(SCENARIOS)('[put]/documents/:id reaches $name', async (scenario) => {
        const school = await createSchool();
        const document = await setUp(school, scenario);
        const onBehalfOf = scenario.actor === 'author' ? '' : '?onBehalfOf=true';

        const res = await agentAs(school.people[scenario.actor].id)
            .put(`${API_URL}/documents/${document.id}${onBehalfOf}`)
            .send({ data: { secret: 0 } });

        expect(res.status).toBe(204);
        expect(audienceOf(IoEvent.CHANGED_DOCUMENT)).toEqual(
            roomsOf(school, scenario.receivers, scenario.rooms)
        );
    });

    describe('when the group has RW access and nothing is shared', () => {
        const createGroupOnly = async () => {
            const school = await createSchool();
            const document = await setUp(school, SCENARIOS[0]);
            const agent = agentAs(school.people.author.id);
            const expected = roomsOf(school, ['author', 'teacher']);
            return { school, document, agent, expected };
        };

        it('[post]/documents reaches the author and their teacher only', async () => {
            const { document, agent, expected } = await createGroupOnly();

            const res = await agent
                .post(`${API_URL}/documents`)
                .send({ type: 'access-test', documentRootId: document.documentRootId, data: { secret: 1 } });

            expect(res.status).toBe(201);
            expect(audienceOf(IoEvent.NEW_RECORD)).toEqual(expected);
        });

        it('[put]/documents/:id/constraints reaches the author and their teacher only', async () => {
            const { document, agent, expected } = await createGroupOnly();

            const res = await agent
                .put(`${API_URL}/documents/${document.id}/constraints`)
                .send({ data: { uniqOnRoot: 'main' } });

            expect(res.status).toBe(200);
            expect(audienceOf(IoEvent.CHANGED_RECORD)).toEqual(expected);
        });

        it('[put]/documents/:id/linkTo/:parentId reaches the author and their teacher only', async () => {
            const { school, document, agent, expected } = await createGroupOnly();
            const parent = await prisma.document.create({
                data: {
                    authorId: school.people.author.id,
                    documentRootId: document.documentRootId,
                    type: 'parent',
                    data: {}
                }
            });
            await prisma.allowedAction.create({
                data: { action: 'update@parent_id', documentType: document.type }
            });

            const res = await agent.put(`${API_URL}/documents/${document.id}/linkTo/${parent.id}`);

            expect(res.status).toBe(200);
            expect(audienceOf(IoEvent.CHANGED_RECORD)).toEqual(expected);
        });

        it('[delete]/documents/:id reaches the author and their teacher only', async () => {
            const { document, agent, expected } = await createGroupOnly();

            const res = await agent.delete(`${API_URL}/documents/${document.id}`);

            expect(res.status).toBe(204);
            expect(audienceOf(IoEvent.DELETED_RECORD)).toEqual(expected);
        });
    });
});

describe('Receivers of document root events', () => {
    it.each([
        { name: 'nobody else when nothing is shared', sharedAccess: Access.None_DocumentRoot, rooms: [] },
        { name: 'everyone when it is shared', sharedAccess: Access.RO_DocumentRoot, rooms: [IoRoom.ALL] }
    ])('[post]/documentRoots/:id reaches $name', async ({ sharedAccess, rooms }) => {
        const student = await createTestUser();
        const mate = await createTestUser();
        const group = await createTestStudentGroup('3a', [], [student.id, mate.id]);

        const res = await agentAs(student.id)
            .post(`${API_URL}/documentRoots/${randomUUID()}`)
            .send({
                access: Access.RW_DocumentRoot,
                sharedAccess,
                groupPermissions: [{ groupId: group.id, access: Access.RW_StudentGroup }]
            });

        expect(res.status).toBe(201);
        expect(audienceOf(IoEvent.NEW_RECORD)).toEqual(new Set([student.id, IoRoom.ADMIN, ...rooms]));
    });

    it('[delete]/documentRoots/:id does not reach a group when nothing is shared', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const student = await createTestUser();
        const group = await createTestStudentGroup('3a', [], [student.id]);
        const root = await prisma.documentRoot.create({ data: { id: randomUUID() } });
        await prisma.rootGroupPermission.create({
            data: { documentRootId: root.id, studentGroupId: group.id, access: Access.RW_StudentGroup }
        });

        const res = await agentAs(admin.id).delete(`${API_URL}/documentRoots/${root.id}`);

        expect(res.status).toBe(200);
        expect(audienceOf(IoEvent.DELETED_RECORD)).toEqual(new Set([admin.id, IoRoom.ADMIN]));
    });
});
