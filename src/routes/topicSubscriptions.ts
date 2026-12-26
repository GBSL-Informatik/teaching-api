import type { DefaultEventsMap, Socket } from 'socket.io';
import { User } from '../../prisma/generated/client.js';
import { ClientToServerEvents, ServerToClientEvents } from './socketEventTypes.js';

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, any>;

const MAX_TOPIC_LENGTH = 100;

interface Subscription {
    user: User;
    /** empty until the first request is activated */
    groupIds: string[];
    latestRequest: symbol;
}

/**
 * Holds which sockets are subscribed to a topic. Not a socket.io room, since joining a room has its own
 * rules and is broadcast to its clients, see https://github.com/GBSL-Informatik/teaching-api/issues/71
 */
class TopicSubscriptions {
    private topics = new Map<string, Map<SocketType, Subscription>>();

    /**
     * Starts a request to subscribe, which supersedes a running request of the socket for this topic.
     * An active subscription stays unchanged until the returned request is activated.
     */
    request(topic: string, socket: SocketType, user: User): symbol {
        const latestRequest = Symbol(topic);
        const subscriptions = this.topics.get(topic) ?? new Map<SocketType, Subscription>();
        const groupIds = subscriptions.get(socket)?.groupIds ?? [];
        subscriptions.set(socket, { user, groupIds, latestRequest });
        this.topics.set(topic, subscriptions);
        return latestRequest;
    }

    /**
     * Returns false if the request was superseded, or cancelled by an unsubscribe or a disconnect.
     */
    activate(topic: string, socket: SocketType, request: symbol, groupIds: string[]): boolean {
        const subscription = this.topics.get(topic)?.get(socket);
        if (subscription?.latestRequest !== request) {
            return false;
        }
        subscription.groupIds = groupIds;
        return true;
    }

    remove(topic: string, socket: SocketType) {
        const subscriptions = this.topics.get(topic);
        subscriptions?.delete(socket);
        if (subscriptions?.size === 0) {
            this.topics.delete(topic);
        }
    }

    removeSocket(socket: SocketType) {
        for (const topic of [...this.topics.keys()]) {
            this.remove(topic, socket);
        }
    }

    get(topic: string): [SocketType, Subscription][] {
        return [...(this.topics.get(topic) ?? [])];
    }
}

export const TopicSubscriptionStore = new TopicSubscriptions();

export const isValidTopic = (topic: unknown): topic is string => {
    return typeof topic === 'string' && topic.length > 0 && topic.length <= MAX_TOPIC_LENGTH;
};
