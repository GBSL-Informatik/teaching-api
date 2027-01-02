import { isValidParticipation, leave } from '../liveChannel.js';
import { IoClientEvent } from '../socketEventTypes.js';
import type { SocketHandler } from '../socketTypes.js';

const onLiveLeave: SocketHandler<IoClientEvent.LIVE_LEAVE> = (_user, socket) => (participation) => {
    if (!isValidParticipation(participation)) {
        return;
    }
    leave(socket, participation.activityId, participation.as);
};

export default onLiveLeave;
