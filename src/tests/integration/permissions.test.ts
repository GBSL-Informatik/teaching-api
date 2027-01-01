import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { Access } from '../../../prisma/generated/enums.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoEvent, RecordType } from '../../routes/socketEventTypes.js';
import { IoRoom } from '../../routes/socketEvents.js';
import { notify } from '../../socketIoServer.js';
import { API_URL, agentAs, createTestStudentGroup, createTestUser } from './helpers.js';

const eventsOf = (type: RecordType) => {
    return vi
        .mocked(notify)
        .mock.calls.map(([n]) => n)
        .filter((n) => 'type' in n.message && n.message.type === type)
        .map((n) => ({ event: n.event, to: n.to }));
};

/** The permissions of one user or group, and where they are created and notified */
const KINDS = [
    {
        kind: 'user',
        path: 'permissions/user',
        type: RecordType.UserPermission,
        accesses: [Access.RO_User, Access.RW_User],
        createSubject: async () => {
            const student = await createTestUser();
            return { body: { userId: student.id }, to: [student.id, IoRoom.ADMIN] };
        },
        countOf: (documentRootId: string) => prisma.rootUserPermission.count({ where: { documentRootId } })
    },
    {
        kind: 'group',
        path: 'permissions/group',
        type: RecordType.GroupPermission,
        accesses: [Access.RO_StudentGroup, Access.RW_StudentGroup],
        createSubject: async () => {
            const group = await createTestStudentGroup('class', [], []);
            return { body: { groupId: group.id }, to: group.id };
        },
        countOf: (documentRootId: string) => prisma.rootGroupPermission.count({ where: { documentRootId } })
    }
];

describe('POST /permissions/user and /permissions/group', () => {
    it.each(KINDS)(
        'creates the $kind permission once, and then changes it instead of adding a second one',
        async ({ path, type, accesses, createSubject, countOf }) => {
            const admin = await createTestUser(Role.ADMIN);
            const { body, to } = await createSubject();
            const documentRootId = randomUUID();
            await prisma.documentRoot.create({ data: { id: documentRootId } });
            const post = (access: Access) =>
                agentAs(admin.id)
                    .post(`${API_URL}/${path}`)
                    .send({ documentRootId: documentRootId, ...body, access: access });

            const created = await post(accesses[0]);
            const changed = await post(accesses[1]);

            expect(created.status).toBe(200);
            expect(changed.status).toBe(200);
            expect(changed.body).toMatchObject({ id: created.body.id, ...body, access: accesses[1] });
            expect(await countOf(documentRootId)).toBe(1);
            expect(eventsOf(type)).toEqual([
                { event: IoEvent.NEW_RECORD, to: to },
                { event: IoEvent.CHANGED_RECORD, to: to }
            ]);
        }
    );
});
