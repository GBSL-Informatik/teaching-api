# Architecture

Teaching API is the backend of [Teaching-Dev](https://github.com/GBSL-Informatik/teaching-dev), a static Docusaurus frontend that loads its dynamic content (documents, permissions, student groups, users) from this API. It is a Node.js application written in TypeScript (ES modules), using the latest language features, including `async`/`await`, and types.

## Backend

The API is an [Express 5](https://expressjs.com/) application. Data is stored in PostgreSQL and accessed through [Prisma](https://www.prisma.io/). Authentication is handled by [better-auth](https://better-auth.com/) (Microsoft Entra ID, GitHub and email/password). Clients receive real-time updates over [Socket.io](https://socket.io/). Errors are reported to Sentry in production.

```
.
├── bin                     - helper scripts
├── docs                    - generated Prisma docs and helper SQL scripts, served as static files
├── prisma
│   ├── generated           - generated Prisma client - never edit by hand
│   ├── migrations          - Prisma migrations, incl. generated view migrations - never edit applied migrations
│   ├── seed-files          - seed data for the development database
│   ├── view-migrations     - SQL views (`views/`) and the tool creating their migrations
│   └── schema.prisma       - the database schema
└── src
    ├── auth                - route guard and better-auth roles
    ├── controllers         - Express request handlers, one file per resource
    ├── helpers             - pure helpers, e.g. access level calculations and body field filtering
    ├── middleware          - Express middleware, e.g. request logging
    ├── models              - Prisma delegates extended with permission-checked model methods
    ├── routes
    │   ├── event-handlers  - handlers for client-initiated socket events
    │   ├── authConfig.ts   - access matrix: minimal role per path and method
    │   ├── liveChannel.ts  - the live channel of activities: who takes part, the limits and the access changes
    │   ├── router.ts       - all REST routes
    │   ├── socketRooms.ts  - the names of the socket rooms
    │   └── socketEvent*.ts - event types and the socket connection handling
    ├── tests/integration   - Vitest + supertest integration tests
    ├── types               - global type augmentations (e.g. `req.user`, `res.notifications`)
    ├── utils               - logger, http errors, caches and CORS origin configuration
    ├── app.ts              - Express app: middleware, auth, route guard, notifications and error handler
    ├── auth.ts             - better-auth configuration
    ├── server.ts           - entry point: http server, Socket.io and cache initialization
    └── socketIoServer.ts   - Socket.io server, `notify` and the room changes of REST requests
```

### Request flow

A request to `/api/v1/*` passes through:

1. **Session:** better-auth resolves the session from the cookie and sets `req.user`; requests without a session get `401`.
2. **Route guard:** `src/auth/guard.ts` matches the path against the access matrix in `src/routes/authConfig.ts` and checks the user's role (`student` < `teacher` < `admin`) for the method; otherwise `403`.
3. **Controller:** the handler in `src/controllers/` calls a model method with the acting user.
4. **Model:** the model in `src/models/` checks record-level permissions, queries Prisma and returns an `Api*` record, or throws an `HTTP4xxError`.
5. **Response and notifications:** the controller sends the response and sets `res.notifications`. After a successful response, the notification middleware emits them over Socket.io, except to the socket that sent the request (header `x-metadata-sid`).

Errors thrown anywhere in this chain are turned into a JSON `errors` response by the error handler in `src/app.ts`.

### Permissions

Documents belong to a **document root**. Access to a document root is defined on three levels, each with `RO`, `RW` or `None`: the root itself (`access`, `sharedAccess` for documents of other users), student groups (`RootGroupPermission`) and users (`RootUserPermission`). `src/helpers/accessPolicy.ts` converts between the levels and computes the highest access. The database views in `prisma/view-migrations/views/` resolve the documents and permissions per user.

An **activity** (`src/models/Activity.ts`, [#80](https://github.com/GBSL-Informatik/teaching-api/issues/80)) is a record with the same id as its document root, e.g. a chat, a collaborative circuit or a turtle page. Its owner and admins manage it (`canManageActivity`): they rename, delete and transfer it ([#86](https://github.com/GBSL-Informatik/teaching-api/issues/86)) and change the access of its root. Members are those with own access other than None to the root: they see the permissions of the activity other than None. Others do not find the activity at all. Activity records carry the own access of the user who receives them ([#85](https://github.com/GBSL-Informatik/teaching-api/issues/85)) and are sent to resolved users, the admins included. Gaining or losing access to an activity is sent as a new or deleted activity, a changed own access as a changed activity, also when it comes from adding someone to a student group, removing them from it, or deleting the group. Members join the activity's socket room (`JOIN_ROOM` with its id). Streaming to it needs the stream socket room (`<id>:stream`): gaining or losing write access adds or removes the sockets of a member, losing access removes them from the activity's socket room.

### Real-time updates

Sockets authenticate with a one-time token in a Socket.io middleware, so only authenticated clients connect; it puts the user on `socket.data` (typed as `SocketData` in `src/routes/socketTypes.ts`, with `IoServer` and `IoSocket`). Each socket joins the rooms of its user id, its student groups, `all`, and for admins `admin`. Notifications are addressed to these rooms. Clients can join further rooms after a permission check (`joinRoom.handler.ts`), stream document updates to group members (`STREAM_UPDATE`, checked against the `StudentGroupCache`) and, as teachers, send actions to the users they administrate (`ACTION`). Event and record types in `src/routes/socketEventTypes.ts` are shared with the frontend's `src/api/IoEventTypes.ts`.

The **live channel** of an activity ([#90](https://github.com/GBSL-Informatik/teaching-api/issues/90)) relays messages without storing them or knowing their content, e.g. the drawings of students to the screen of a teacher on the projector. A socket joins as `member` or `host` (`LIVE_JOIN`, `LIVE_LEAVE`). A host receives the messages of the members and may send to them, on whatever device. Members with write access send to the hosts and hosts to the members (`LIVE_SEND`, relayed as `LIVE_MESSAGE` with the addressed role, so a client with both roles can tell a message of a host from one of a member). Only the own access to the activity's root decides (`liveAccess` in `accessPolicy.ts`). Who takes part is held in internal socket rooms (`<id>:members`, `<id>:hosts`, `<id>:senders`), which `JOIN_ROOM` and `LEAVE_ROOM` reject. Every join and leave of a hosts room sends `LIVE_HOSTS` with the number of hosts. `updateActivitySockets` and `closeActivity` apply changed access to the open sockets at once. `LIVE_SEND` queries nothing, so the messages of a sender keep their order, and enforces the limits the socket received with `LIVE_JOIN`.
