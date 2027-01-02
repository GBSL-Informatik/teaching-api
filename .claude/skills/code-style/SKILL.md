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
- Keep comments short, one line when possible. Point to the details instead of writing them out: link the documentation or upstream bug that explains them.
- Keep references to issues, pull requests and requirement or decision ids (`see #80`, `(R4)`, `(D5)`) out of the code, test names included: say what the code does and why. They belong in commit messages, pull requests and the docs.

```ts
// overlappings are handled by socket.io: https://socket.io/docs/v3/rooms/#joining-and-leaving
```

## Readability over micro-optimizations

Unless the code is on a hot path where performance matters (e.g. socket stream updates, queries over all documents), favor readability over micro-optimizations and clever one-liners. Iterating over a list several times with well-named steps is fine when the list is small.

## Tests

A test is only worth reviewing if it fails when the code is wrong. What to test is described in the Testing Guidelines of `CLAUDE.md`; this section is about how.

- Start from what the code protects: who may read, write or join something, and who receives a notification or socket event. Derive the cases from that, not only from the checklist of an issue.
- Assert outcomes a client observes (response status and body, the rooms an event reaches, the acknowledgement), not internals such as which listener was removed.
- Test doubles must record their inputs, so a test can check the target of a call and not just that a call happened. A fake that ignores its arguments cannot catch a wrong audience. Use `createFakeSocket` from `helpers.ts` for socket handlers.
- Name each case: use `it.each` for the same rule across roles instead of a loop inside one `it`, so a failure names the role.
- Keep tests type-safe: no `as any` for fakes or mock data, and no `!` to get around a type; give the helper or the case table the right type once.
- Write expected values as literals (`{ access: Access.None_User, userId: carol.id }`). Never compute them with the same query or logic as the code under test: such an assertion passes whatever the code does.
- Assert exactly what must hold. A fallback such as `found?.data ?? null` can accept the bug itself (a document returned without data instead of no document).
- Let `setup.ts` restore spies (`vi.restoreAllMocks()` after each test) instead of restoring them at the end of a test, where a failing assertion skips the restore.
- Before reporting, break each guard you test on purpose (remove a permission check, skip a filter, drop a `.catch`) and check that a test fails. If none does, the test is missing. Do the same for each assertion: one that no breakage makes fail is dead weight.

### Review the tests as a senior developer

Before reporting, review every test the change adds or modifies, and the existing tests it makes redundant, as a senior developer who has to read and maintain them for years. Every test costs review time, run time and upkeep when the code changes. Keep a test only if both hold:

- **It tests code that can break.** Logic someone could get wrong in a later change: a permission check, a filter or query condition, the rooms a notification reaches, a multi-step write, the handling of an error. Not a Prisma default, a type the compiler checks, Express or Socket.io behavior, a field copied from the body to the record, or a mock returning what it was told.
- **The breakage would be hard to find.** It would not show up in the typecheck, at startup, in the first manual test of the feature or in another test. A wrong audience or a missing permission check is silent; a crashing endpoint is not.

Remove the trivial tests instead of keeping them "just in case":

- Drop a test that only repeats what an existing test (an access matrix, another endpoint's test) already covers, that exercises code the change does not touch, or that checks a happy path every other test passes through anyway.
- Prefer tightening an existing assertion over adding a new test next to it.
- Keep a new test only for a path the existing ones cannot reach, and say in a one-line comment which path that is.
- Merge tests with the same setup and rule into one `it.each` table, with no setup that only undoes itself (creating a record to delete it).
- Report what you removed and why, and for each remaining test what breakage it catches.

For example, this test of `ACTION` checks who receives the action, not only that something was sent:

```ts
it('sends the action of a teacher only to the groups they administrate', async () => {
    const { teacher, group, otherGroup } = await createClasses();

    const result = await sendAction(teacher, { roomIds: [group.id, otherGroup.id], userIds: [] });
    expect(result.ok).toBe(true);
    expect(audienceOf(result)).toEqual([group.id]);
});
```

## TypeScript imports

After editing `.ts` files where imports changed (an import was added, removed or renamed, or the last use of an imported name was removed):

- Run TypeScript's Organize Imports operation on each of these files. Skip files whose imports did not change.
- Use the project's TypeScript version, tsconfig, and the import-organizing preferences and formatting options used by VS Code (`source.organizeImports` in `.vscode/settings.json`).
- Prefer an existing repository command that invokes this operation. Otherwise, use a helper backed by the TypeScript language service's `organizeImports` API.
- Apply the returned edits; do not approximate the result by hand or substitute another import sorter.
- Keep the `.js` extension on relative imports (ES modules with `nodenext` resolution).
- Verify that running the organizer again produces no further edits.
- If the operation cannot be run, report that verification is incomplete.
