import { RequestHandler } from 'express';
import { Access } from '../../prisma/generated/client.js';
import { activityAccessNotifications, updateActivitySockets } from '../helpers/activityEvents.js';
import RootUserPermission from '../models/RootUserPermission.js';
import { IoEvent, RecordType } from '../routes/socketEventTypes.js';
import { IoRoom } from '../routes/socketEvents.js';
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

    const { model, activityChange, isNew } = await RootUserPermission.createModel(
        req.user!,
        documentRootId,
        userId,
        access
    );
    updateActivitySockets(activityChange);

    res.notifications = [
        {
            event: isNew ? IoEvent.NEW_RECORD : IoEvent.CHANGED_RECORD,
            message: { type: RecordType.UserPermission, record: model },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...activityAccessNotifications(activityChange)
    ];
    res.status(200).json(model);
};

export const update: RequestHandler<{ id: string }, any, { access: Access }> = async (req, res, next) => {
    if (!req.params.id) {
        throw new HTTP400Error('Missing id');
    }
    const { model, activityChange } = await RootUserPermission.updateModel(
        req.user!,
        req.params.id,
        req.body.access
    );
    updateActivitySockets(activityChange);

    res.notifications = [
        {
            event: IoEvent.CHANGED_RECORD,
            message: { type: RecordType.UserPermission, record: model },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...activityAccessNotifications(activityChange)
    ];
    res.status(200).send(model);
};

export const destroy: RequestHandler<{ id: string }> = async (req, res, next) => {
    if (!req.params.id) {
        throw new HTTP400Error('Missing id');
    }
    const { model, activityChange } = await RootUserPermission.deleteModel(req.user!, req.params.id);
    updateActivitySockets(activityChange);

    res.notifications = [
        {
            event: IoEvent.DELETED_RECORD,
            message: { type: RecordType.UserPermission, id: model.id },
            to: [model.userId, IoRoom.ADMIN]
        },
        ...activityAccessNotifications(activityChange)
    ];
    res.json(model);
};
