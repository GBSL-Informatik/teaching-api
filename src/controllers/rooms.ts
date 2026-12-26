import { RequestHandler } from 'express';
import {
    closeRoom,
    roomDeletedNotifications,
    roomRecordNotifications
} from '../helpers/roomNotifications.js';
import Room, { CreateConfig, UpdateConfig } from '../models/Room.js';
import { IoEvent } from '../routes/socketEventTypes.js';
import { HTTP400Error } from '../utils/errors/Errors.js';

export const all: RequestHandler<any, any, any, { listId?: string }> = async (req, res, next) => {
    if (!req.query.listId) {
        throw new HTTP400Error('Missing listId');
    }
    const rooms = await Room.all(req.user!, req.query.listId);
    res.json(rooms);
};

export const find: RequestHandler<{ id: string }> = async (req, res, next) => {
    const room = await Room.findModel(req.user!, req.params.id);
    res.json(room);
};

export const permissions: RequestHandler<{ id: string }> = async (req, res, next) => {
    const permissions = await Room.findPermissions(req.user!, req.params.id);
    res.json(permissions);
};

export const create: RequestHandler<any, any, CreateConfig> = async (req, res, next) => {
    const model = await Room.createModel(req.user!, req.body);
    const audience = await Room.findAudience(model.room.id);

    res.notifications = roomRecordNotifications(IoEvent.NEW_RECORD, model.room, audience);
    res.status(201).json(model);
};

export const update: RequestHandler<{ id: string }, any, UpdateConfig> = async (req, res, next) => {
    const room = await Room.updateModel(req.user!, req.params.id, req.body);
    const audience = await Room.findAudience(room.id);

    res.notifications = roomRecordNotifications(IoEvent.CHANGED_RECORD, room, audience);
    res.json(room);
};

export const destroy: RequestHandler<{ id: string }> = async (req, res, next) => {
    // the audience is only known before the room is deleted
    const audience = await Room.findAudience(req.params.id);
    const room = await Room.deleteModel(req.user!, req.params.id);

    closeRoom(room.id);
    res.notifications = roomDeletedNotifications(room.id, audience);
    res.json(room);
};
