import { User } from '../../../prisma/generated/client.js';
import { leave } from '../liveChannel.js';
import { ClientToServerEvents, IoClientEvent } from '../socketEventTypes.js';
import type { IoSocket } from '../socketTypes.js';
import { isValidParticipation } from './liveJoin.handler.js';

const onLiveLeave: (user: User, socket: IoSocket) => ClientToServerEvents[IoClientEvent.LIVE_LEAVE] =
    (_user, socket) => (participation) => {
        if (!isValidParticipation(participation)) {
            return;
        }
        leave(socket, participation.activityId, participation.as);
    };

export default onLiveLeave;
