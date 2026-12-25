import { RequestHandler } from 'express';
import { Access } from '../../prisma/generated/client.js';
import { roomMemberNotifications } from '../helpers/roomNotifications.js';
import RootUserPermission from '../models/RootUserPermission.js';
import { IoEvent, RecordType } from '../routes/socketEventTypes.js';
import { IoRoom } from '../routes/socketEvents.js';
import { leaveRoom } from '../socketIoServer.js';
import { HTTP400Error } from '../utils/errors/Errors.js';

export const create: RequestHandler<
    any,
    any,
    { documentRootId: string; userId: string; access: Access }
> = async (req, res, next) => {
    const { documentRootId, userId, access } = req.body;

    if (!(documentRootId && userId && access)) {
        throw new HTTP400Error('Missing documentRootId, userId or access');
    }

    const { model, roomMembers } = await RootUserPermission.createModel(
        (req as any).user!,
        documentRootId,
        userId,
        access
    );
    leaveRoom(roomMembers?.lostIds ?? [], model.documentRootId);

    res.notifications = [
        {
            event: IoEvent.NEW_RECORD,
            message: { type: RecordType.UserPermission, record: model },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...roomMemberNotifications(roomMembers)
    ];
    res.status(200).json(model);
};

export const update: RequestHandler<{ id: string }, any, { access: Access }> = async (req, res, next) => {
    if (!req.params.id) {
        throw new HTTP400Error('Missing id');
    }
    const { model, roomMembers } = await RootUserPermission.updateModel(
        (req as any).user!,
        req.params.id,
        req.body.access
    );
    leaveRoom(roomMembers?.lostIds ?? [], model.documentRootId);

    res.notifications = [
        {
            event: IoEvent.CHANGED_RECORD,
            message: { type: RecordType.UserPermission, record: model },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...roomMemberNotifications(roomMembers)
    ];
    res.status(200).send(model);
};

export const destroy: RequestHandler<{ id: string }> = async (req, res, next) => {
    if (!req.params.id) {
        throw new HTTP400Error('Missing id');
    }
    const { model, roomMembers } = await RootUserPermission.deleteModel((req as any).user!, req.params.id);
    leaveRoom(roomMembers?.lostIds ?? [], model.documentRootId);

    res.notifications = [
        {
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.UserPermission, id: model.id },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...roomMemberNotifications(roomMembers)
    ];
    res.json(model);
};
