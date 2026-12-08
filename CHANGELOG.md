# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.11.0] - 2026-11-30

### Added

- `agent.heldDirectives()`: the directives the middleware chain deferred that
  are still held for `admit` or `decline`, as `directive:deferred` reported
  them. Held directives already survive a restart with a belief base that
  persists, but `directive:deferred` is not emitted for them again, so an app
  that listed them from the event could not show one held before the restart.
  It now reads them here after `start()` (#98).
- `message:send-failed` (`MessageSendFailed`: `{ agentId, message, reason,
error }`): a message the agent sends on its own was rejected by the bus.
  This covers the `agree` and `refuse` answering a request, the `inform` or
  `failure` that ends it, the answers to a query, a `cancel` or an
  `accept-proposal`, a `reject-proposal`, a `cancel` to a delegate or
  withdrawing a proposal, a report on a standing directive, the refusal of a
  goal shed for capacity, a `not-understood`, and what a restart tells peers.
  `message` is the message as stamped, so it can be shown beside its request
  or sent again with `bus.send` (#58).
- `agent:error` (`AgentError`: `{ agentId, where, error }`): an intention
  whose execution rejected outside its action (`where: "execute"`), or an
  evaluation whose outcome could not be applied (`where: "evaluation"`) (#58).

### Changed

- The failures above were only logged with `console.error`. They are now
  reported on those events, and logged only when nobody listens, as
  `cycle:failed` is (#58).
- An `agree` the agent owes is kept on the commitment it promises — the open
  request, or the standing `subscribe` or `request-whenever` — rather than
  in a queue of its own, and sent from there. Withdrawing the commitment
  withdraws its `agree` with it, and agrees go out grouped by kind
  (requests, then standing commitments) rather than in arrival order across
  both (#86).
- A requester ignores a second `agree` for a request it already holds
  agreed: no second `goalAcknowledged`. A restarted peer may send one (#86).

### Fixed

- A `not-understood`, or the refusal of a query over
  `maxConcurrentEvaluations`, that the bus rejected was an unhandled promise
  rejection. It is reported on `message:send-failed` (#58).
- A failed answer to a query was logged as a failed evaluation. It is
  reported as a failed send (#58).
- An agent that stopped after agreeing to a directive and before its `agree`
  went out restarted holding the commitment with the `agree` never sent, so
  the requester waited until its `reply-by`, or forever. The `agree` is now
  sent after the restart. A crash after sending it and before recording that
  may send it twice; it is never lost (#86).
- An intention resumed after a restart did not count as a try of its plan, so
  when it failed the goal ran the same plan again and, if it delegated, sent
  its request a second time. The resumed plan is now counted as tried, and
  the goal moves on to its next plan or fails, as without the restart. Plans
  tried by intentions that failed before the restart are still not
  remembered (#95).

## [1.10.0] - 2026-11-05

### Added

- A restarted agent resumes its intentions where they were, rather than
  planning their goals again from the first action. Each unfinished
  intention is kept in the belief base (`~agent.intention.<id>`), with its
  plan by name and the names of the plan's actions. An action that was
  running when the agent stopped runs again; the actions before it do not.
  An intention waiting on work it handed out goes on waiting for it: its
  sub-goals, which are now kept too, its remote delegations and proposals,
  and its calls with the bids they had. An intention whose plan changed or
  is gone is not resumed: its goal is planned afresh, and its work is ended
  with the peers as before. Each delegation, call, bid, proposal and failure
  is an immutable record of its own, so a change writes that record alone.
- `IntentionStack` changes intentions itself: `update(id, fields)`,
  `add(intention, list, item)`, `replace(intention, list, item, next)`,
  `addBid` and `replaceBid`, and reports each change on `onChange(handler)`,
  naming the part that changed.
- A delegation or a proposal can name a set of receivers:
  `delegations: [{ receiver: ["a", "b", "c"], goal, view }]` asks each of them,
  as one delegation per receiver that `waitFor` counts one by one, and
  `ProposalRequest.receiver` takes a set the same way (#87).
- A plan can name the conversation a delegation, call, proposal or message
  belongs to: `DelegationRequest`, `CallRequest`, `ProposalRequest` and the
  items of `messages` take an optional `conversationId`, which wins over the
  goal's `source.conversationId`. A delegation keeps it for its replies,
  timeout and `cancel`, and a call for its award and rejections. A receiver
  that takes the work on has it as its goal's `source.conversationId`, so its
  own delegations follow it there (#89).
- `Call.conversationId`: the conversation a call's `cfp`s went out in (#89).
- `DesiredGoal.conversationId`: a desire that acts on a conversation it knows
  of names it, and the generated goal acts in it, its `source` naming the
  agent itself as sender, so it is still answered to nobody (#89).
- FIPA user-defined (`X-`) message parameters (#91). `Message` types any key
  starting `X-` (`UserDefinedParameters`), and `MessageSchema` passes such keys
  through rather than dropping them. A plan sets them with `params` on the
  items of `messages`, on `DelegationRequest`, `CallRequest` (every `cfp`) and
  `ProposalRequest`; a fan-out to a set puts them on every copy. A key that is
  not `X-` fails the action before anything is sent. A goal made from a
  directive keeps its parameters as `GoalSource.params`. Replies do not inherit
  them. `userDefinedParameters(message)` and `isUserDefinedParameter(key)` are
  exported from the bus.

### Changed

- `Intention`, `Delegation`, `Call`, `Proposal`, `SentProposal` and
  `ChildFailure` have `readonly` fields, and an intention's lists and their
  records are frozen once it is on the stack. Code that changed one in place
  now fails to compile, and throws at run time; the stack's methods make the
  change instead. A plan that sorted a list it read sorts a copy.
- Sub-goals are kept in the belief base with the intention waiting for
  them, and dropped on a restart only when that intention is not resumed.
- A message fanned out to a set of receivers names the whole set as its
  `receiver` on every copy, instead of the one agent that copy went to, so
  each receiver sees who else it went to (#87). This covers `messages` with a
  set, a call's `cfp`s, and delegations and proposals to a set. A receiver
  that compared `receiver === self` should check membership instead; a
  `message:sent` handler that read `receiver` as the mailbox a copy went to
  sees the set.

### Fixed

- A directive cancelled in the same cycle it arrived is no longer agreed to
  after the cancel is confirmed. When a `request`, `request-when`,
  `request-whenever` or `subscribe` and the `cancel` that withdraws it were
  perceived together, the agent answered the cancel `inform { cancelled }`
  and then sent the `agree` it had queued for the directive. The withdrawal
  now drops that `agree`, so the requester hears only that it was cancelled
  ([#84](https://github.com/Freelansys/classic-agents/issues/84)).
- A call's `reject-proposal`s are sent in the call's conversation. They named
  no conversation, so each went out in a new one.
- A call made for a goal with no conversation sends every `cfp` in one new
  conversation, as a message to a set does, rather than each in its own.

## [1.9.0] - 2026-11-03

### Added

- An agent can be restored after a restart (#79). It keeps its own state in
  its belief base, under the new `AGENT_STATE_PREFIX` (`"~agent."`), so a
  persistent belief base restores it with no other store to write. Kept are
  the unfinished top-level goals, with `source`, `dependsOn` and `when`, and
  the conversations: `request-whenever` and `subscribe` commitments with what
  their condition last did, directives agreed to and not yet answered,
  queries, requests and cancels awaiting an answer, deferred directives, bids
  not yet decided, and each exchange's protocol. Each desire keeps what its
  triggers last saw and the goals they have in flight, so a restarted agent
  neither fires a desire again for a goal still in the queue nor for an
  occurrence it already acted on. The first `start()` puts them
  back before the first cycle. A goal that was being worked is planned again
  from its first action. What its plan was waiting on is closed with the
  peers: a remote delegation or a proposal it made is cancelled, and a bid
  on its call still undecided is answered `reject-proposal { reason: "agent
restarted" }`. An agreed directive whose goal is gone is answered
  `failure`. Intentions themselves are not kept.
  Each change is written to the belief base as it is made, and only the entry
  that changed: an idle agent writes nothing.
- `BeliefView`, a belief base that hides every key under a prefix. Plans,
  desires, expressions and peers see the agent's beliefs through one, so the
  agent's own state is never read, queried, reported or written by them.
- A trigger's firing rule as pure functions over a `TriggerState` value:
  `observeTrigger`, `settleTrigger`, `triggerReady`, `fireTrigger` and
  `triggerIdle`, from `INITIAL_TRIGGER_STATE`, so the state can be kept as
  data. `Trigger` wraps them as before, and `Trigger.state()` returns its
  state.
- `GoalQueue.rememberAchieved(id)`, for a dependency met before a restart.

### Changed

- `agent.beliefs` is now a `BeliefView` over the belief base given as
  `beliefs`, not that object itself. Reads and writes go through to it as
  before.
- `InMemoryBeliefBase` keeps its beliefs in a B+ tree ordered by key (new
  dependency: `sorted-btree`), so `queryByPrefix` visits only the keys under
  the prefix. `query()` and `all()` now list keys in key order rather than in
  the order they were added.
- A persistent belief base now also receives keys under `~agent.`, holding
  plain JSON values.

## [1.8.0] - 2026-10-30

### Added

- The FIPA Propose protocol (SC00036), for a `propose` nobody called for.
  A plan marked with the new `Plan.on: "propose"` decides on proposals for
  its goal: the `propose` becomes a goal with `{ goal, terms }` as its data
  and the new `GoalSource.performative: "propose"`. When the goal is
  achieved, the agent answers `accept-proposal` with the goal's `result`;
  when it fails, `reject-proposal` with its reason and details. No `agree` is
  sent. The `propose` runs the directive chain, so it can be refused (answered
  `reject-proposal`) or deferred. Its `reply-by` bounds the decision, and a
  `cancel` from the proposer withdraws it. Marked plans serve only proposals,
  and unmarked plans never do. A `propose` for a goal no marked plan serves
  is still answered `reject-proposal { reason: "no call open" }`.
- A plan can make such a proposal: an action's new `proposals` sends a
  `propose { goal, terms }` to each receiver, and the intention waits until
  every one is accepted, rejected or expired. The next action reads them from
  the new `intention.proposals` (`SentProposal`): `status`, the accepted
  `answer`, the rejection's `reason` and `details`. `timeoutMs` sets the
  deadline (default `proposalTimeoutMs`, `null` for none). An intention that
  stops waiting sends each open proposal a `cancel`. The `proposal:*` events
  report them, and `proposal:accepted` gains `answer`.

- A plan can wait for something outside it, such as a person's input. A
  self-delegation's new `when` names a registered proposition. The sub-goal
  is added at once with the new `Goal.when` set, and is not selected until
  the proposition holds, evaluated once a cycle with the sub-goal's `data` as
  its message's content. An evaluation that throws or times out fails the
  sub-goal, as a child failure of the delegating intention. A `cancel` drops
  the waiting sub-goal at once,
  `timeoutMs` bounds the wait, and the requester is answered once, when the
  whole job ends. `Goal.when` also works on `goals.add` and on a desire's
  `DesiredGoal`. A goal naming a proposition the agent does not hold fails.
  A delegation to another agent ignores `when`.
- `GoalQueue.selectNext` takes an optional predicate that says whether a
  goal's `when` holds. Without one, a goal with a `when` is never selected.
- A directive can be agreed to or refused later, for a decision a person
  makes in their own time. The directive chain's new `res.defer()` holds the
  directive unanswered and reports it on `directive:deferred` with an id.
  `agent.admit(id)` resumes the chain at the middleware after the one that
  deferred, and a chain that reaches its end decides as it would have at once:
  a request is agreed to and becomes a goal whose terminal answer the agent
  owes. `agent.decline(id, reason?, details?)` refuses it. The directive's
  `reply-by` still applies: once it passes, the directive is dropped as
  `directive:expired`. A `cancel` from its sender is answered
  `inform { cancelled, goal | name }`. Either way `directive:withdrawn`
  reports it. Works for every directive the chain sees, `cfp` included.
- `asksForAnswer(performative)` in `classic-agents/bus`: whether an act leaves
  its receiver owing an answer or work. True for the directives, `propose`
  and `accept-proposal`. A host that holds messages for a person uses it
  rather than `hasHearerEffect`, which misses `accept-proposal` and `propose`
  because both are commissives.
- `maxWaitingIntentions` bounds how many intentions may wait at once. No new
  intention starts while that many wait. Defaults to unbounded, as does `0`.
- A desire with `onRetract: "withdraw"` whose goal cannot be withdrawn
  (a started plan is not `cancellable`) is now reported once on
  `desire:error` too, with a reason starting `could not withdraw`, and logged
  to the console when nobody listens there. `desire:retracted` is unchanged.

### Changed

- **Behaviour change:** a waiting intention no longer counts against
  `maxConcurrentIntentions`, which now bounds only pending and executing
  intentions. An agent whose plans wait days for people no longer runs out of
  room. An agent that relied on waiting intentions holding back new work
  should set `maxWaitingIntentions`.
- `continueWith` is allowed from any action, not only a plan's last. It ends
  the plan there, so the actions after it do not run. A plan that decides
  early no longer needs steps that return `{}` to reach its end. It still
  cannot be combined with `delegations`, `calls`, `awards` or `proposals`.

- An agreed `request-when` waits in the goal queue rather than as a standing
  commitment. Its goal is added when it is agreed to, under the id the
  `agree` names, with `Goal.when` set to its condition, so it is reported on
  `goal:added` and waits exactly as a self-delegation's sub-goal does. The
  wire is unchanged: the same `agree { goal, goalId, when }`, the same single
  `inform` or `failure`, and the same `inform { cancelled: "request-when",
goal, name }` to a `cancel` that arrives before the condition holds.
- A waiting `request-when` takes a queue slot, so a full queue now refuses it
  `capacity` at admission. Before, it was agreed to and its firing waited for
  room.
- A `request-when` whose condition throws is answered with the request's
  `failure { goal, reason }`, which no longer carries the condition's `name`.

### Fixed

- Two agents that `subscribe` or `request-whenever` with the same
  `reply-with` no longer collide. The second commitment used to replace the
  first, which then went unreported and could not be cancelled. A
  commitment is now held under an id of its own, and a `cancel` finds it by
  its sender and `reply-with` together.

## [1.7.0] - 2026-10-28

### Added

- `GETTING-STARTED.md`, a walkthrough that builds one agent end to end, with
  the runnable `src/examples/getting-started.ts`
  (`npm run example:getting-started`) and `tests/getting-started.test.ts`
  checking what it shows.
- Reference docs split out of the README: `ARCHITECTURE.md`, `MESSAGING.md`,
  `BELIEFS.md`, `MIDDLEWARE.md`, `DESIRES.md`, `EVENTS.md`, `TESTING.md` and
  `EXAMPLES.md`. The generated API docs include them.
- A failure can carry structured content, the way `result` does on
  success. `ActionResult.failure` takes `{ reason, details? }`: `reason` stays
  the text for a person, `details` is what a program reads. The details go out
  in the requester's `failure { goal, reason, details }` and are reported on
  `intention:failed`, `goal:replanned`, `goal:failed` (and each of its
  `attempts`), `PlanFailure` and `GoalFailure`. `onPlanFailure` and
  `onGoalFailure` may return `details` to replace them, or
  `details: undefined` to clear them. `Intention.failureDetails` keeps them on
  the failed intention.
- `refuse`, `not-understood` and `reject-proposal` carry the same optional
  `details`. `res.refuse(verdict, reason, details)` sends them with a
  refusal, and the agent's own `not-understood` for a schema or envelope
  violation carries `{ issues: [{ path, message }] }` (the new `SchemaIssue`
  type) naming each field that failed.
- An `Agent` that receives any of the four keeps their `details` wherever it
  keeps the `reason`: `Delegation.details` and `ChildFailure.details`; the
  `failed.*`, `infeasible.*`, `not-understood.*`, `unanswered.*` and
  `cancel-failed.*` records; and the `goalRefused`, `goal:refused` and
  `proposal:rejected` events. Before, everything but the `reason` was
  dropped.

### Changed

- `README.md` is now an introduction, a quick start and a map of the docs.

### Fixed

- The payload types of `goal:replanned` and `goal:failed`, and the types
  `onGoalFailure` takes and returns, were not exported: `GoalReplanned`,
  `GoalFailed`, `GoalFailure`, `GoalFailureResult` and `PlanAttempt` are now
  exported from `classic-agents/core` (and `classic-agents`).

## [1.6.0] - 2026-10-20

### Changed

- `defaultGoalSelection` holds back only the _same_ goal, not every goal of
  the same name. Goals are the same when they share a name and a `goalKey`:
  their explicit `Goal.key` when set, otherwise their `data` compared by value
  (as JSON, object keys in any order). Goals of one name about different
  things — a `qualify` per lead — now run side by side, while a duplicate of a
  goal still waits for it to finish. Goals without data, and goals whose data
  cannot be serialised, are compared by name alone, as before. An agent that
  relied on every goal of a name running one at a time can restore that with
  `goalSelection`. The recursion exemption follows the same rule: a sub-goal
  is exempt under a waiting ancestor that is the same goal.

### Added

- `Goal.key?: string`: what makes a goal the one it is among goals of its
  name, for when `data` carries values that change while it is still the same
  goal (a score, a timestamp). `goalKey(goal)` (in `classic-agents/core`)
  returns the comparison the default selection uses, for custom ones.
- Desires can fan out. `intend` may return a list of goal descriptors — one
  per item that needs work — instead of one, and each item is tracked on its
  own: its own trigger, rising edge, goal in flight, retry delay and
  retraction. An item missing from the list has stopped asking; `[]` is not
  asking. Items are told apart by the new `DesiredGoal.key`, recorded as the
  generated goal's `Goal.key`, or else by goal name and data. Two items of one
  answer with the same key are reported on `desire:error`, and only the first
  fires. A desire returning a single goal behaves exactly as before.
- `Trigger.idle(now?)`: whether a trigger holds nothing worth keeping, so a
  caller watching many conditions can discard idle ones. Desires drop an
  item's trigger this way once the item has left and its goal is done.

## [1.5.0] - 2026-10-20

### Added

- `AgentConfig.goalSelection?: GoalSelectionFunction` lets an agent choose how
  its next pending goal is picked, passed through to the `GoalQueue`. Defaults
  to `defaultGoalSelection`, so existing agents are unchanged. An application
  whose same-named goals are independent can now run them in parallel, for
  example by wrapping `defaultGoalSelection` and filtering the names it wants
  exempt from the same-name rule out of `active`.

## [1.4.0] - 2026-10-15

### Added

- **Desires** — goals an agent generates from its own beliefs, without a
  directive on the bus. `DesireLibrary` (in `classic-agents/core`, alongside
  `PlanLibrary`) registers `Desire` rules: `{ name, intend, trigger?, retryAfterMs?,
onRetract? }`.
  `intend(beliefs)` is a pure, synchronous function — held to the same
  discipline as `Plan.context` — returning the goal descriptor
  (`{ goal, priority?, data?, dependsOn? }`, the same shape an action
  `spawn`s) to pursue now, or `undefined` for "not asking"; one that throws
  is reported on `desire:error` and changes nothing. Because the goal is returned rather than applied,
  `intend` has no side effects and is safe to re-evaluate every cycle, which is
  how the agent watches for the moment the desire begins — and stops — asking.
  A desire with no goal already in flight generates one. That goal is otherwise
  ordinary — queued, selected, planned, executed, cancellable, subject to
  `onGoalFailure`, free to `spawn`/delegate/`continueWith` — but carries no
  `source`, so the agent owes nobody a reply. `trigger: "edge"` (the default)
  fires on the rising edge of the asking; `"level"` fires again once the
  previous goal finishes, while it keeps asking. After a goal fails, a desire
  waits `retryAfterMs` (default 1000, `DEFAULT_DESIRE_RETRY_MS`) before firing
  again. A goal no plan serves is not generated. `onRetract: "withdraw"`
  withdraws the goal in flight when the desire stops asking, under the rules a
  `cancel` follows. At the goal bound a desire waits for room rather than
  generate a goal the queue would reject; when only some fit, the highest
  priority goes first.
- `AgentConfig.desires?: DesireLibrary` wires a library in; the generated goal
  records `Goal.desire` (attribution only), and each firing emits a
  `desire:triggered` (`DesireTriggered: { desire, goal }`) event. A desire
  that cannot be acted on emits `desire:error` (`DesireError`), and a
  retraction `desire:retracted` (`DesireRetracted`).
- `Trigger` (in `classic-agents/core`): the firing rule — edge or level, a
  firing held until the goal queue has room, one goal in flight, a retry delay
  after failure — shared by desires and standing `request-when` /
  `request-whenever` directives, so both behave alike.

## [1.3.0] - 2026-10-13

### Added

- `classic-agents/testing`: helpers for unit-testing your own plans.
  `actionOf(plan, name)` looks a step up by name and throws on a missing or
  shared one. `fixtureIntention(plan, options?)` builds the intention an action
  receives, with every field defaulted and fixed ids; `results` seeds sub-goal
  answers by goal name, and `delegations`, `childFailures` and `calls` seed the
  rest. `runAction(plan, name, options?)` runs one step against it the way the
  agent does: it applies the step's belief updates and, on a `failure` or a
  throw, runs `onPlanFailure` and applies the hook's. It returns
  `{ result, failure, beliefs, intention }`.
- `runPlan(plan, options?)` in `classic-agents/testing`: runs a plan to the end
  on a real agent over an in-memory bus and returns a `RunPlanTrace`:
  `outcome` (`"achieved" | "failed" | "continued" | "unfinished"`), the
  `steps` run, the goal's `result`, `continueWith`, `failure`, `delegations`,
  the `messages` sent and the `beliefs`. `subGoals` answers each delegated
  goal by name, with an `ActionResult` or a function of the sub-goal's data: a
  self-delegation through a stub plan, a delegation to another agent through a
  stub agent of that id.

## [1.2.0] - 2026-10-13

### Added

- `Plan.context?: (beliefs, goal) => boolean` (`ContextCondition`): a context
  condition that chooses among several plans serving the same goal. The first
  applicable plan in registration order runs. It never delays: a goal no plan
  is applicable to fails with `no applicable plan for "<goal>"`. Admission
  still decides by name alone.
- Alternative-plan fallback. When a plan fails, the next applicable plan not
  yet tried for the goal takes it over, and the goal stays `active`. The goal
  fails, with the last plan's reason, only once no untried plan is applicable.
  Goals being removed or cancelled are not replanned.
- `goal:replanned` event (`GoalReplanned`: `{ goal, failed, reason,
intention }`), emitted between the failed plan's `intention:failed` and the
  next plan's `intention:started`.
- `PlanLibrary.applicable(beliefs, goal, exclude?)`.
- `PlanLibrary.serving(goalName)`, and the `planName(plan)` helper.
- `Plan.onPlanFailure(intention, beliefs, failure)`: a hook run each time the
  plan fails, before the failure is acted on. `failure` is a `PlanFailure`:
  `{ reason, cause: "action" | "delegation", action?, error? }`. The hook may
  return `beliefUpdates`, `beliefRemovals`, `messages` and a replacement
  `reason` (`PlanFailureResult`). It runs per plan, before alternative plans
  are evaluated, and not for cancelled or removed work. If it throws, the
  failure goes ahead with its reason unchanged.
  (Freelansys/classic-agents#53)
- `intention:failed` carries `onPlanFailureError` when the hook threw.
- `goal:failed` event (`GoalFailed`: `{ goal, reason, attempts }`), emitted
  once when a goal reaches `failed`, whatever the path. `attempts`
  (`PlanAttempt[]`) lists every plan tried, in order, each with its plan,
  intention id, reason, cause, action and error. The requester's `failure`
  still carries only the last reason.
- `AgentConfig.onGoalFailure(goal, beliefs, { reason, attempts })`: a hook run
  once when a goal's work fails for good (its last applicable plan failed, or
  no plan was applicable), before the goal is marked `failed`. It may return
  `beliefUpdates`, `beliefRemovals`, `messages` and a replacement `reason`
  (`GoalFailureResult`). The reason reaches `goal:failed`, the requester's
  `failure` and a waiting parent; `intention:failed` keeps the plan's reason.
  It does not run for goals that were declined, rejected for room, cancelled
  or dropped. If it throws, the failure goes ahead and `goal:failed` carries
  `onGoalFailureError`.

### Changed

- **Breaking:** `Plan.goal: string` is required and names the goal the plan
  serves, which used to be the plan's `name`. `Plan.name` is now optional and
  is the plan's own identity, defaulting to the goal's name (`planName(plan)`
  reads it), so several plans for one goal can be told apart in
  `goal:failed`'s `attempts`, cancellation reports and failure reasons. To
  upgrade, rename `name` to `goal` on every plan: `{ name: "ship", body }`
  becomes `{ goal: "ship", body }`. A plan without `goal` serves no goal, and
  requests for it are refused `no-plan`.
- `intention:failed` no longer always means the goal failed: another plan may
  have taken it over. Check `intention.goal.status`, or listen to
  `goal:replanned`.
- **Breaking:** `PlanLibrary.register` throws when a plan of the same name is
  already registered, an unnamed plan counting as its goal's name. Such a
  plan used to be unreachable; give each further plan for a goal its own
  `name`.
- A `cfp` is bid on by the first plan serving the goal that names a `bid`,
  not only by the first plan serving it. It is declined `unsupported` only
  when none does.

### Fixed

- An awarded job ran whichever plan was selected first for its goal, not the
  plan whose bid won. The winning plan now runs it, if its context still
  holds; if not, or if it fails, the goal falls to its other plans as usual.
- The reply to a requester's `cancel` named the goal by its current name, so
  after a `continueWith` hand-off it carried the continued name. It now names
  the goal the requester asked for, as the terminal `inform` or `failure`
  already did.

## [1.1.0] - 2026-10-12

### Added

- `ActionResult.continueWith: { goal, data?, priority? }` hands a goal on from
  a plan's last action. The goal keeps its id, `parentGoalId`, `rootGoalId`,
  `source` and `dependsOn`, takes the new name and data, and goes back to
  `pending`. Parents and requesters wait on the continuation, and a request
  gets one terminal reply when the chain ends. Depth and intention slots stay
  constant, so a plan can loop (paging, polling, retrying) inside one request.
  Used anywhere but a plan's last action, or together with `delegations`,
  `calls` or `awards`, it fails the intention with a reason saying so.
- `goal:continued` event (`GoalContinued`: `{ goal, from, intention }`),
  emitted when a goal is handed on.
- `cycle:failed` event (`CycleFailed`: `{ agentId, error }`), emitted when a
  cycle of the `start(tickIntervalMs)` loop rejects. Without a listener, the
  error is logged to the console.
- `stop({ timeoutMs })` bounds how long `stop()` waits for the running cycle
  (`0` does not wait).
- `idle({ timeoutMs? })` waits for the loop's running cycle to finish.

### Changed

- `stop()` and `idle()` resolve `true` once no cycle is running, and `false`
  if the wait timed out. `stop()` used to resolve `void`.
- `stop()` stops scheduling cycles and unsubscribes before it waits for the
  running cycle. With no options, it still waits for that cycle however long
  it takes.
- `intention:completed` no longer always means the goal was achieved: after a
  `continueWith` hand-off the goal is `pending` again. Check
  `intention.goal.status`, or listen to `goal:continued`.

### Fixed

- A plan that delegated its own goal deadlocked silently.
  `defaultGoalSelection` never activated a pending goal sharing a name with
  an active goal, even when that active goal was its waiting ancestor. Such a
  sub-goal is now exempt, so bounded recursion runs. Unrelated goals with the
  same name are still never run at once.
- A cycle of the `start(tickIntervalMs)` loop that threw (for example,
  because an event handler threw) ended the loop for good, and its rejection
  escaped as unhandled. That could crash the process, or leave the agent not
  reasoning while it still counted as running. The loop now reports the
  failure on `cycle:failed` and schedules the next cycle.
- After a bounded `stop()` and a quick restart, a cycle from before the stop
  could run alongside the new loop or schedule more cycles of its own. The
  leftover cycle now schedules nothing, and the new loop waits for it to
  finish before its first tick.

## [1.0.0]

First 1.x release. Changes from 0.x are not itemised here; see the git history.

[Unreleased]: https://github.com/raminb-dls/classic-agents/compare/v1.11.0...HEAD
[1.11.0]: https://github.com/raminb-dls/classic-agents/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/raminb-dls/classic-agents/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/raminb-dls/classic-agents/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/raminb-dls/classic-agents/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/raminb-dls/classic-agents/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/raminb-dls/classic-agents/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/raminb-dls/classic-agents/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/raminb-dls/classic-agents/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/raminb-dls/classic-agents/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/raminb-dls/classic-agents/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/raminb-dls/classic-agents/compare/7614c2d...v1.1.0
[1.0.0]: https://github.com/raminb-dls/classic-agents/tree/7614c2d
