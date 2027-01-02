import isListOfIds from '../../helpers/isListOfIds.js';
import StudentGroup from '../../models/StudentGroup.js';
import User from '../../models/User.js';
import Logger from '../../utils/logger.js';
import { Action, IoClientEvent, IoEvent } from '../socketEventTypes.js';
import type { SocketHandler } from '../socketTypes.js';

const onAction: SocketHandler<IoClientEvent.ACTION> = (user, socket) => async (navRequest, onDone) => {
    if (typeof onDone !== 'function') {
        return;
    }
    if (!isValidAction(navRequest)) {
        return onDone(false);
    }
    try {
        const groupIds = await StudentGroup.findAdministratedIds(user, navRequest.roomIds);
        const userIds = await User.findAdministratedIds(user, navRequest.userIds);
        const audience = [...groupIds, ...userIds];
        // socket.to([]) would send to every client
        if (audience.length > 0) {
            socket.to(audience).except(socket.id).emit(IoEvent.ACTION, navRequest.action);
        }
    } catch (error) {
        Logger.error(`Error sending the action of user ${user.id}: ${error}`);
        return onDone(false);
    }
    onDone(true);
};

const isValidAction = (navRequest?: Partial<Action> | null): navRequest is Action => {
    return isListOfIds(navRequest?.roomIds) && isListOfIds(navRequest?.userIds);
};

export default onAction;
