import { User } from '../../../prisma/generated/client.js';
import { Role } from '../../models/User.js';
import prisma from '../../prisma.js';
import Logger from '../../utils/logger.js';
import { Action, ClientToServerEvents, IoClientEvent, IoEvent } from '../socketEventTypes.js';
import type { IoSocket } from '../socketTypes.js';

const onAction: (user: User, socket: IoSocket) => ClientToServerEvents[IoClientEvent.ACTION] =
    (user, socket) => (navRequest, onDone) => {
        if (typeof onDone !== 'function') {
            return;
        }
        if (!isValidAction(navRequest)) {
            return onDone(false);
        }
        if (user.role === Role.ADMIN) {
            const audience = [...navRequest.roomIds, ...navRequest.userIds];
            // socket.to([]) would send to every client
            if (audience.length > 0) {
                socket.to(audience).except(socket.id).emit(IoEvent.ACTION, navRequest.action);
            }
            return onDone(true);
        }
        if (navRequest.roomIds.length === 0) {
            // check that only administrated users receive the action
            return prisma.user
                .findMany({
                    where: {
                        id: { in: navRequest.userIds },
                        studentGroups: {
                            some: {
                                studentGroup: {
                                    users: {
                                        some: {
                                            userId: user.id,
                                            isAdmin: true
                                        }
                                    }
                                }
                            }
                        }
                    },
                    distinct: ['id'],
                    select: { id: true }
                })
                .then((users) => {
                    if (users.length > 0) {
                        socket
                            .to(users.map((u) => u.id))
                            .except(socket.id)
                            .emit(IoEvent.ACTION, navRequest.action);
                    }
                    onDone(true);
                })
                .catch((err) => {
                    Logger.error(`Error checking user access for action: ${err}`);
                    onDone(false);
                });
        }
        // check access first
        (navRequest.roomIds.length > 0
            ? prisma.studentGroup
                  .findMany({
                      where: {
                          id: { in: navRequest.roomIds },
                          users: { some: { userId: user.id, isAdmin: true } }
                      },
                      select: { id: true }
                  })
                  .then((sg) => {
                      return sg.map((group) => group.id);
                  })
            : Promise.resolve([])
        )
            .then((groupIds) => {
                return (
                    navRequest.userIds.length > 0
                        ? prisma.studentGroup
                              .findMany({
                                  where: {
                                      AND: [
                                          { users: { some: { userId: { in: navRequest.userIds } } } },
                                          { users: { some: { userId: user.id, isAdmin: true } } }
                                      ]
                                  },
                                  select: { users: { select: { userId: true } } }
                              })
                              .then((studentGroups) => {
                                  return studentGroups
                                      .flatMap((group) => group.users.flatMap((user) => user.userId))
                                      .filter((id) => navRequest.userIds.includes(id));
                              })
                        : Promise.resolve([])
                ).then((userIds) => {
                    const audience = [...userIds, ...groupIds];
                    if (audience.length > 0) {
                        socket.to(audience).except(socket.id).emit(IoEvent.ACTION, navRequest.action);
                    }
                    onDone(true);
                });
            })
            .catch((error) => {
                Logger.error(`Error checking room access for action: ${error}`);
                onDone(false);
            });
    };

export const isListOfIds = (ids: unknown): ids is string[] => {
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string');
};

const isValidAction = (navRequest?: Partial<Action> | null): navRequest is Action => {
    return isListOfIds(navRequest?.roomIds) && isListOfIds(navRequest?.userIds);
};

export default onAction;
