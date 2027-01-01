import { RequestHandler } from 'express';
import { User as DbUser } from '../../prisma/generated/client.js';
import User from '../models/User.js';
import { IoEvent } from '../routes/socketEventTypes.js';

export const user: RequestHandler = async (req, res) => {
    res.json((req as any).user);
};

export const find: RequestHandler<{ id: string }> = async (req, res, next) => {
    const user = await User.findModel(req.params.id);
    res.json(user);
};

export const update: RequestHandler<{ id: string }, any, { data: DbUser }> = async (req, res, next) => {
    const { model, roleChanged } = await User.updateModel((req as any).user!, req.params.id, req.body.data);
    if (roleChanged) {
        // the sockets of the user keep the role they connected with, a reload connects them again
        res.notifications = [{ event: IoEvent.ACTION, message: { type: 'nav-reload' }, to: [model.id] }];
    }
    res.status(200).json(model);
};

export const all: RequestHandler = async (req, res, next) => {
    const users = await User.all((req as any).user!);
    res.json(users);
};
