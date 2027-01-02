---
name: design-reviewer
description: Review a design or a completed diff for Teaching API as its long-term owner, checking that every concern keeps one model and that new complexity is worth what it costs. Use when planning or completing a task that adds a new mechanism (endpoint family, model, socket event, cache, auth flow, error reporting or dependency), and once on the whole branch before opening a pull request.
---

# Design Reviewer

Review as the developer who will maintain this code for the next years. Two lenses, one review:

- **Coherence:** each concern is solved by one model. Every change, especially AI-assisted, can add a second locally valid model that does not fit the first ([The Decoherence Trap](https://maevyn.codes/decoherence), background for humans; no need to fetch it). Decoherence only goes away when code changes.
- **Cost:** every new concept, state, branch and failure path is something a maintainer must understand. It needs a real requirement that justifies it.

## Core questions

> 1. Does this change add a second way of doing something the codebase already does, and if so, does it remove the first?
> 2. What will a maintainer need to understand that they did not before, and could a simpler change deliver most of the value?

## Established models

Compare the change against this table, not against memory. A concern listed here has exactly one accepted model. If the change deliberately replaces a model, update this table in the same pull request.

| Concern | Model | Where | Accepted exceptions |
| --- | --- | --- | --- |
| REST endpoint | route in `router.ts` + access rule (path, methods, `minRole`) in `authConfig.accessMatrix` + `RequestHandler` in the resource's controller | `src/routes/router.ts`, `src/routes/authConfig.ts`, `src/controllers/` | better-auth's own endpoints under `/api/auth/*` (`toNodeHandler(auth)` in `app.ts`) |
| Authentication | better-auth session resolved in `app.ts`, sets `req.user`; sockets authenticate with a one-time token (`verifyOneTimeToken`) in an `io.use` middleware, which sets `socket.data.user` (`SocketData`, with `IoServer` / `IoSocket` in `socketTypes.ts`) | `src/auth.ts`, `src/app.ts`, `src/routes/socketEvents.ts`, `src/routes/socketTypes.ts` | integration tests mock `auth.api.getSession` with the `x-test-user-id` header and `verifyOneTimeToken` with the user id as token (`src/tests/integration/setup.ts`) |
| Role-based access | `Role` (`student` < `teacher` < `admin`) with `getAccessLevel` / `hasElevatedAccess`; per-route check by `routeGuard` | `src/models/User.ts`, `src/auth/guard.ts` | better-auth `teacher` role (`src/auth/permissions.ts`) for better-auth's admin plugin endpoints |
| Record-level access | model method taking the acting user (`actor`) as first argument, checking permissions and throwing `HTTP403Error` / `HTTP404Error`; document root access through `Access` and the helpers in `accessPolicy.ts` | `src/models/`, `src/helpers/accessPolicy.ts` | the views in `prisma/view-migrations/views/` resolve the same access in SQL for `DocumentRoot.findModel` / `findManyModels`; they must follow `accessPolicy.ts` and `prepareDocument` |
| Data access | Prisma delegate extended by `Object.assign(db, { findModel, createModel, updateModel, deleteModel, … })`, exported as default; raw SQL only through `Prisma.sql` | `src/models/*.ts`, `src/prisma.ts` | direct `prisma.*` calls in `controllers/admins.ts` (admin and teacher user management: allowed actions, password logins, export) and `documents.linkTo` (recursive children query) |
| Api records | `Api*` types and `prepare*` / `asApiRecord` functions that remove internal fields before records leave the model | `src/models/`, `src/helpers/StudentGroup.asApiRecord.ts`, `src/helpers/prepareDocumentRoot.ts` | — |
| Writable fields | `createDataExtractor(allowedFields, adminOnly)` per model | `src/helpers/dataExtractor.ts` | — |
| HTTP errors | throw `HTTP400Error` … `HTTP500Error`; the error handler in `app.ts` builds the `{ errors: [...] }` response | `src/utils/errors/`, `src/app.ts` | `401` / `403` JSON responses of the session middleware and `routeGuard`; `res.status(404)` in `studentGroups.update` (pre-existing, migrate when touched) |
| Real-time notifications | controllers set `res.notifications`; the middleware in `app.ts` calls `notify` after a successful response, except to the sender (`x-metadata-sid`); `notify`, `joinRoom` and `leaveRoom` skip an empty list of rooms, which socket.io would treat as every socket | `src/app.ts`, `src/socketIoServer.ts` | `notify` / `getIo()` in better-auth hooks (`src/auth.ts`), which run outside our controllers |
| Activity management | `canManageActivity` (owner and admins) decides every manager check; changes of an activity root's access (permissions, `access`, `sharedAccess`) and of its owner (#86) run through `DocumentRoot.changeAccess`, which enforces it and reports who gained or lost access; changes of the members of student groups (adding, removing, deleting a group with its subgroups) through `DocumentRoot.changeGroupMembers`, which reports the same for each activity with a permission for these groups, after the group check of `StudentGroup` | `src/helpers/accessPolicy.ts`, `src/models/Activity.ts`, `src/models/DocumentRoot.ts`, `src/models/StudentGroup.ts` | managers keep managing without own access to the root, reading its documents follows their permissions; the root's `access` may be other than None (every user becomes a member), the frontend does not offer it (owner decisions) |
| Receivers of activity records | resolved users, never group rooms: `ActivityAudience` with the own access of each one (owner and admins with `canManage: true`, members with `false`), from `Activity.findAudience` or `ActivityAudienceChange` for gained, lost or changed access, computed in `activityAudience.ts` and mapped to one record per own access by `activityEvents.ts` (#85); controllers pass `activityChanges` to `applyActivityChanges`, which also updates the open sockets; members get the permissions of the root without those with access None (`withoutNonePermissions`, D5); an unchanged root goes only to those whose own access changed | `src/models/Activity.ts`, `src/helpers/activityAudience.ts`, `src/helpers/activityEvents.ts` | — |
| Receivers of document events | `DocumentRoot.findReaders` (author unless None, teachers of the author, and those who may read documents of others) mapped to rooms by `readerRooms` | `src/models/DocumentRoot.ts`, `src/helpers/readerRooms.ts` | `documentRoots.update` notifies `IoRoom.ALL`: document roots carry no document data; roots of activities go to their managers, and to their members without the permissions with access None (`activityRootNotifications`); the author's teachers also receive documents in activities they are not members of (owner decision) |
| Socket rooms | all named in `socketRooms.ts`: user id, student group id, `IoRoom.ALL`, `IoRoom.ADMIN`; further rooms only through `JOIN_ROOM` with its permission checks; streaming to an activity needs its stream room (`streamRoomOf`), joined by `startDynamicRoomStream`; people who lose access to an activity, or write access to its documents of others, are removed with `leaveRoom` (`updateActivitySockets` in `activityEvents.ts`, which also adds those who gain write access); the live rooms of an activity only through `LIVE_JOIN` / `LIVE_LEAVE` and `updateLiveRoles` | `src/routes/socketRooms.ts`, `src/routes/event-handlers/joinRoom.handler.ts`, `src/routes/event-handlers/streamUpdate.handler.ts`, `src/socketIoServer.ts` | — |
| Live channel | messages relayed between the members and the hosts of an activity without storing them: `LIVE_JOIN` / `LIVE_LEAVE` / `LIVE_SEND`, who takes part in the socket rooms of `liveChannel.ts` (named in `socketRooms.ts`), decided by the own access alone (`liveAccess`, through `Activity.findAccess` at join and `updateActivitySockets` / `closeActivity` on changes); `LIVE_HOSTS` from the adapter's join and leave events of hosts rooms; the same limits for every activity (`LIVE_LIMITS`), sent with `LIVE_JOIN` | `src/routes/liveChannel.ts`, `src/routes/event-handlers/live*.handler.ts`, `src/helpers/accessPolicy.ts`, `src/routes/socketEvents.ts` | — |
| Socket contract | `IoEvent`, `IoClientEvent`, `RecordType` and `TypeRecordMap` in one file, mirrored by the frontend's `src/api/IoEventTypes.ts` | `src/routes/socketEventTypes.ts` | — |
| Client socket events | one handler factory per `IoClientEvent`, typed as `SocketHandler<E>` (`(user, socket) => handler`); clients may send anything, so each handler of an event with acknowledgement first ignores an event without a callback, then acknowledges `false` for arguments an `isValid*` check rejects, and catches errors of serializing client data | `src/routes/event-handlers/` | — |
| In-memory caches | `StudentGroupCache` (`StreamableGroupUserCacheStore`), updated by the `StudentGroup` model methods | `src/utils/StudentGroup.cache.ts`, `src/models/StudentGroup.ts` | — |
| Schema changes | `schema.prisma` + `prisma migrate dev`; views in `view-migrations/views/` + `yarn db:migrate-view`; manual deployment steps in `CHANGELOG.md` | `prisma/` | — |
| Configuration | `process.env`, documented in the README table and `.example.env` | `src/`, `README.md`, `.example.env` | — |
| Logging and error tracking | `Logger` (winston), request logging through morgan; Sentry in production | `src/utils/logger.ts`, `src/middleware/morgan.middleware.ts`, `src/instrumentation.ts` | `console.log` of Prisma queries in `src/prisma.ts` (pre-existing, migrate when touched) |
| Tests | integration tests with supertest through `agentAs`, against a dedicated test database reset after each test | `src/tests/integration/` | single socket event handlers are called directly with `createFakeSocket` (`helpers.ts`); tests that depend on connections or on who receives a message start a real server with `startSocketServer` (`socketServer.ts`), which also receives the live room changes of REST requests (`updateLiveRoles`, mocked in `setup.ts`); the functions of `socketIoServer.ts` are tested against a fake socket.io `Server` (`socketIoServer.test.ts`) |

## What to check

**Coherence**

1. **Find before you build.** Before adding a mechanism, look up the concern in the table, then search for it (`rg` for the model method, helper or event type). Reuse what exists. A concern that is missing from the table but already has a recurring pattern in the code is a finding too: add it to the table.
2. **One model per concern.** A new model is only acceptable if it replaces the old one, with all usages migrated in this pull request. If the migration touches more than the files already in the diff plus a handful of call sites, state the transition in the pull request instead (old model, new model, remaining call sites), and do not start another transition in the same area.
3. **Remove what you replace.** No superseded paths, dead fallbacks or shims. A shim that must stay gets a comment with its reason and removal condition.
4. **Fit the abstraction, do not bend it.** Flags, special cases or `as unknown as` to make a use fit an existing abstraction mean the abstraction is wrong for this use or the use belongs elsewhere. Existing casts elsewhere are no precedent.
5. **One contract per module.** Errors reported one way, the acting user received one way (as the `actor` parameter of model methods), names following one scheme (`findModel`, `createModel`, `updateModel`, `deleteModel`, `all`).
6. **Keep the frontend contract.** Changes to routes, request or response shapes, `Api*` types or socket events need a matching change in teaching-dev (`src/api/`). Prefer additive changes; a breaking change needs an owner decision and a coordinated release.
7. **Respect ownership.** Permission checks belong in models, not in controllers or socket handlers; Prisma queries belong in models, outside the accepted exceptions.

**Cost**

8. **Necessity.** Name the student or teacher problem each new mechanism solves. Optimizations and edge cases need evidence (a bug, a measurement, a real class), not hypothetical flexibility.
9. **Lifecycle and ownership.** Who creates, refreshes and invalidates each cache entry, socket listener, room membership or timer? Module-level state lives as long as the process and is not shared between instances.
10. **Failure paths specific to this platform.** Check, where relevant:
    - users without the expected permissions (student, teacher, admin, member or admin of a student group, user without any access) for every endpoint and socket event;
    - notifications reaching only rooms whose members may see the record, and none for failed requests;
    - concurrent requests and unique constraints (Prisma `P2002`), multi-step writes outside a transaction;
    - migrations on existing production data: defaults, data migrations, required `CHANGELOG.md` steps;
    - socket events from clients that never joined the room, or with ids they do not own.
11. **Query cost.** Endpoints that load all documents of a root, a group or a class must not issue one query per record (N+1), and must not load more relations than the response needs.
12. **Coupling, dependencies and size.** Flag private Prisma, Express, Socket.io or better-auth internals without a comment naming the dependency, new packages that existing code could cover, and independent concerns that should ship as separate pull requests.

Do not reject justified complexity, and do not measure maintainability by line count, file count or number of abstractions. Coherence is not deduplication at any cost: unify what does the same thing, not what looks alike, and keep separate models where the domains differ. Never simplify away a user-facing guarantee or an owner-approved requirement.

## Process

The review reads and reports; it does not edit files. The fixes are implemented once the review is complete.

1. **Pick the diff.**
   - After a task that adds a new mechanism: the task's commits, all of them, not just the last edit (`git diff <commit before the task>..HEAD`).
   - Before opening the pull request: the whole branch against the branch the pull request targets, from their merge base (`git diff $(git merge-base origin/<target> HEAD)`). Branches are often stacked, so the target is not always `main`, and diffing against `main` would review the parent branches too.
2. List the concerns the diff touches and look each up in the table. If a symbol the table names no longer exists (`rg` finds nothing), report the table fix first. For each concern, count the models before and after the change; search the code, do not rely on memory.
3. Go through the checks above. Skip the ones that do not apply; do not pad the review.
4. Classify each finding:
   - **Introduced by this change:** must be fixed before reporting back to the user.
   - **Pre-existing, in code this change touches:** fix it if it is small and in scope; otherwise report it.
   - **Pre-existing, untouched:** report it only.
   - **Needs an owner decision** (a larger migration, a breaking api change, a changed requirement, a new global mechanism): not implemented; describe two or three concrete options.

Point to files and call sites for every finding. Do not claim a parallel model or a missing test without having found it. Separate verified defects from plausible risks.

Then implement the findings to fix, following [`code-style`](../code-style/SKILL.md), and reruns validation.

## Report

For small changes, two to four sentences. Otherwise: a verdict (Proceed / Simplify / Split / Reconsider, and Coherence: Improves / Neutral / Degrades, with the single most consequential reason), then findings, most important first, each with file reference, classification and concrete fix or options, then any open transitions with their remaining call sites.

A diff adds `GET /documentRoots/:id/stats` whose controller queries `prisma.document.findMany` directly and filters the documents by `rootUserPermissions` in the controller.

> **Verdict:** Simplify. Coherence: Degrades. The diff adds a second place for record-level permission checks.
> **Findings:** `src/controllers/documentRoots.ts`, introduced by this change: move the query and the permission check to a `DocumentRoot.statsFor(actor, id)` model method that throws `HTTP404Error` for users without access, and keep the controller to the request and response. `src/routes/authConfig.ts`: the existing `documentRoots` rule allows `GET` for students; confirm that this is intended for the new route.

A non-finding: `controllers/admins.ts` calls `prisma.allowedAction` directly. Admin-only maintenance endpoints are an accepted exception, so this is not a second model.

## Documentation-only changes

A short check is enough: is it consistent with the README, `ARCHITECTURE.md` and agent instructions, and does it avoid duplicating a reference? Skip the cost lens unless the change contains code, such as examples or SQL scripts.
