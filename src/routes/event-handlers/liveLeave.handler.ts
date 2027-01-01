import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import { leave } from '../liveChannel.js';
import { ClientToServerEvents, IoClientEvent, ServerToClientEvents } from '../socketEventTypes.js';
import { isValidParticipation } from './liveJoin.handler.js';

const onLiveLeave: (
    user: User,
    socket: Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>
) => ClientToServerEvents[IoClientEvent.LIVE_LEAVE] = (_user, socket) => (participation) => {
    if (!isValidParticipation(participation)) {
        return;
    }
    leave(socket, participation.activityId, participation.as);
};

export default onLiveLeave;
