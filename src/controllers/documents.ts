import type { JsonObject } from '@prisma/client/runtime/client';
import { RequestHandler } from 'express';
import { Document as DbDocument, Prisma } from '../../prisma/generated/client.js';
import { NoneAccess, RWAccess } from '../helpers/accessPolicy.js';
import readerRooms from '../helpers/readerRooms.js';
import Document, { ApiDocument, cleanupDocument, UniquenessConstraints } from '../models/Document.js';
import DocumentRoot from '../models/DocumentRoot.js';
import prisma from '../prisma.js';
import { ChangedDocument, IoEvent, RecordType } from '../routes/socketEventTypes.js';
import { HTTP403Error, HTTP404Error } from '../utils/errors/Errors.js';

export const find: RequestHandler<{ id: string }> = async (req, res, next) => {
    const document = await Document.findModel((req as any).user!, req.params.id);
    res.json(document);
};

export const create: RequestHandler<any, any, DbDocument, { onBehalfOf?: 'true' }> = async (
    req,
    res,
    next
) => {
    const { type, documentRootId, data, parentId, uniqOnRoot, uniqOnParent } = req.body;
    const { onBehalfOf } = req.query;
    const onBehalfUserId = onBehalfOf === 'true' ? req.body.authorId : undefined;
    const { model, exists } = await Document.createModel(
        (req as any).user!,
        type,
        documentRootId,
        data,
        !parentId ? undefined : parentId,
        uniqOnRoot,
        uniqOnParent,
        onBehalfUserId
    ).catch((err) => {
        if (err.code === 'P2002') {
            return DocumentRoot.findModel((req as any).user!, documentRootId).then((existing) => {
                const uid = onBehalfUserId ?? (req as any).user!.id;
                const isExisting = (doc: ApiDocument) => {
                    if (doc.authorId !== uid || doc.type !== type || doc.documentRootId !== documentRootId) {
                        return false;
                    }
                    if (uniqOnRoot && doc.uniqOnRoot === uniqOnRoot) {
                        return true;
                    }
                    if (uniqOnParent && doc.parentId === parentId && doc.uniqOnParent === uniqOnParent) {
                        return true;
                    }
                    return false;
                };
                const doc = existing?.documents.find(isExisting);
                if (doc) {
                    return { model: cleanupDocument(doc), exists: true };
                }
                throw new HTTP403Error('Unique constraint violation');
            });
        }
        throw err;
    });
    const readers = await DocumentRoot.findReaders(model.documentRootId, model.authorId);
    res.notifications = [
        {
            event: IoEvent.NEW_RECORD,
            message: { type: RecordType.Document, record: model },
            to: readerRooms((req as any).user!, readers)
        }
    ];
    const status = exists ? 200 : 201;
    res.status(status).json(model);
};

export const update: RequestHandler<
    { id: string },
    any,
    { data: JsonObject },
    { onBehalfOf?: 'true' }
> = async (req, res, next) => {
    const { onBehalfOf } = req.query;
    const model = await Document.updateModel(
        (req as any).user!,
        req.params.id,
        req.body.data,
        onBehalfOf === 'true'
    );
    const change: ChangedDocument = {
        id: model.id,
        data: model.data,
        updatedAt: model.updatedAt
    };
    const readers = await DocumentRoot.findReaders(model.documentRootId, model.authorId);
    res.notifications = [
        {
            event: IoEvent.CHANGED_DOCUMENT,
            message: change,
            to: readerRooms((req as any).user!, readers)
        }
    ];

    res.status(204).send();
};

export const updateConstraints: RequestHandler<
    { id: string },
    any,
    { data: { uniqOnRoot?: string; uniqOnParent?: string } }
> = async (req, res, next) => {
    const change: UniquenessConstraints = {};
    const { data } = req.body;
    if ('uniqOnRoot' in data && (!!data.uniqOnRoot || data.uniqOnRoot === null)) {
        change.uniqOnRoot = data.uniqOnRoot;
    }
    if ('uniqOnParent' in data && (!!data.uniqOnParent || data.uniqOnParent === null)) {
        change.uniqOnParent = data.uniqOnParent;
    }
    if (Object.keys(change).length === 0) {
        throw new HTTP403Error('No valid constraints to update');
    }
    const model = await Document.updateConstraints((req as any).user!, req.params.id, change);
    const readers = await DocumentRoot.findReaders(model.documentRootId, model.authorId);

    const updated = cleanupDocument(model);
    res.notifications = [
        {
            event: IoEvent.CHANGED_RECORD,
            message: { type: RecordType.Document, record: updated },
            to: readerRooms((req as any).user!, readers)
        }
    ];
    res.status(200).json(updated);
};

const childrenSql = (parentId: string) => {
    return Prisma.sql`
        WITH RECURSIVE tree as (
            -- start with the requested event
            SELECT *
            FROM documents
            WHERE id = ${parentId}::uuid
            
            UNION
            -- recursively select all descendants
            SELECT d.*
            FROM documents d
            INNER JOIN tree
            ON d.parent_id=tree.id
        ) -- get first ancestor 
        SELECT * FROM tree WHERE parent_id IS NOT NULL;
    `;
};

export const linkTo: RequestHandler<{ id: string; parentId: string }, any, any> = async (req, res, next) => {
    if (req.params.id === req.params.parentId) {
        throw new HTTP403Error('Not allowed to link to self');
    }
    const current = await Document.findModel((req as any).user!, req.params.id);
    if (!current || !RWAccess.has(current.highestPermission)) {
        throw new HTTP404Error('Model not found');
    }
    const children = await prisma.$queryRaw<DbDocument[]>(childrenSql(current.document.id));
    if (children.some((c) => c.id === req.params.parentId)) {
        throw new HTTP403Error(
            "No circular links allowed (trying to link a document to one of it's children)"
        );
    }
    const linkTo = await Document.findModel((req as any).user!, req.params.parentId);
    if (!linkTo || NoneAccess.has(linkTo.highestPermission)) {
        throw new HTTP404Error('Model linking to not found');
    }
    if (linkTo.document.authorId !== current.document.authorId) {
        throw new HTTP403Error('Not allowed to relink a model to anothers document');
    }
    const allowedAction = await prisma.allowedAction.findFirst({
        where: {
            action: 'update@parent_id',
            documentType: current?.document.type
        }
    });
    if (!allowedAction) {
        throw new HTTP403Error('Not allowed to relink this model');
    }
    const updated = await prisma.document.update({
        where: {
            id: current.document.id
        },
        data: {
            parent: {
                connect: { id: linkTo.document.id }
            }
        }
    });
    const readers = await DocumentRoot.findReaders(updated.documentRootId, updated.authorId);
    res.notifications = [
        {
            event: IoEvent.CHANGED_RECORD,
            message: {
                type: RecordType.Document,
                record: updated
            },
            to: readerRooms((req as any).user!, readers)
        }
    ];

    res.status(200).json(updated);
};

export const destroy: RequestHandler<{ id: string }> = async (req, res, next) => {
    const model = await Document.deleteModel((req as any).user!, req.params.id);
    const readers = await DocumentRoot.findReaders(model.documentRootId, model.authorId);
    res.notifications = [
        {
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.Document, id: model.id },
            to: readerRooms((req as any).user!, readers)
        }
    ];
    res.status(204).send();
};
