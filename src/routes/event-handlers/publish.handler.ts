import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../../prisma/generated/client.js';
import StudentGroup from '../../models/StudentGroup.js';
import Logger from '../../utils/logger.js';
import {
    ClientToServerEvents,
    IoClientEvent,
    IoEvent,
    ServerToClientEvents,
    TopicMessage,
    TopicPublication
} from '../socketEventTypes.js';
import { isValidTopic, TopicSubscriptionStore } from '../topicSubscriptions.js';

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

const MAX_MESSAGE_BYTES = 256 * 1024;
export const MAX_MESSAGES_PER_SECOND = 50;

/**
 * Synchronous on purpose: awaiting before the relay could change the order of the messages.
 */
const onPublish: (user: User, socket: SocketType) => ClientToServerEvents[IoClientEvent.PUBLISH] = (
    user,
    socket
) => {
    const isWithinRateLimit = createRateLimit(MAX_MESSAGES_PER_SECOND);

    return (publication, callback) => {
        if (typeof callback !== 'function') {
            return;
        }
        if (!isWithinRateLimit()) {
            return callback(0);
        }
        try {
            callback(isValidPublication(publication) ? relay(user, socket, publication) : 0);
        } catch (error) {
            // serializing deeply nested data exceeds the call stack, which would stop the server
            Logger.error(`Error relaying a topic message of user ${user.id}: ${error}`);
            callback(0);
        }
    };
};

const createRateLimit = (maxPerSecond: number) => {
    let recentCalls: number[] = [];
    return (): boolean => {
        const now = performance.now();
        recentCalls = recentCalls.filter((calledAt) => now - calledAt < 1000);
        if (recentCalls.length >= maxPerSecond) {
            return false;
        }
        recentCalls.push(now);
        return true;
    };
};

const isValidPublication = (publication?: TopicPublication | null): publication is TopicPublication => {
    return (
        isValidTopic(publication?.topic) &&
        Buffer.byteLength(JSON.stringify(publication)) <= MAX_MESSAGE_BYTES
    );
};

/** returns the number of sockets the message was sent to */
const relay = (sender: User, socket: SocketType, { topic, data }: TopicPublication): number => {
    const message: TopicMessage = { topic, userId: sender.id, data };
    const receivers = TopicSubscriptionStore.get(topic).filter(([subscriber, { user, groupIds }]) => {
        return (
            subscriber !== socket &&
            groupIds.some((groupId) => StudentGroup.receivesTopicsOf(user, sender.id, groupId))
        );
    });
    receivers.forEach(([subscriber]) => subscriber.emit(IoEvent.TOPIC_MESSAGE, message));
    return receivers.length;
};

export default onPublish;
