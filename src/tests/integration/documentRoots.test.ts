import { randomUUID } from 'crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { User } from '../../../prisma/generated/client.js';
import { Access } from '../../../prisma/generated/enums.js';
import app from '../../app.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import { API_URL, agentAs, createTestStudentGroup, createTestUser } from './helpers.js';

describe('DocumentRoots (integration)', () => {
    it('lets a student create and fetch a document root', async () => {
        const user = await createTestUser(Role.STUDENT);
        const agent = agentAs(user.id);

        const documentRootId = randomUUID();

        const createRes = await agent
            .post(`${API_URL}/documentRoots/${documentRootId}`)
            .send({ access: Access.RW_DocumentRoot });

        expect(createRes.status).toBe(201);
        expect(createRes.body.id).toBe(documentRootId);
        expect(createRes.body.access).toBe(Access.RW_DocumentRoot);

        const getRes = await agent.post(`${API_URL}/users/${user.id}/documentRoots`).send({
            documentRootIds: [documentRootId]
        });
        expect(getRes.status).toBe(200);
        expect(getRes.body.length).toBe(1);
        expect(getRes.body[0].id).toBe(documentRootId);
        expect(getRes.body[0].documents).toEqual([]);
    });

    it('rejects unauthenticated requests', async () => {
        const user = await createTestUser(Role.STUDENT);
        const documentRootId = randomUUID();

        const res = await request(app)
            .post(`${API_URL}/users/${user.id}/documentRoots`)
            .send({
                documentRootIds: [documentRootId]
            });
        expect(res.status).toBe(401);
    });

    it('rejects user to fetch others documents', async () => {
        const user = await createTestUser(Role.STUDENT);
        const otherUser = await createTestUser(Role.STUDENT);
        const documentRootId = randomUUID();

        const agent = agentAs(user.id);

        const res = await agent.post(`${API_URL}/users/${otherUser.id}/documentRoots`).send({
            documentRootIds: [documentRootId]
        });
        expect(res.status).toBe(403);
    });

    it('returns the existing document root when creating it again', async () => {
        const user = await createTestUser(Role.STUDENT);
        const documentRootId = randomUUID();

        const agent = agentAs(user.id);

        const res = await agent.post(`${API_URL}/documentRoots/${documentRootId}`).send({});
        expect(res.status).toBe(201);
        expect(res.body.id).toBe(documentRootId);

        const res2 = await agent.post(`${API_URL}/documentRoots/${documentRootId}`).send({});
        expect(res2.status).toBe(200);
        expect(res2.body.id).toBe(documentRootId);
    });

    // a second permission of the same user or group would fail as if the document root existed already
    it.each([
        { kind: 'userPermissions', subjectOf: (user: User, groupId: string) => ({ userId: user.id }) },
        { kind: 'groupPermissions', subjectOf: (user: User, groupId: string) => ({ groupId: groupId }) }
    ])('rejects a document root with two $kind for the same subject', async ({ kind, subjectOf }) => {
        const user = await createTestUser(Role.STUDENT);
        const group = await createTestStudentGroup('class', [], [user.id]);
        const subject = subjectOf(user, group.id);
        const documentRootId = randomUUID();

        const res = await agentAs(user.id)
            .post(`${API_URL}/documentRoots/${documentRootId}`)
            .send({
                [kind]: [
                    { ...subject, access: Access.RO_DocumentRoot },
                    { ...subject, access: Access.RW_DocumentRoot }
                ]
            });

        expect(res.status).toBe(400);
        expect(await prisma.documentRoot.findUnique({ where: { id: documentRootId } })).toBeNull();
    });

    it('only allows an admin to delete a document root', async () => {
        const student = await createTestUser(Role.STUDENT);
        const admin = await createTestUser(Role.ADMIN);

        const documentRootId = randomUUID();
        await agentAs(student.id)
            .post(`${API_URL}/documentRoots/${documentRootId}`)
            .send({ access: Access.RW_DocumentRoot });

        const forbidden = await agentAs(student.id).delete(`${API_URL}/documentRoots/${documentRootId}`);
        expect(forbidden.status).toBe(403);

        const ok = await agentAs(admin.id).delete(`${API_URL}/documentRoots/${documentRootId}`);
        expect(ok.status).toBe(200);
    });
});
