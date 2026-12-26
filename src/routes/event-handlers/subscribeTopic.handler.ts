import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import StudentGroup from '../../models/StudentGroup.js';
import Logger from '../../utils/logger.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    ServerToClientEvents,
    TopicSubscription
} from '../socketEventTypes.js';
import { isValidTopic, TopicSubscriptionStore } from '../topicSubscriptions.js';

const onSubscribeTopic: (
    user: User,
    socket: Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>
) => ClientToServerEvents[IoClientEvent.SUBSCRIBE_TOPIC] =
    (user, socket) => async (subscription, callback) => {
        if (typeof callback !== 'function') {
            return;
        }
        if (!isValidSubscription(subscription)) {
            return callback(false);
        }
        const { topic, groupIds } = subscription;

        const request = TopicSubscriptionStore.request(topic, socket, user);
        const isAllowed = await StudentGroup.canSubscribeTopics(user, groupIds).catch((error) => {
            Logger.error(`Error checking the groups of a topic subscription: ${error}`);
            return false;
        });
        callback(isAllowed && TopicSubscriptionStore.activate(topic, socket, request, groupIds));
    };

const isValidSubscription = (subscription?: Partial<TopicSubscription> | null): boolean => {
    const groupIds: unknown = subscription?.groupIds;
    return (
        isValidTopic(subscription?.topic) &&
        Array.isArray(groupIds) &&
        groupIds.length > 0 &&
        groupIds.every((id) => typeof id === 'string')
    );
};

export default onSubscribeTopic;
