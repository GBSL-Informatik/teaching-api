import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import { ClientToServerEvents, IoClientEvent, ServerToClientEvents } from '../socketEventTypes.js';
import { TopicSubscriptionStore } from '../topicSubscriptions.js';

const onUnsubscribeTopic: (
    user: User,
    socket: Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>
) => ClientToServerEvents[IoClientEvent.UNSUBSCRIBE_TOPIC] = (_user, socket) => (topic) => {
    TopicSubscriptionStore.remove(topic, socket);
};

export default onUnsubscribeTopic;
