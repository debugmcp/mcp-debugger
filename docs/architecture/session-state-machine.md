# The session state machine: the transition table and its shadow check

A debug session's public state (`SessionState`: created, initializing, running, paused,
stopped, error) is written in one place, the gate `SessionManagerCore._updateSessionState`
in [`session-manager-core.ts`](../../src/session/session-manager-core.ts). Every call of the
gate names the **site** it is made from and the **event** that makes the transition. A table
says, for each event, which phases it may move a session from and to. Today the table only
observes: a shadow check beside the gate judges every write against it and records a
verdict. It refuses nothing, and the gate writes exactly what it wrote before, in the same
order. The later stages of this work, which remove rows that describe today's behaviour and
then turn a refused transition into a refused command, are tracked in issue #1362.

The code is in [`src/session/machine/`](../../src/session/machine/):
[`transition-table.ts`](../../src/session/machine/transition-table.ts) holds the table, the
guards and the map of sites, and [`shadow.ts`](../../src/session/machine/shadow.ts) holds the
check.

## Read-only state

`state` is `readonly` on `ManagedSession`, on the public `DebugSessionInfo` it
extends, and on the two slices of a session that shipped code declares
(`DebuggerOffView`, `SettleCandidate`).

What that buys is what the compile-only contract in
[`tests/typecheck/managed-session-state.ts`](../../tests/typecheck/managed-session-state.ts)
pins with `@ts-expect-error`, one directive per form. On a managed session: a
plain assignment, a string-index write, a write through a constant key, a
non-null assignment target, a destructuring target, a logical assignment
(`||=`) and a `for … of` target. On the public type and on each of the two
slices: the plain assignment. Removing a `readonly` makes its directives
unused. The file is compiled by `npm run typecheck`, which has no baseline, so
that fails outright.

It is not runtime immutability, and kinds of write are known that still
compile. These are examples, not a complete list:

- the type set aside in the source: an `as` assertion, `any`, a suppression
  comment above the write;
- a write by key through a runtime API or a generic helper: `Object.assign`,
  `Reflect.set`, `Object.defineProperty`, a function that assigns `o[k]` for a
  `K extends keyof T`;
- an update object handed to a function that applies it;
- a call of the store's setter;
- a mutable alias, which needs no cast and so leaves nothing to search for:
  TypeScript assigns a read-only object to any type that declares the same
  property mutable, so a session handed to a parameter or a variable typed
  `{ state: SessionState }` can be written through it. Measured when this was
  written: the only types in shipped code that declare `state` mutable and that
  a session fits without a cast were the store's own two cast literals, so the
  route needs a new type. The compile-only file holds this case as code that
  must keep compiling, so the day the compiler closes it, the type check says
  so.

None of these is closed in this stage. What can still see such a write is the
source scan described below, which reads names and not types. Inside
`src/session`, the store's own module aside, it fails on a plain `=` assignment
to `.state` on any receiver but `this`, whatever the receiver's type, and on an
update literal with a `state` key handed to the store. It does not see a
compound or destructuring assignment, a non-null or `for … of` target or a
computed member access (`x['state'] = …`): on a managed session those do not
compile, but through a mutable alias or `any` they do. Nor does it see a write
by key, an update literal whose `state` key is quoted or computed, an update
object built elsewhere, a call made through a bracket access (`store['updateState']`
in place of `store.updateState`), or anything outside `src/session`.

The two writes in shipped code are in
[`session-store.ts`](../../src/session/session-store.ts), each through a cast
local to that module. `SessionStore.updateState` performs the gate's write. Its exported
`rollbackRefusedStepWithoutStop` preserves the existing plain write for a refused
step with no recorded stop, where the gate's `lastStop` invariant would reject it.
`ExecutionController.executeStep` is its only caller; its shadow `note` stays beside
the call. Issue #1362 removes this exception. The source scan counts 29 gate calls
and this one rollback call, and fails on a second call of that name, bare or
through a namespace's dot access, anywhere in `src/` and `packages/*/src`. It
does not see the function imported under another name, passed as a value or
called through a bracket access, and nothing checks that the store exports no
second writer: that the store is the one
module that writes the state is a rule for review, not a test. Tests set a
managed session's state through one helper,
[`setSessionStateForTest`](../../tests/test-utils/helpers/session-state.ts),
which holds the test-only cast and runs no gate, shadow, timestamp update or
listeners; a fake with a type of its own is a plain object and is written
directly.

## The stop record and the pins

The first part of the `stop-record` stage (issue #1362; it closes #1348). A stop gets a record
when the core applies it ([`stop-record.ts`](../../src/session/stop-record.ts)): an id that is
never reused in the process, the run it arrived on (the session's proxy generation), its session,
thread, reason, whether it is shown (`false` for the entry stop the core resumes unseen), and the
operation in flight that it answers (`cause`: a pause armed on this run's proxy, else the step
sent on its thread; the step in flight and the pause intent carry ids for this). The record's
`info` is the session's `lastStop`, the object every answer projects; the record itself is never
emitted. The field for the worker's receipt sequence number (`seq`) is in the type and empty: the
second part stamps it in the worker and applies no observation older than one already applied.

What a session has recorded, the stop it is at and the last stop it showed are readings of these
records: `stopRecordOf` (the record behind `lastStop`, with today's lifetime: a hidden stop is
recorded while its resume is in flight and erased after it), `currentStopOf` (that record while
the session is paused; a reading of the state, so nothing is cleared on a resume or restored by a
refused one), and `lastShownStop` (kept across resumes and hidden stops, reset per run; nothing
reads it yet). Every write of `lastStop` in shipped code is one of the module's three functions,
and every comparison of two stops is by record id, which
[`stop-record-writes.test.ts`](../../tests/core/unit/session/stop-record-writes.test.ts) checks
by name across `src/` and the package sources (its header says what a scan of names cannot see).
Tests give a session a stop through
[`setStopForTest`](../../tests/test-utils/helpers/stop-record.ts); a `lastStop` written around
the module has no record. The shadow is handed the record ids as its stop identities.

**An answer describes one stop, as that stop was when the answer's reads completed.**
It may be out of date by the time it is serialized or read. This is consistency, not
freshness; nothing rewrites an answer after the session layer returns it.

The pinned paths are wait_for_stop (including descendant selection), the three steps,
pause_execution, paused launch/restart and attach answers, pausedChild, a running program
stopped by hot_reload, and get_stack_trace. Each pins before its dependent reads; launch
pins after breakpoint re-send. The landing reads the current inspection anchor, which may
already differ from the reported thread, and discloses that choice. It does not promise
that every request targets the reported thread. Identity checks are independent of state:
the landing checks after its settle and stack read, and the resolver uses the caller's
pin to gate adoption. The session layer samples the root's and selected child's own state
after their reads and selects a paused, running or ended answer there.

First reads retain their existing bounds: the ordinary DAP timeout and proxy margin,
readiness probes, the locals timer, the step-origin bound and the step's stop-wait grace.
There is no new overall deadline on a first read. Only a replacement read takes a Deadline,
with what remains of 35,000 ms measured from the first landing read. The outer retry race
ends at that boundary and disposes its requests. If there is no time left, no retry starts.
wait_for_stop's timeout bounds waiting and tree re-selection, not the landing/snapshot of
a stop that arrived inside it; the answer can therefore arrive after that timeout by the
time those reads take. Cancellation is not reported as expiry of a stop-read budget.

A broken pin is re-read once if another stop is paused and time remains. If that read
changes too, the changed answer omits the landing/frames/snapshot and says the stop changed;
it asks the caller to call get_stack_trace again. If the retry window expires, the note
says either that the stop was not read again or that the re-read did not complete, as
applicable. It does not promise a reason field on attach or same-stop unpinned locals.

Source/build enrichment stays in the handlers, using the accepted location. Those file
reads do not pin a stop or renew its transaction. Snapshot diff bases and step hints are
staged during composition and committed synchronously when the session layer selects the
answer it returns. An older snapshot cannot move the base backwards to an older stop.
A later handler error, serialization failure or cancellation does not undo that selection.
There is no per-call publication scope or serialization-time state refresh.

This change does not pin get_local_variables, evaluate_expression, get_scopes or get_variables, or change which thread a step resumes; those are issue #1374.

Regression tests include stop-pin-regressions, stop-pin-consistency, stop-pin-boundaries,
stop-pin-ordinary, the landing/attach tests and stop-pins-through-tools. The ordinary
fixture also matches 51d5886c and d511ae79, excluding generated ids and timestamps.

## The table

A **phase** is a public state one to one (`created`, `starting`, `running`, `paused`,
`ended`, `failed`), except that `READY`, which is in the enum and never written, reads as
`starting`.

A **row** names an event, the phases it applies from, and where it takes the session (`to`:
a phase, or `same`). It also says whether the event is a request (a transition a command
makes, which a later stage may refuse before the command goes out) or an observation (an
event the engine reported, which is never refused, only recorded). A row may have:

- a **guard**: a condition on facts about the write. The row goes to `to` when the guard
  holds and to `otherwise` when it fails; with no `otherwise`, the row does not apply when the
  guard fails. For example, a refusal of a resume (`resume-refused`) rolls the session back to
  `paused` only if no `continued` event arrived since the request went out and the session is
  still at the stop the request started from.
- a **`legacy`** mark naming a later stage: the row describes a transition today's code makes
  and that stage removes. It is accepted until then and counted apart.
- a **`future`** mark naming a later stage: the row is that stage's shape for a transition no
  code makes today. It is data for that stage and is not in force: a write that only a future
  row lists is judged as having no row.

The stages a mark can name:

| Stage | What it changes |
|---|---|
| `stop-record` | One record per stop, stamped with a sequence number where the proxy receives it, which every answer reads; an event older than one already applied changes no phase. The record and the answers' pins are in (above); the sequence number and the rule for an older event are the second part. |
| `hidden-stop` | A stop the core resumes without showing it (an entry stop when `stopOnEntry` is off) never enters `paused`. |
| `endings` | Every ending of a run is one record, which collects the evidence of every terminal event that reaches it (the program's exit, `terminated`, the worker's exit). |
| `admission` | Which calls may run while another call or an ending is in flight on the session, and what a refused or unanswered request leaves behind. |

A legacy row is kept only for a transition a site writes by its own condition, from a phase
it reaches in ordinary operation. A phase a site reaches only after another defect (for
example, a step failure that leaves the proxy's event handlers attached, so that a later
`continued` writes `running` over `failed`) has no row: it is reported, not accepted. Every
`from` list names only the phases a site can be in when it writes.

## How a write is judged

The gate calls the shadow twice:

1. `begin`, just before it writes: it takes the facts the guards read (the stop the session
   records, the stop it last showed, how many `continued` events
   it has received, its run, its descendants). The gate's own state listeners run inside the
   write and may change the session; the verdict is about the write, so the facts are taken
   before them.
2. `check`, after the gate has done all of its work: it judges the phase the gate found, the
   event, and the phase it wrote, against the rows in force.

Each write gets one verdict:

| Verdict | Meaning |
|---|---|
| `legal` | A row in force lists the transition, and its guard (if any) held. |
| `legacy` | Only a legacy row lists it. |
| `guard-not-met` | A guarded row would list it only if its guard were the other way: the code made the transition the guard forbids, or skipped the one it requires. |
| `unevaluated` | A guarded row would list it, but a fact the guard needs is missing. This is never counted as legal. |
| `no-row` | No row in force lists it: no row for the event from that phase, or the rows there go elsewhere. A call that names no site or event, or an event its site does not name, is `no-row` too. |

Where today's code writes no state but the table has a row, the site calls `note` instead of
the gate. The notes are a hot restart of a running program, a `continued` that arrives while
paused, a run being replaced by a new launch or attach, the worker's exit after the session
already ended, and the one place that calls the store's rollback function (a refused step with no stop
recorded). A note is judged the same way and records where the table takes the session; when
the public state does not follow (a replaced run is `ended` in the table while its state is
still `running`), the next write is judged from where the table put it.

A few more outcomes are counted beside the verdicts: `test-setup` for the one mark a test may
pass when it calls the gate itself to set up a state; `lifecycle-agrees` and
`lifecycle-disagrees` for the writes of the derived lifecycle field, each checked against
what the state the gate wrote implies; and `internal-error` for a fault of the shadow itself,
which is swallowed in every mode.

Each mismatch (`guard-not-met`, `unevaluated`, `no-row`, a lifecycle disagreement, an internal
error) is one `[state-shadow]` line at `warn` in the server log and is kept in a bounded ring;
`legacy` is a `debug` line; `legal` is only counted.

## Modes

`MCP_STATE_SHADOW` selects the mode, read on every call:

- `record` (the default): verdicts are counted and mismatches logged; nothing is thrown.
- `strict` (the unit test project, set in `vitest.config.ts`): as `record`, and a `no-row` or
  a lifecycle disagreement also throws, after the gate has written. The code under test may
  swallow that throw, so the test harness (`tests/vitest.setup.ts`) registers itself in the
  process and the shadow queues each strict failure for it before anything else; the harness
  fails the test that left one, and a failure left after the last test fails the file. A test
  that provokes one on purpose claims it with `takeStrictFailures()`.
- `off`: nothing is checked.

Strict mode is **per process**. The queue lives in the process that made the write, and only a
harness in that process drains it: a child process (a server a test spawns, a nested test
runner) that swallows a strict throw is not seen by its parent's harness, and a process with
no harness queues nothing. The integration and end-to-end projects run in `record`.

`MCP_STATE_SHADOW_LOG=<directory>` writes the verdicts out: one ndjson line per verdict to
`state-shadow-<pid>.ndjson` in a process with no harness (a server), and one file of counts
and row matches per test file under the harness.

## Sites and the name `worker-exit`

`EVENT_OF_SITE` lists every site and the events it may name, and the compiler checks the
pairing at each call. Where a site can make more than one event it chooses from what it knows
at the write: a continue is the caller's (`resume`) or the core's own resume of a stop no
caller was shown (`resume-unseen`); a continue or a hot restart that fails was refused by the
adapter (`resume-refused`) or got no answer (`resume-unanswered`, a timeout or a cancellation,
after which the rollback to `paused` is a guess); a step call that throws before its step
landed is `resume-failed`, and one that throws after it (reading the answer) is
`answer-failed`, which has no row so that it is reported.

`worker-exit` names the channel, not the process: the proxy reports a worker's exit, a closed
adapter connection and the synthetic exit `ProxyManager.stop()` sends to its child views the
same way, and the sites cannot tell them apart until the endings stage records each as its
own observation.

## Adding a site, an event or a row

- **A site** (a new write of a session's state): call the gate with
  `{ site, event, facts? }`, or `note` where the code writes nothing, and add the site with
  its events to `EVENT_OF_SITE`. Add it to the expected list in
  `tests/unit/session/machine/shadow-sites.test.ts`, which reads every write in `src/session`
  with the TypeScript parser and fails on a write that names no site, a site it does not
  expect, a direct assignment of `.state`, or a second rollback caller. Pass a guard's facts from the site (a
  resume's token from `stateShadow.token(session)`, taken before its request goes out).
- **An event**: add it to `SESSION_EVENTS`, then the rows it needs; an event with no row at
  all is always `no-row`, which is how a transition that must be reported is expressed.
- **A row**: give it a unique `id`; trim `from` to the phases a site can be in. Then:
  - `tests/unit/session/machine/transition-table.test.ts` checks every row in force both
    ways, every guard missing its facts, the exact list of (phase, event) pairs no row in
    force covers, the exact lists of `legacy` and `future` rows, and that no guarded row
    shares a target with an unguarded legacy row (that legacy row would hide the transition
    the guard exists to report);
  - `tests/core/unit/session/session-state-shadow-rows.test.ts` requires every row in force
    to be matched by a write the real session manager makes over the mock proxy. A row no
    code makes today is marked `future` instead.
