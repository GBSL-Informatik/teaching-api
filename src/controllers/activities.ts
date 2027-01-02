import { RequestHandler } from 'express';
import {
    activityDeletedNotifications,
    activityRecordNotifications,
    activityUpdateNotifications,
    closeActivity,
    updateActivitySockets
} from '../helpers/activityEvents.js';
import Activity, { CreateConfig, UpdateConfig } from '../models/Activity.js';
import { IoEvent } from '../routes/socketEventTypes.js';
import { HTTP400Error } from '../utils/errors/Errors.js';

export const all: RequestHandler<any, any, any, { listId?: string }> = async (req, res, next) => {
    if (!req.query.listId) {
        throw new HTTP400Error('Missing listId');
    }
    const activities = await Activity.all(req.user!, req.query.listId);
    res.json(activities);
};

export const find: RequestHandler<{ id: string }> = async (req, res, next) => {
    const activity = await Activity.findModel(req.user!, req.params.id);
    res.json(activity);
};

export const permissions: RequestHandler<{ id: string }> = async (req, res, next) => {
    const permissions = await Activity.findPermissions(req.user!, req.params.id);
    res.json(permissions);
};

export const allPermissions: RequestHandler<any, any, any, { listId?: string }> = async (req, res, next) => {
    if (!req.query.listId) {
        throw new HTTP400Error('Missing listId');
    }
    const permissions = await Activity.allPermissions(req.user!, req.query.listId);
    res.json(permissions);
};

export const create: RequestHandler<any, any, CreateConfig> = async (req, res, next) => {
    const model = await Activity.createModel(req.user!, req.body);
    const audience = await Activity.findAudience(model.activity.id);

    res.notifications = activityRecordNotifications(IoEvent.NEW_RECORD, model.activity, audience);
    res.status(201).json(model);
};

export const update: RequestHandler<{ id: string }, any, UpdateConfig> = async (req, res, next) => {
    const { model, activityChanges } = await Activity.updateModel(req.user!, req.params.id, req.body);
    activityChanges.forEach(updateActivitySockets);

    res.notifications = activityChanges.flatMap(activityUpdateNotifications);
    res.json(model);
};

export const destroy: RequestHandler<{ id: string }> = async (req, res, next) => {
    // the audience is only known before the activity is deleted
    const audience = await Activity.findAudience(req.params.id);
    const activity = await Activity.deleteModel(req.user!, req.params.id);

    closeActivity(activity.id);
    res.notifications = activityDeletedNotifications(activity.id, audience);
    res.json(activity);
};
