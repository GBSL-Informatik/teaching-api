---
name: code-style
description: How to structure code so that humans can review it. Use whenever you write or modify code (controllers, models, socket handlers, prisma scripts, tests), before writing it.
---

# Code style

Humans review all the code of this repository: write code that is easy to read and understand, even if it requires introducing intermediate abstractions.

## Structure code as a tree

Readers should see the high-level behavior first and follow implementation details only when needed.

- Keep controllers and public model methods focused on their main responsibility. Delegate substantial implementation details to well-named model methods or helper functions.
- Keep each function at a consistent level of abstraction. Leave short checks and straightforward transformations inline; extract details when naming them makes the overall flow easier to understand.
- Keep database access and permission checks in the models (`src/models/`). Controllers read the request, call a model method, set `res.notifications` and send the response.
- Use early returns and thrown `HTTP4xxError`s for guards so the main flow stays easy to follow.
- Prefer placing an orchestration function before its supporting functions when introducing a new flow. Preserve the existing structure of a file and keep related methods together.
- Keep extracted code close to its owner: a helper used by one model stays in that model's file; move it to `src/helpers/` only when several modules need it.
- Normally, only one resource is handled per file: one controller file and one model file per resource, one handler per socket event.
- Run multi-step writes that must succeed or fail together in a `prisma.$transaction`.
- Declare class fields explicitly. Do not use TypeScript constructor parameter properties (public, protected, private, or readonly on constructor parameters). Declare each field in the class body and assign it explicitly in the constructor.
- Private methods should be located after public methods at the bottom of the class.
- Type request handlers with their params, body and query (`RequestHandler<{ id: string }, any, { data: ... }>`), and return explicit `Api*` types from model methods.

For example, this controller in `src/controllers/rootUserPermissions.ts` shows the whole flow of a request at one level of abstraction: guard the input, delegate to the model (which checks the permissions), notify and respond:

```ts
export const create: RequestHandler<
    any,
    any,
    { documentRootId: string; userId: string; access: Access }
> = async (req, res, next) => {
    const { documentRootId, userId, access } = req.body;

    if (!(documentRootId && userId && access)) {
        throw new HTTP400Error('Missing documentRootId, userId or access');
    }

    const model = await RootUserPermission.createModel((req as any).user!, documentRootId, userId, access);

    res.notifications = [
        {
            event: IoEvent.NEW_RECORD,
            message: { type: RecordType.UserPermission, record: model },
            to: [model.userId, IoRoom.ADMIN]
        }
    ];
    res.status(200).json(model);
};
```

## Make the intent explicit

- Use well-named intermediate variables and functions to name what a piece of code computes, instead of long expressions or comments.
- Group related lines together with line breaks, and use `{}` blocks when it helps.
- Prefer pure functions, that compute a result from their arguments, over functions with side effects.
- Prefer Prisma queries over raw SQL. When raw SQL is needed, use `Prisma.sql` tagged templates, never string concatenation.

## Comments

- Don't comment code that is self-explanatory: when the names, the signature or the code already say it, add no comment.
- Comment the code that is weird, unexpected or surprising (a workaround, a non-obvious constraint, an order that matters): that's where readers need one.
- Keep comments short, one line when possible. Point to the details instead of writing them out: link the issue, PR, documentation or upstream bug that explains them.

```ts
// overlappings are handled by socket.io: https://socket.io/docs/v3/rooms/#joining-and-leaving
```

## Readability over micro-optimizations

Unless the code is on a hot path where performance matters (e.g. socket stream updates, queries over all documents), favor readability over micro-optimizations and clever one-liners. Iterating over a list several times with well-named steps is fine when the list is small.

## TypeScript imports

After editing `.ts` files where imports changed (an import was added, removed or renamed, or the last use of an imported name was removed):

- Run TypeScript's Organize Imports operation on each of these files. Skip files whose imports did not change.
- Use the project's TypeScript version, tsconfig, and the import-organizing preferences and formatting options used by VS Code (`source.organizeImports` in `.vscode/settings.json`).
- Prefer an existing repository command that invokes this operation. Otherwise, use a helper backed by the TypeScript language service's `organizeImports` API.
- Apply the returned edits; do not approximate the result by hand or substitute another import sorter.
- Keep the `.js` extension on relative imports (ES modules with `nodenext` resolution).
- Verify that running the organizer again produces no further edits.
- If the operation cannot be run, report that verification is incomplete.
