import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { Access } from '../../../prisma/generated/enums.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { IoEvent, RecordType } from '../../routes/socketEventTypes.js';
import { IoRoom } from '../../routes/socketEvents.js';
import { notify } from '../../socketIoServer.js';
import { API_URL, agentAs, createTestUser } from './helpers.js';

const permissionEvents = () => {
    return vi
        .mocked(notify)
        .mock.calls.map(([n]) => n)
        .filter((n) => 'type' in n.message && n.message.type === RecordType.UserPermission)
        .map((n) => ({ event: n.event, to: n.to }));
};

describe('POST /permissions/user', () => {
    it('creates the permission of a user once, and then changes it instead of adding a second one', async () => {
        const admin = await createTestUser(Role.ADMIN);
        const student = await createTestUser();
        const documentRootId = randomUUID();
        await prisma.documentRoot.create({ data: { id: documentRootId } });
        const post = (access: Access) =>
            agentAs(admin.id)
                .post(`${API_URL}/permissions/user`)
                .send({ documentRootId: documentRootId, userId: student.id, access: access });

        const created = await post(Access.RO_User);
        const changed = await post(Access.RW_User);

        expect(created.status).toBe(200);
        expect(changed.status).toBe(200);
        expect(changed.body).toEqual({
            id: created.body.id,
            documentRootId: documentRootId,
            userId: student.id,
            access: Access.RW_User
        });
        const permissions = await prisma.rootUserPermission.findMany({ where: { documentRootId } });
        expect(permissions.map((p) => ({ id: p.id, access: p.access }))).toEqual([
            { id: created.body.id, access: Access.RW_User }
        ]);
        expect(permissionEvents()).toEqual([
            { event: IoEvent.NEW_RECORD, to: [student.id, IoRoom.ADMIN] },
            { event: IoEvent.CHANGED_RECORD, to: [student.id, IoRoom.ADMIN] }
        ]);
    });
});
