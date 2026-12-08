import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  hasHearerEffect,
  isCallForProposals,
  isUnsupportedDirective,
  isQueryDirective,
  isStandingDirective,
} from "../../bus/performatives.js";
import {
  validateContent,
  schemaViolationIssues,
  schemaViolationReason,
} from "../../bus/schemas.js";
import type { Message, MessageBus } from "../../bus/index.js";
import {
  isUserDefinedParameter,
  userDefinedParameters,
} from "../../bus/types.js";
import { BeliefView, InMemoryBeliefBase } from "../beliefs.js";
import type { BeliefBase, BeliefStatus } from "../beliefs.js";
import { DesireLibrary } from "../desires.js";
import type { Desire, DesiredGoal } from "../desires.js";
import {
  GoalQueue,
  defaultGoalSelection,
  goalKey,
  type Goal,
  type GoalStatus,
} from "../goals.js";
import {
  INITIAL_TRIGGER_STATE,
  fireTrigger,
  observeTrigger,
  settleTrigger,
  triggerIdle,
  triggerReady,
  type TriggerOptions,
  type TriggerState,
} from "../trigger.js";
import { Inbox, DEFAULT_MAX_INBOX_ENTRIES, type InboxEntry } from "../inbox.js";
import { ExpressionLibrary, PropositionLibrary } from "../expressions.js";
import { PlanLibrary, planName } from "../plans.js";
import type { RefusalVerdict } from "../plans.js";
import {
  IntentionStack,
  createIntention,
  openDelegations,
} from "../intentions.js";
import type { Delegation, Intention } from "../intentions.js";
import type {
  ActionResult,
  DelegationRequest,
  Plan,
  PlanFailure,
} from "../plans.js";
import type {
  AgentConfig,
  AgentEvent,
  AgentEventMap,
  AgentEventHandler,
  DirectiveMiddleware,
  DirectiveResponse,
  AgentError,
  AgentErrorSite,
  CycleFailed,
  MessageSendFailed,
  DeferredDirective,
  GoalAck,
  GoalContinued,
  GoalRefusal,
  GoalReplanned,
  PlanAttempt,
  IntentionAdvanced,
  IntentionDelegated,
  IntentionFailed,
  IntentionWaiting,
} from "./types.js";
import type {
  AwaitedReply,
  CallExchange,
  DirectiveOutcome,
  GoalEnding,
  HeldDirective,
  OpenRequest,
  PendingCancel,
  PendingOutcome,
  PendingProposal,
  PendingQuery,
  PendingRefusal,
  PendingRejection,
  QueuedCancel,
  SentProposalEntry,
  HeldBid,
  SentRequest,
  StandingCommitment,
  Withdrawal,
  WorkOutcome,
} from "./internal.js";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DEFAULT_DESIRE_RETRY_MS,
  DEFAULT_EVALUATION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_EVALUATIONS,
  DEFAULT_REPLY_TIMEOUT_MS,
  defaultBeliefKey,
  resolveAgentMaxGoals,
} from "./constants.js";
import {
  addressedTo,
  asReceiverList,
  isDone,
  isPast,
  isRecord,
  overrideEnding,
  replyAddress,
  resolveWaitFor,
  withDetails,
} from "./helpers.js";
import {
  expire as expireDeferredDirective,
  expireDeferred,
  payload as deferredPayload,
} from "./deferral.js";
import {
  awaitReply,
  exchangeKey,
  publishMessage,
  sendMessage,
  sendMessageTo,
  sendNotUnderstood,
  sendOwn,
  sendRefusalReply,
  type SendOptions,
} from "./messaging.js";
import {
  applySettledEvaluations,
  canEvaluate,
  markPendingQuery,
  pendingQueryFor,
  settleQueryAnswer,
  settleUnansweredQuery,
  startEvaluation,
} from "./evaluation.js";
import {
  handleMessage,
  ingestAssertion,
  perceive,
  reviseBeliefs,
} from "./perception.js";
import { admitDirective, answerQuery, goalFromMessage } from "./directives.js";
import {
  applyStandingOutcome,
  admitStanding,
  evaluateGoalConditions,
  evaluateStanding,
  fireStanding,
  retryPendingFires,
  sendStandingReply,
  tryFire,
} from "./standing.js";
import {
  answerCfp,
  expireProposals,
  handleAcceptProposal,
  handleRejectProposal,
  pendingProposalFor,
} from "./proposals.js";
import {
  abandonProposals,
  admitProposal,
  expireDecisions,
  expireSentProposals,
  expandProposals,
  openProposal,
  settleSentProposal,
} from "./propose.js";
import {
  abandonCalls,
  closeCalls,
  fileCallRefusal,
  openCall,
  receiveProposal,
  settleCallAwards,
  trackCallMessage,
} from "./calls.js";
import {
  cancelRequest,
  handleCancel,
  isWithin,
  processQueuedCancels,
  replyToCancel,
  withdraw,
} from "./cancellation.js";
import {
  handleAgreement,
  handleFailureMessage,
  handleNotUnderstoodMessage,
  handleRefusalMessage,
  pendingCancelFor,
  sentRequestFor,
  settleCancelReply,
  settleRequestInform,
} from "./replies.js";
import {
  declineGoal,
  expireReplies,
  flushDirectiveAnswers,
  flushTerminalAnswers,
  queueOutcome,
  reportRejections,
} from "./answers.js";
import {
  abandonDelegations,
  cancelDelegation,
  delegate,
  expandDelegations,
  endSentRequest,
  expireDelegations,
  failurePolicy,
  localDelegation,
  resumeIntention,
  reviewDelegations,
  settleDelegation,
  withdrawSubGoal,
} from "./delegation.js";
import {
  abandonRemovedGoal,
  failOrphanedIntention,
  onGoalAdded,
  onGoalRejected,
  onGoalRemoved,
  onGoalStatusChanged,
  onIntentionRemoved,
} from "./events.js";
import {
  KeptMap,
  settleOrphans,
  desireKind,
  encodeBid,
  encodeDelegation,
  encodeSentProposal,
  encodeStanding,
  encodeTrigger,
  forgetGoal,
  saveIntention,
  forgetIntention,
  forgetUndeclaredDesires,
  restoreConversations,
  restoreDesire,
  restoreGoals,
  sameTriggerState,
  saveGoal,
} from "./persistence.js";

/** A desire's firing state, as the agent keeps it. */
interface DesireState {
  /**
   * What the firing rule has seen for each item the desire is asking about,
   * by {@link desireItem} key, including that item's goal in flight. A desire
   * that returns a single goal has one item. An item is dropped once it has
   * stopped asking and its trigger is idle, so this is bounded by the items in
   * play rather than by every item ever asked about. Kept in the belief base,
   * so a restarted agent neither fires again for a goal it already has nor
   * for an occurrence it already acted on.
   */
  items: KeptMap<TriggerState>;
  /** The problems last reported on `desire:error`, each cleared once it clears. */
  problems: Set<string>;
}

/** The item key of a desire that returns a single goal: always one item. */
const SINGLE_DESIRE_ITEM = "single";

/**
 * The key an item of a fanned-out desire is tracked by: its explicit `key`, or
 * else its goal name and data compared by value. Prefixed so that neither can
 * collide with the other, or with {@link SINGLE_DESIRE_ITEM}.
 */
function desireItem(wanted: DesiredGoal): string {
  return wanted.key !== undefined
    ? `key:${wanted.key}`
    : `goal:${wanted.goal}\u0000${goalKey({ data: wanted.data })}`;
}

/** The firing rule for one item of a desire, from its settings. */
function desireTrigger(desire: Desire): TriggerOptions {
  return {
    mode: desire.trigger ?? "edge",
    oneInFlight: true,
    retryAfterMs: desire.retryAfterMs ?? DEFAULT_DESIRE_RETRY_MS,
  };
}

/**
 * Records what an item's trigger has seen, writing it only when it changed:
 * a desire that goes on asking, or not, writes nothing.
 */
function putTrigger(
  state: DesireState,
  item: string,
  next: TriggerState,
): void {
  const seen = state.items.get(item);
  if (!seen || !sameTriggerState(seen, next)) state.items.set(item, next);
}

/** Whether a desire answered with several goals rather than one. */
function isDesiredGoalList(
  answer: DesiredGoal | readonly DesiredGoal[] | undefined,
): answer is readonly DesiredGoal[] {
  return Array.isArray(answer);
}

export class Agent {
  readonly id: string;
  /**
   * What this agent believes, as its plans, desires, expressions and peers see
   * it: the belief base it was given, less the agent's own state under
   * `AGENT_STATE_PREFIX`.
   */
  readonly beliefs: BeliefBase;
  /**
   * The belief base this agent was given, its own state included. Only the
   * agent writes under `AGENT_STATE_PREFIX`.
   */
  /** @internal */
  readonly store: BeliefBase;
  readonly goals: GoalQueue;
  readonly intentions: IntentionStack;
  /**
   * The expressions this agent can name, from config or an empty library. A
   * plan body reads them with {@link ExpressionLibrary.evaluate} against the
   * live belief base.
   */
  readonly expressionLibrary: ExpressionLibrary;
  /**
   * The conditions this agent can honour, from config or an empty library. The
   * propositions a directive names are looked up here.
   */
  readonly propositionLibrary: PropositionLibrary;
  /**
   * The desires this agent holds — goals it pursues of its own accord, without
   * a directive on the bus. Reconsidered in deliberation each cycle: a desire
   * that asks for a goal gets one, which is then treated as any other.
   */
  readonly desires: DesireLibrary;
  /**
   * Messages the bus has delivered but this cycle has not perceived yet.
   *
   * Kept separate from the belief base on purpose: a message is an event and a
   * belief is state, and an agent should only turn the former into the latter
   * by deciding to. Readable for inspection — `peek()` without draining — but
   * `Agent` owns draining it each tick.
   */
  readonly inbox: Inbox;
  /** @internal */
  readonly bus: MessageBus;
  /** @internal */
  planLibrary: PlanLibrary;
  /** @internal */
  readonly config: Required<Omit<AgentConfig, "onGoalFailure">> &
    Pick<AgentConfig, "onGoalFailure">;
  private tickTimer:
    ReturnType<typeof setInterval> | ReturnType<typeof setTimeout> | undefined =
    undefined;
  private running = false;
  /** Whether the state the belief base holds has been put back; see `start()`. */
  private restored = false;
  /**
   * Bumped by every `start()` and `stop()`, so a cycle that outlives the loop
   * that started it — `stop()` stopped waiting for it — never schedules the
   * next one, even if the agent was restarted in the meantime.
   */
  private loopGeneration = 0;
  private tickPromise: Promise<void> | undefined = undefined;
  private unsubs: Array<() => void> = [];
  private subscribedTopics = new Set<string>();
  /** @internal */
  pendingRefusals: PendingRefusal[] = [];
  /** @internal */
  pendingRejections: PendingRejection[] = [];
  /** @internal */
  pendingOutcomes: PendingOutcome[] = [];
  /**
   * Directives this agent agreed to and has not answered terminally yet, keyed
   * by the goal id the `agree` named.
   *
   * Present from the moment the `agree` is queued, so the entry is also the
   * record that an `agree` went out at all — a goal shed at admission, declined
   * by the chain, or added directly never gets one, and so is never answered
   * with a terminal reply. An entry leaves when the goal's outcome is queued,
   * when the plan sends its own `failure` for the exchange, or when the goal
   * leaves the queue, so it is bounded by the work in flight. A plan's own
   * `inform` only marks the entry; see {@link OpenRequest}.
   */
  /** @internal */
  readonly openRequests = new KeptMap<Readonly<OpenRequest>>(
    () => this.store,
    "conv.open",
  );
  /**
   * Queries this agent asked and is still waiting on, keyed by the query's
   * `replyWith`. An entry leaves when the answer, a refusal, a failure or a
   * `not-understood` naming it arrives. A peer that never replies leaves its
   * entry — and the `uncertain` answer belief — in place: there is no reply
   * deadline yet.
   */
  /** @internal */
  readonly pendingQueries = new KeptMap<Readonly<PendingQuery>>(
    () => this.store,
    "conv.query",
  );
  /**
   * Bids this agent made on a `cfp` and has not had answered, keyed by the
   * `cfp`'s `replyWith` — the id a `cancel` names to withdraw one. An entry is
   * present while the bid is still being evaluated, and leaves on an
   * `accept-proposal`, a `reject-proposal`, its expiry, or a `cancel` of its
   * `cfp`. See {@link PendingProposal}.
   */
  /** @internal */
  readonly pendingProposals = new KeptMap<Readonly<PendingProposal>>(
    () => this.store,
    "conv.bid",
    encodeBid,
  );
  /**
   * Proposals this agent made from an action (FIPA Propose, SC00036) and that
   * are still undecided, keyed by the `propose`'s `replyWith`. An entry leaves
   * on the receiver's decision, on its `reply-by`, or when the intention that
   * made it stops waiting. See {@link SentProposalEntry}.
   */
  /** @internal */
  readonly sentProposals = new KeptMap<Readonly<SentProposalEntry>>(
    () => this.store,
    "conv.proposal",
    encodeSentProposal,
  );
  /**
   * Bids on this agent's calls that are still offered, by the bid's id, kept
   * so a restarted agent can tell their bidders the call is gone. A bid
   * leaves when it is awarded or rejected, or with its call's exchange. Bids
   * on a call sent through `messages` are the application's to answer, and
   * are not held. See {@link HeldBid}.
   */
  /** @internal */
  readonly heldBids = new KeptMap<Readonly<HeldBid>>(
    () => this.store,
    "conv.offer",
  );
  /**
   * The calls for proposals this agent opened, keyed by each `cfp`'s
   * `replyWith` — the id a bidder's `propose`, `refuse` or `not-understood`
   * names back. One call holds an entry per `cfp` it sent. An entry leaves when
   * the call is awarded, or once a closed or cancelled call's deadline has
   * passed. See {@link CallExchange}.
   */
  /** @internal */
  readonly callExchanges = new Map<string, CallExchange>();
  /**
   * The interaction protocol of every message this agent sent or received
   * that carried one, keyed by its `replyWith`, so a reply naming it as
   * `inReplyTo` carries the same `protocol`. Bounded by
   * `MAX_REMEMBERED_PROTOCOLS`, oldest first.
   */
  /** @internal */
  readonly exchangeProtocols = new KeptMap<string>(
    () => this.store,
    "conv.protocol",
  );
  /**
   * The `request-whenever` and `subscribe` commitments this agent agreed to
   * and is still watching, keyed by an id of their own; see
   * `StandingCommitment`. Each leaves only on `cancel` or an evaluation that
   * fails. Survives `stop()` like goals do. A `request-when` is not held
   * here: its goal waits in the queue on `Goal.when`.
   */
  /** @internal */
  readonly standing = new KeptMap<Readonly<StandingCommitment>>(
    () => this.store,
    "conv.standing",
    encodeStanding,
  );
  /**
   * The standing commitments whose evaluation is running, by id. The next one
   * starts only after it settles, so a slow proposition is never evaluated
   * twice at once. Held beside the commitments rather than in them, since a
   * restart ends every evaluation.
   */
  /** @internal */
  readonly standingEvaluations = new Set<string>();
  /**
   * Directives the middleware chain deferred, held unanswered until
   * {@link admit} or {@link decline}, keyed by the id `directive:deferred`
   * reported. Survives `stop()` like goals do.
   */
  /** @internal */
  readonly deferredDirectives = new KeptMap<Readonly<HeldDirective>>(
    () => this.store,
    "conv.deferred",
  );
  /**
   * Directives this agent sent that still await a first reply, keyed by their
   * `replyWith`. Only directives with a `reply-by` are held here; see
   * {@link AgentConfig.replyTimeoutMs}.
   */
  /** @internal */
  readonly awaitingReply = new KeptMap<Readonly<AwaitedReply>>(
    () => this.store,
    "conv.awaited",
  );
  /**
   * Requests this agent sent that have not ended, keyed by their
   * `replyWith`. An entry leaves when the request completes, fails, is
   * refused, is not understood or times out. A `request-whenever` stays until
   * this agent cancels it, since each firing completes or fails on its own.
   */
  /** @internal */
  readonly sentRequests = new KeptMap<Readonly<SentRequest>>(
    () => this.store,
    "conv.sent",
  );
  /**
   * Remote delegations still open, keyed by their request's `replyWith`: the
   * intention waiting on each and its record there. An entry leaves when the
   * request ends (see {@link endSentRequest}) or the intention stops waiting.
   */
  /** @internal */
  readonly remoteDelegations = new KeptMap<
    Readonly<{
      intention: Intention;
      /** The request's `replyWith`, which finds the delegation in `intention`. */
      exchange: string;
      conversationId?: string;
    }>
  >(() => this.store, "conv.delegation", encodeDelegation);
  /**
   * The batch of delegations each waiting intention is waiting on, by
   * intention id: where in `intention.delegations` the last delegating action's
   * delegations start, and how many of them must succeed (`waitFor`).
   */
  /** @internal */
  readonly delegationBatches = new KeptMap<
    Readonly<{ from: number; needed: number }>
  >(() => this.store, "batch");
  /** Cancels this agent sent that await a reply, keyed by their `replyWith`. */
  /** @internal */
  readonly pendingCancels = new KeptMap<Readonly<PendingCancel>>(
    () => this.store,
    "conv.cancel",
  );
  /**
   * Cancels received for a request whose action was running at the time,
   * carried out at the next action boundary.
   */
  /** @internal */
  queuedCancels: QueuedCancel[] = [];
  /** Intentions whose current action is running right now. */
  /** @internal */
  actionsInFlight = new Set<string>();
  /**
   * Proposition and expression evaluations that have settled since they were
   * last applied: the continuation each one runs, in settling order. An
   * evaluation is started without being awaited, so a slow one never holds up
   * the cycle; the tick applies whatever has settled.
   */
  /** @internal */
  settledEvaluations: Array<() => Promise<void>> = [];
  /** How many evaluations are running, so a tick knows whether to wait a beat. */
  /** @internal */
  evaluationsInFlight = 0;
  /**
   * Why a goal that reached `failed` or `dropped` ended that way, and any
   * details the failure gave, recorded beside the transition because the goal
   * itself carries neither and the event payload is the live object. Read
   * when the terminal answer is built and dropped with it, so this cannot
   * outlive the goal it describes.
   */
  /** @internal */
  goalEndings = new Map<string, GoalEnding>();
  /**
   * The plans already tried for each goal being worked, so a goal whose plan
   * fails moves on to the next applicable one rather than retrying it.
   * Cleared when the goal stops being `active` — it finished, or was handed
   * on with `continueWith` and is planned afresh — and when it leaves the
   * queue.
   */
  /** @internal */
  triedPlans = new Map<string, Set<Plan>>();
  /**
   * The plan whose bid won each awarded job not yet planned, so the plan that
   * offered the terms is the one that does the work. Consumed when the goal is
   * first planned, and dropped if it finishes or leaves the queue before that.
   */
  /** @internal */
  awardedPlans = new Map<string, Plan>();
  /**
   * The plans that failed for each goal being worked, in order, for
   * `goal:failed` to report. Cleared alongside {@link triedPlans}, once
   * `goal:failed` has read it.
   */
  /** @internal */
  planAttempts = new Map<string, PlanAttempt[]>();
  /**
   * The error text of an `onGoalFailure` hook that threw, kept for the
   * `goal:failed` that follows it and dropped once that has read it.
   */
  /** @internal */
  goalFailureHookErrors = new Map<string, string>();
  /**
   * The answer each goal's plan returned (`ActionResult.result`), kept until
   * the goal leaves the queue so the terminal `inform` and a waiting parent can
   * both read it.
   */
  /** @internal */
  goalResults = new Map<string, unknown>();
  /**
   * What the last evaluation of each pending goal's `when` found, and
   * whether one is running, by goal id. A `request-when`'s goal also keeps
   * its directive here, which is the message every evaluation is given.
   * Dropped when the goal leaves `pending`, so it never outlives the wait.
   */
  /** @internal */
  goalConditions = new Map<
    string,
    { holds: boolean; evaluating: boolean; message?: Message }
  >();
  /**
   * Each desire's firing state, by desire name: a trigger per item it
   * asks about — the same rule a standing `request-whenever` follows, which also
   * holds the one goal that item has in flight — and the problems last
   * reported for it on `desire:error`, so a problem that persists is reported
   * once rather than every cycle. Created the first time a desire is
   * reconsidered, so it is bounded by the desire library.
   */
  private readonly desireStates = new Map<string, DesireState>();
  // The goal queue reports the status a goal ended up in, not the one it left,
  // so the agent remembers the last status it saw per goal to report the
  // transition on `goal:status`. Entries go when the goal is collected, so this
  // does not grow with the number of jobs the agent has run.
  /** @internal */
  lastGoalStatus = new Map<string, GoalStatus>();
  /** @internal */
  readonly emitter = new EventEmitter();

  constructor(config: AgentConfig) {
    this.id = config.id;
    this.bus = config.bus;
    this.planLibrary = config.planLibrary;
    this.store = config.beliefs ?? new InMemoryBeliefBase();
    this.beliefs = new BeliefView(this.store);
    this.goals = new GoalQueue(config.goalSelection, {
      maxGoals: resolveAgentMaxGoals(config.maxGoals),
    });
    this.intentions = new IntentionStack();
    this.expressionLibrary =
      config.expressionLibrary ?? new ExpressionLibrary();
    this.propositionLibrary =
      config.propositionLibrary ?? new PropositionLibrary();
    this.desires = config.desires ?? new DesireLibrary();
    this.inbox = new Inbox(config.maxInboxSize);
    this.emitter.setMaxListeners(0);

    // Wired in the constructor rather than in start(), so a monitor can listen
    // for goals before the agent runs — and keeps listening across restarts.
    this.goals.on("goalAdded", (goal) => this.onGoalAdded(goal));
    this.goals.on("goalStatusChanged", (goal) =>
      this.onGoalStatusChanged(goal),
    );
    this.goals.on("goalRejected", (goal) => this.onGoalRejected(goal));
    this.goals.on("goalRemoved", (goal) => this.onGoalRemoved(goal));
    // Kept in the belief base as they change, so a persistent one restores them.
    this.goals.on("goalAdded", (goal) => saveGoal(this, goal));
    this.goals.on("goalStatusChanged", (goal) => saveGoal(this, goal));
    this.goals.on("goalRemoved", (goal) => forgetGoal(this, goal));
    this.intentions.on("intentionRemoved", (intention) =>
      this.onIntentionRemoved(intention),
    );
    this.intentions.onChange((intention, change) =>
      saveIntention(this, intention, change),
    );

    this.config = {
      maxConcurrentIntentions: 10,
      maxInboxSize: DEFAULT_MAX_INBOX_ENTRIES,
      ...config,
      // 0 means unbounded, as for `maxGoals`.
      maxWaitingIntentions: config.maxWaitingIntentions || Infinity,
      beliefs: this.store,
      maxGoals: resolveAgentMaxGoals(config.maxGoals),
      goalSelection: config.goalSelection ?? defaultGoalSelection,
      beliefKey: config.beliefKey ?? defaultBeliefKey,
      // Resolved after the spread rather than defaulted before it, so an
      // explicitly-passed `undefined` cannot clobber the empty default — a
      // caller that forwards a possibly-absent value would otherwise leave the
      // chain undefined, and reading `.length` off that throws inside the
      // reasoner. Empty means nothing intercepts: an assertion is believed and
      // a request is agreed to, which is the trust-and-cooperation default
      // stated as configuration rather than as an absence of code.
      middleware: config.middleware ?? [],
      directiveMiddleware: config.directiveMiddleware ?? [],
      expressionLibrary: this.expressionLibrary,
      propositionLibrary: this.propositionLibrary,
      desires: this.desires,
      replyTimeoutMs: config.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS,
      evaluationTimeoutMs:
        config.evaluationTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS,
      maxConcurrentEvaluations:
        config.maxConcurrentEvaluations ?? DEFAULT_MAX_CONCURRENT_EVALUATIONS,
      delegationTimeoutMs:
        config.delegationTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS,
      proposalTimeoutMs:
        config.proposalTimeoutMs ??
        config.replyTimeoutMs ??
        DEFAULT_REPLY_TIMEOUT_MS,
      // Empty means "not configured": every language and ontology is
      // accepted, which is what an agent that declares none has always done.
      supportedLanguages: config.supportedLanguages ?? [],
      supportedOntologies: config.supportedOntologies ?? [],
    };
  }

  /**
   * Start the agent. Registers its mailbox and subscribes every previously
   * requested topic, awaiting the bus once the transport has acknowledged
   * them (for a networked bus this means no published message can race ahead of
   * the subscription). Resolves when the agent is fully ready. If
   * `tickIntervalMs` is provided, the reasoning cycle runs on a timer;
   * otherwise drive it manually via `tick()`.
   *
   * On the timer, a cycle that fails — a `tick()` that rejects, for example
   * because an event handler threw — is reported on `cycle:failed` and the
   * next cycle is still scheduled: one failed cycle never stops the loop, and
   * its rejection never escapes as unhandled.
   */
  async start(tickIntervalMs?: number): Promise<void> {
    // The first start puts back what the belief base kept of an earlier run,
    // before the mailbox opens, so the first cycle sees it. Later starts
    // resume this run's own state, which `stop()` left in place.
    let orphans: ReturnType<typeof restoreConversations> | undefined;
    if (!this.restored) {
      this.restored = true;
      restoreGoals(this);
      orphans = restoreConversations(this);
      forgetUndeclaredDesires(this);
    }
    this.running = true;
    const generation = ++this.loopGeneration;
    this.bus.registerAgent(this.id, this.handleMessage.bind(this));

    const topics = Array.from(this.subscribedTopics);
    const unsubs = await Promise.all(
      topics.map((topic) =>
        this.bus.subscribe(topic, this.handleMessage.bind(this)),
      ),
    );
    this.unsubs.push(...unsubs);
    // Delegations, proposals and bids whose intention the restart ended:
    // their peers are told, and the plans, run again, ask afresh.
    if (orphans) await settleOrphans(this, orphans);

    if (tickIntervalMs) {
      const current = () => this.running && generation === this.loopGeneration;
      const tickAndSchedule = async () => {
        // A cycle from before a restart may still be running when `stop()`
        // stopped waiting for it; cycles never overlap, so this one waits.
        while (this.tickPromise) {
          await this.tickPromise.catch(() => {});
        }
        if (!current()) {
          return;
        }
        const cycle = this.tick();
        this.tickPromise = cycle;
        try {
          await cycle;
        } catch (error) {
          this.reportCycleFailure(error);
        } finally {
          this.tickPromise = undefined;
        }
        if (current()) {
          this.tickTimer = setTimeout(tickAndSchedule, tickIntervalMs);
        }
      };
      this.tickTimer = setTimeout(tickAndSchedule, tickIntervalMs);
    }
  }

  /**
   * Reports a failed cycle of the timer loop on `cycle:failed`, or on the
   * console when nobody listens. A listener that throws is logged too: the
   * report must not fail the loop it protects.
   */
  private reportCycleFailure(error: unknown): void {
    this.reportFailure(
      "cycle:failed",
      { agentId: this.id, error } satisfies CycleFailed,
      "Reasoning cycle failed:",
      error,
    );
  }

  /**
   * Reports a message the agent sent on its own, which the bus rejected, on
   * `message:send-failed` — or on the console when nobody listens, as
   * `cycle:failed` is. `message` is the message as stamped for the bus.
   *
   * @internal
   */
  reportSendFailure(message: Message, reason: string, error: unknown): void {
    this.reportFailure(
      "message:send-failed",
      { agentId: this.id, message, reason, error } satisfies MessageSendFailed,
      `Failed to send ${reason}:`,
      error,
    );
  }

  /**
   * Reports an error no other event carries on `agent:error` — or on the
   * console when nobody listens, as `cycle:failed` is.
   *
   * @internal
   */
  reportError(where: AgentErrorSite, error: unknown): void {
    this.reportFailure(
      "agent:error",
      { agentId: this.id, where, error } satisfies AgentError,
      where === "execute"
        ? "Intention execution error:"
        : "Failed to apply an evaluation:",
      error,
    );
  }

  /**
   * Emits a failure on its event, or logs it when nobody listens. A listener
   * that throws is logged too and goes no further: these are reported from
   * the middle of a cycle, or from the loop that protects it, and a report
   * must not fail what it reports on.
   */
  private reportFailure<K extends AgentEvent>(
    event: K,
    payload: AgentEventMap[K],
    fallback: string,
    error: unknown,
  ): void {
    if (this.emitter.listenerCount(event) === 0) {
      console.error(`[${this.id}] ${fallback}`, error);
      return;
    }
    try {
      this.emitter.emit(event, payload);
    } catch (listenerError) {
      console.error(`[${this.id}] A ${event} handler threw:`, listenerError);
    }
  }

  /**
   * Stop the agent: unsubscribe and stop the tick timer.
   *
   * This pauses the agent rather than ending its work. Goals, intentions and
   * the requests it agreed to are all kept, so nothing is answered on stop. A
   * restarted agent carries on and answers each agreed request with its
   * terminal `inform` or `failure` when the goal ends. An application that
   * stops an agent for good owes its requesters that answer itself — for
   * example by removing the open goals and running one more `tick()` before
   * stopping, which answers each agreed one with a `failure`.
   *
   * No cycle is scheduled once this is called. A cycle already running — it
   * runs every runnable intention's current action, which may be slow — is
   * waited for, at most `timeoutMs` when given (`0` does not wait). One still
   * running after that finishes on its own and schedules nothing; `idle()`
   * waits for it. Resolves `true` when no cycle is left running, `false` when
   * the wait timed out.
   */
  async stop(options: { timeoutMs?: number } = {}): Promise<boolean> {
    this.running = false;
    this.loopGeneration++;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = undefined;
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs = [];
    return this.idle(options);
  }

  /**
   * Waits until the timer loop has no cycle running, at most `timeoutMs` when
   * given. Resolves `true` when none is, `false` when the wait timed out. A
   * failed cycle counts as finished: it is reported on `cycle:failed`, not
   * thrown here.
   */
  async idle(options: { timeoutMs?: number } = {}): Promise<boolean> {
    const deadline =
      options.timeoutMs === undefined
        ? undefined
        : Date.now() + options.timeoutMs;
    while (this.tickPromise) {
      const drained = this.tickPromise.then(
        () => true,
        () => true,
      );
      if (deadline === undefined) {
        await drained;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
      });
      const finished = await Promise.race([drained, timedOut]);
      clearTimeout(timer);
      if (!finished) {
        return false;
      }
    }
    return true;
  }

  async tick(): Promise<void> {
    // Yield to the event loop so messages queued on async transports (e.g.
    // Redis Pub/Sub) can be delivered before this reasoning cycle runs. A
    // manual drive loop that awaits tick() in a tight chain runs entirely on
    // microtasks and starves pending socket I/O; this macrotask yield is a
    // correctness requirement, not a timeout.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Perceive, then revise. Beliefs and goals are changed from what the cycle
    // perceived rather than from inside the bus's delivery callback, so what
    // the agent believes is always a decision it took, not a side effect of
    // something having been sent to it.
    await this.reviseBeliefs(this.perceive());
    // A cancel that had to wait for a running action is carried out at the
    // first boundary after it.
    await this.processQueuedCancels();
    // After revision, so a reply that arrived this cycle closes its exchange
    // before the deadline is checked.
    await this.expireReplies();
    // A deferred directive nobody decided on by its `reply-by` is dropped, so
    // a late `admit` or `decline` finds nothing to answer.
    this.expireDeferred();
    // A bid whose bidding deadline passed is dropped, so a late accept finds
    // nothing pending and is answered `failure`.
    this.expireProposals();
    // A proposal this agent made that was not decided by its `reply-by` is
    // expired, and a decision this agent owes past its proposer's `reply-by`
    // is withdrawn: either way, the proposer has stopped waiting.
    this.expireSentProposals();
    await this.expireDecisions();
    // Calls this agent opened close here — every invitee answered, or the
    // deadline passed — and a waiting intention resumes once none is open.
    this.closeCalls();
    // After the replies that settle delegations, so a delegation answered in
    // this cycle was settled before the deadline is checked.
    await this.expireDelegations();
    // After the revision that decided them, so the goal id an `agree` names is
    // always one the receiver already holds.
    await this.flushDirectiveAnswers();
    // Evaluations that settled since last cycle, then this cycle's standing
    // evaluations started. Both after the `agree`s have gone out, so a
    // subscription's first value or a condition that already holds never
    // reaches the sender before the agreement does; before deliberation, so a
    // goal a condition created can be worked this same cycle.
    await this.applySettledEvaluations();
    this.retryPendingFires();
    this.evaluateStanding();
    // A pending goal's `when` is judged the same way, from the outcome its
    // last evaluation settled with; deliberation reads it below.
    await this.evaluateGoalConditions();
    // Desires the agent holds are reconsidered before selection, so a goal one
    // asks for can be worked this same cycle — the same way a standing
    // directive's firing is admitted before deliberation.
    await this.reconsiderDesires();
    this.deliberate();
    await this.meansEndsReasoning();
    await this.execute();
    await this.processQueuedCancels();
    // Before collection: refusing a sub-goal fails the parent waiting on it, and
    // that cascade has to run while the parent is still waiting. Collection
    // would otherwise release the parent as if the sub-goal had succeeded.
    await this.reportRejections();
    // The terminal answer owed to every requester whose goal finished this
    // cycle — after `reportRejections`, which fails the parents waiting on a
    // refused sub-goal and so queues more of them.
    await this.flushTerminalAnswers();
    // A fast evaluation started this cycle — a belief lookup, a cached value —
    // has settled by now, after one turn of the event loop, and is answered in
    // the same cycle it was asked in. A slow one is not waited for: it is
    // applied by whichever later cycle finds it settled.
    if (this.evaluationsInFlight > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await this.applySettledEvaluations();
    // Last, so the whole event sequence of the jobs that finished this cycle —
    // including the `intention:completed` handlers that still expect to read
    // their goal — is delivered before anything is collected.
    this.collectFinished();
  }

  /** @internal */
  canEvaluate(): boolean {
    return canEvaluate(this);
  }

  /** @internal */
  startEvaluation(
    library: ExpressionLibrary,
    name: string,
    message: Message,
    then: (
      outcome: { value: unknown } | { error: unknown },
    ) => Promise<void> | void,
  ): void {
    return startEvaluation(this, library, name, message, then);
  }

  /** @internal */
  applySettledEvaluations(): Promise<void> {
    return applySettledEvaluations(this);
  }

  /** @internal */
  expireReplies(): Promise<void> {
    return expireReplies(this);
  }

  /** @internal */
  expireDeferred(): void {
    return expireDeferred(this);
  }

  /**
   * Takes on a directive the middleware chain deferred (`res.defer()`), named
   * by the id `directive:deferred` reported: the chain resumes at the
   * middleware after the one that deferred, and a chain that then reaches its
   * end decides on the directive as it would have at once — a request is
   * agreed to and becomes a goal, a query is answered, a `cfp` is bid on. From
   * there it is an ordinary directive: the agent owes, and sends, whatever
   * else its protocol calls for.
   *
   * Resolves `false`, sending nothing, when nothing is held under `id`: it was
   * already decided, its sender cancelled it, or its `reply-by` has passed
   * (reported then as for {@link expireDeferred}). Otherwise `true`, even if
   * the rest of the chain refuses or defers it again — the latter under the
   * same id.
   *
   * @example
   * ```ts
   * agent.on("directive:deferred", ({ id, message }) => inbox.hold(id, message));
   * // …once the person says yes:
   * await agent.admit(id);
   * ```
   */
  async admit(id: string): Promise<boolean> {
    const held = this.takeDeferred(id);
    if (!held) {
      return false;
    }
    await this.runDirectiveChain(
      held.message,
      held.priority,
      held.resumeAt,
      held.id,
    );
    return true;
  }

  /**
   * Refuses a directive the middleware chain deferred, named by the id
   * `directive:deferred` reported, as `res.refuse("middleware", reason,
   * details)` would have: the sender gets a `refuse` and `goal:refused` is
   * emitted. The rest of the chain is not run.
   *
   * Returns `false`, sending nothing, when nothing is held under `id`; see
   * {@link admit}.
   */
  decline(id: string, reason?: string, details?: unknown): boolean {
    const held = this.takeDeferred(id);
    if (!held) {
      return false;
    }
    this.declineDirective(held.message, "middleware", {
      ...(reason !== undefined ? { reason } : {}),
      ...(details !== undefined ? { details } : {}),
    });
    return true;
  }

  /**
   * The directives the middleware chain deferred that are still held for
   * {@link admit} or {@link decline}, as `directive:deferred` reported each
   * one. Includes those a restart restored from the belief base, which
   * `directive:deferred` is not emitted for again: an app that lists held
   * directives reads them here on start, and follows the events from there.
   *
   * One whose `reply-by` has passed is left out, since `admit` and `decline`
   * would no longer take it; the next cycle expires it. In no particular
   * order: sort by `message.timestamp` for the order they arrived in.
   *
   * @example
   * ```ts
   * await agent.start();
   * for (const { id, message } of agent.heldDirectives()) inbox.hold(id, message);
   * agent.on("directive:deferred", ({ id, message }) => inbox.hold(id, message));
   * agent.on("directive:withdrawn", ({ id }) => inbox.drop(id));
   * ```
   */
  heldDirectives(): DeferredDirective[] {
    return [...this.deferredDirectives.values()]
      .filter((held) => !isPast(held.message.replyBy))
      .map(deferredPayload);
  }

  /**
   * Removes the deferred directive held under `id` for a decision, unless its
   * `reply-by` has passed: then it is expired instead, and nothing is
   * returned, since its sender has stopped waiting for the answer.
   */
  private takeDeferred(id: string): HeldDirective | undefined {
    const held = this.deferredDirectives.get(id);
    if (!held) {
      return undefined;
    }
    if (isPast(held.message.replyBy)) {
      expireDeferredDirective(this, held);
      return undefined;
    }
    this.deferredDirectives.delete(id);
    return held;
  }

  /** @internal */
  exchangeKey(
    prefix:
      | "intent"
      | "infeasible"
      | "failed"
      | "done"
      | "result"
      | "cancelled"
      | "cancel-failed"
      | "answer"
      | "subscription"
      | "unanswered",
    peer: string,
    goal: string,
    exchange?: string,
  ): string {
    return exchangeKey(this, prefix, peer, goal, exchange);
  }

  /**
   * Sends a directive request to another agent, tracking the outcome in the
   * belief base.
   *
   * Creates an `uncertain` intention belief so the agent can follow the job
   * through to agreement or refusal without guessing ids. Scoped to the
   * exchange, `intent.<receiver>.<goal>.<exchange>` is promoted to `"positive"`
   * on {@link GoalAck} and set to `"negative"` on {@link GoalRefusal}, alongside
   * an `infeasible.<receiver>.<goal>.<exchange>` belief on refusal — the
   * exchange being the request's `replyWith`, so each request tracks its own
   * outcome. Both are readable via {@link BeliefBase.statusOf} and
   * {@link BeliefBase.get}, and prefix-queryable by peer and goal.
   *
   * @param receiver — the agent id that will receive the request
   * @param content — additional message content forwarded verbatim in the body
   * @param exchange — the request's `replyWith`, the id replies will name back
   */
  protected markRequestIntention(
    receiver: string,
    content: unknown,
    exchange?: string,
  ): void {
    const goal =
      isRecord(content) && typeof content.goal === "string" ? content.goal : "";
    if (!goal || !receiver) return;

    const key = this.exchangeKey("intent", receiver, goal, exchange);

    // Do not downgrade an intention that already has a positive stance — an
    // agree may have arrived out of order or the sender sent the same request
    // twice. "uncertain" is only promoted, never demoted by this helper; the
    // refuse path handles that separately.
    if (this.beliefs.statusOf(key) === "positive") {
      return;
    }

    this.beliefs.set(key, content, "uncertain");
  }

  /** @internal */
  markPendingQuery(peer: string, query: Message): void {
    return markPendingQuery(this, peer, query);
  }

  /** @internal */
  pendingQueryFor(msg: Message): PendingQuery | undefined {
    return pendingQueryFor(this, msg);
  }

  /** @internal */
  settleQueryAnswer(msg: Message, pending: PendingQuery): Promise<void> {
    return settleQueryAnswer(this, msg, pending);
  }

  /** @internal */
  settleUnansweredQuery(msg: Message, pending: PendingQuery): void {
    return settleUnansweredQuery(this, msg, pending);
  }

  async subscribe(topic: string): Promise<() => void> {
    if (this.subscribedTopics.has(topic)) {
      return () => {};
    }
    this.subscribedTopics.add(topic);
    if (!this.running) {
      return () => {
        this.subscribedTopics.delete(topic);
      };
    }
    const unsub = await this.bus.subscribe(
      topic,
      this.handleMessage.bind(this),
    );
    this.unsubs.push(unsub);
    return () => {
      unsub();
      this.subscribedTopics.delete(topic);
    };
  }

  /**
   * Observes agent-level events — see `AgentEventMap` for the full list, and
   * `agent.goals`/`agent.beliefs` for the goal queue's and the belief base's
   * own events. The handler is typed per event, so the payload needs no cast.
   *
   * Acks deliberately produce no belief, goal or intention: they report a fact
   * the agent already has (it asked, and the responder owns the goal queue), and
   * the belief base is for what the agent holds about the world, not a log of
   * its own protocol traffic. Correlating ids to threads is the caller's job.
   *
   * Handlers run synchronously, so they must not block. Goal events arrive
   * whether or not the agent is running, and everything here covers only this
   * agent's own work — a bus-wide view of the run is something the user builds
   * from these events, mapping them onto their own channel or telemetry.
   *
   * Returns an unsubscribe function.
   *
   * @example
   * ```ts
   * agent.on("intention:failed", ({ intention, reason }) => {
   *   console.error(`${intention.goal.name}: ${reason}`);
   * });
   * ```
   */
  on<E extends AgentEvent>(
    event: E,
    handler: AgentEventHandler<E>,
  ): () => void {
    this.emitter.on(event, handler);
    return () => {
      this.emitter.off(event, handler);
    };
  }

  /** @internal */
  onGoalAdded(goal: Goal): void {
    return onGoalAdded(this, goal);
  }

  /** @internal */
  onGoalStatusChanged(goal: Goal): void {
    return onGoalStatusChanged(this, goal);
  }

  /** @internal */
  onGoalRemoved(goal: Goal): void {
    return onGoalRemoved(this, goal);
  }

  /** @internal */
  abandonRemovedGoal(goal: Goal): Promise<void> {
    return abandonRemovedGoal(this, goal);
  }

  /** @internal */
  failOrphanedIntention(intention: Intention): Promise<void> {
    return failOrphanedIntention(this, intention);
  }

  /** @internal */
  onIntentionRemoved(intention: Intention): void {
    return onIntentionRemoved(this, intention);
  }

  /** @internal */
  onGoalRejected(goal: Goal): void {
    return onGoalRejected(this, goal);
  }

  /** @internal */
  reportRejections(): Promise<void> {
    return reportRejections(this);
  }

  /** @internal */
  sendRefusalReply(goal: Goal, to: string, reason: string): Promise<void> {
    return sendRefusalReply(this, goal, to, reason);
  }

  /** @internal */
  sendNotUnderstood(msg: Message, reason: string, details?: unknown): void {
    return sendNotUnderstood(this, msg, reason, details);
  }

  /** @internal */
  sendMessage(
    agentId: string,
    message: Message,
    options: SendOptions = {},
  ): Promise<Message> {
    return sendMessage(this, agentId, message, options);
  }

  /** @internal */
  sendOwn(
    to: string,
    message: Message,
    reason: string,
  ): Promise<Message | undefined> {
    return sendOwn(this, to, message, reason);
  }

  /** @internal */
  sendMessageTo(
    receivers: string | string[],
    message: Message,
    options: { replyBy?: null } = {},
  ): Promise<Message[]> {
    return sendMessageTo(this, receivers, message, options);
  }

  /** @internal */
  awaitReply(peer: string, directive: Message, replyBy: string): void {
    return awaitReply(this, peer, directive, replyBy);
  }

  /** @internal */
  publishMessage<T>(topic: string, message: Message<T>): Promise<Message<T>> {
    return publishMessage(this, topic, message);
  }

  /** @internal */
  handleMessage(msg: Message): void {
    return handleMessage(this, msg);
  }

  /** @internal */
  perceive(): InboxEntry[] {
    return perceive(this);
  }

  /** @internal */
  reviseBeliefs(percepts: InboxEntry[]): Promise<void> {
    return reviseBeliefs(this, percepts);
  }

  /**
   * Runs the directive middleware chain, then decides on the directive.
   *
   * The chain runs first and unwrapped: it is the hook that can observe, rewrite
   * or veto a request or query before anything parses it or consults
   * the plan check and the goal bound. A chain that reaches the end triggers
   * `admitDirective` for a request and `answerQuery` for a query; a
   * chain that stops early, or throws, declines. A chain that deferred
   * (`res.defer()`) holds the directive for {@link admit} or {@link decline}.
   *
   * Split from `admitDirective` so the interruption point is one function
   * rather than interleaved with the admission rules, and so an override can
   * choose to re-enter admission itself.
   */
  protected considerDirective(msg: Message, priority: number): Promise<void> {
    return this.runDirectiveChain(msg, priority, 0);
  }

  /**
   * Runs the directive chain from the middleware at `from`: from the start
   * for a directive just received, or from just after the one that deferred
   * it when {@link admit} takes a held directive on. `id` is the held
   * directive's, kept if the rest of the chain defers it again.
   */
  private async runDirectiveChain(
    msg: Message,
    priority: number,
    from: number,
    id?: string,
  ): Promise<void> {
    const middleware = this.config.directiveMiddleware;
    const index = { at: from };
    let decided = false;
    // Set by `res.defer()`: the directive is answered later, by `admit` or
    // `decline`, not by the end of this chain.
    let deferred = false;

    // What the chain decided the answer should be. Kept here rather than
    // returned from `refuse`, because a handler declining through `res` has not
    // necessarily stopped the chain — it may go on to `next`, and later
    // handlers still run and still get a say.
    let answer:
      | { verdict: RefusalVerdict; reason?: string; details?: unknown }
      | undefined;

    const res: DirectiveResponse = {
      refuse: (verdict, reason, details) => {
        // First decline wins: the handler closest to the request has the most
        // specific view of it, and a later handler should not overwrite an
        // explanation that was already given.
        if (answer) {
          return;
        }
        answer = withDetails(
          {
            verdict: verdict ?? "middleware",
            ...(reason !== undefined ? { reason } : {}),
          },
          details,
        );
      },
      defer: () => {
        deferred = true;
      },
    };

    // Held until `admit` resumes the chain at the middleware after the one
    // that deferred, or `decline` refuses it. Nothing goes on the wire: FIPA
    // lets the receiver of a directive take its time over `agree` or `refuse`,
    // bounded by the directive's `reply-by` (see `expireDeferred`).
    const hold = (): void => {
      const held: DeferredDirective = {
        agentId: this.id,
        id: id ?? randomUUID(),
        message: msg,
      };
      this.deferredDirectives.set(held.id, {
        ...held,
        priority,
        resumeAt: index.at,
      });
      this.emitter.emit("directive:deferred", held);
    };

    const decide = async (): Promise<void> => {
      if (index.at >= middleware.length) {
        decided = true;
        // `res.refuse` outranks reaching the decision. Calling `next` after
        // declining is a no-op rather than an error, so a handler that declines
        // and then falls through does not accidentally admit the work.
        if (answer) {
          const { verdict, ...options } = answer;
          this.declineDirective(msg, verdict, options);
          return;
        }
        // Deferring outranks agreeing, the same way: a handler that defers
        // and then calls `next` still leaves the decision to `admit`.
        if (deferred) {
          hold();
          return;
        }

        // After the middleware has had a chance to repair the content, check
        // that it now satisfies the schema. A directive whose content is still
        // malformed cannot be understood, so answer `not-understood` rather than
        // dropping it silently. The middleware can still repair a missing goal
        // name, but if it cannot the sender is told.
        if (
          !validateContent(msg.performative, msg.content) &&
          msg.sender &&
          msg.sender !== this.id
        ) {
          this.sendNotUnderstood(
            msg,
            schemaViolationReason(msg.performative, msg.content),
            { issues: schemaViolationIssues(msg.performative, msg.content) },
          );
          return;
        }

        if (isQueryDirective(msg.performative)) {
          // A query is answered, not worked: the chain has said who may ask, and
          // the answer is the evaluation of the named proposition or expression
          // that alone follows. No goal exists, so nothing is agreed, queued or
          // refused beyond the chain's own say-so.
          this.answerQuery(msg);
          return;
        }

        if (isStandingDirective(msg.performative)) {
          // Agreed to here and watched every tick from now on; see
          // `evaluateStanding`.
          this.admitStanding(msg);
          return;
        }

        if (isCallForProposals(msg.performative)) {
          // A `cfp` is bid on, not worked: the plan's `bid` expression is
          // evaluated and answered with a `propose` or a `refuse`. No goal is
          // created until an `accept-proposal` names the bid.
          this.answerCfp(msg);
          return;
        }

        if (msg.performative === "propose") {
          // A `propose` that answers no call is decided as a goal, by a plan
          // marked `on: "propose"`; its outcome is the answer.
          this.admitProposal(msg, priority);
          return;
        }

        this.admitDirective(msg, priority);
        return;
      }
      const current = middleware[index.at++];
      await current(msg, res, decide);
    };

    try {
      await decide();
    } catch (error) {
      // A chain that threw has not established that the rest of it should be
      // trusted, so the work is not taken on and the rest is not run. Caught
      // rather than rethrown: one bad middleware should not end the tick, and
      // the sender is owed an answer either way.
      this.declineDirective(msg, "middleware", {
        reason: `middleware threw: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    // The decision itself answers — an `agree`, a refusal from `res`, or a
    // refusal from the admission rules — so nothing is sent here when the chain
    // ran all the way through. Answering again would put two replies on the wire
    // for one request.
    if (!decided) {
      if (answer) {
        // Declined through `res`, but the chain ended before the terminal step
        // that would have sent it. The same answer goes out now.
        const { verdict, ...options } = answer;
        this.declineDirective(msg, verdict, options);
        return;
      }

      if (deferred) {
        hold();
        return;
      }

      // The chain returned without reaching the decision, which is the
      // documented way to cancel. Declining rather than returning quietly is the
      // point: `request` compels a hearer effect, so the sender must be told
      // something. Silence would be indistinguishable from not having received
      // the request at all. No verdict is available, because a handler that just
      // stops said nothing about why — but the reason text still is, and it is
      // what separates a deliberate cancel from a chain that fell off the end.
      this.declineDirective(msg, "middleware", {
        reason: "cancelled by middleware",
      });
    }
  }

  /** @internal */
  admitDirective(msg: Message, priority: number): void {
    return admitDirective(this, msg, priority);
  }

  /** @internal */
  answerQuery(msg: Message): void {
    return answerQuery(this, msg);
  }

  /** @internal */
  answerCfp(msg: Message): void {
    return answerCfp(this, msg);
  }

  /** @internal */
  admitProposal(msg: Message, priority: number): void {
    return admitProposal(this, msg, priority);
  }

  /** @internal */
  settleSentProposal(msg: Message): boolean {
    return settleSentProposal(this, msg);
  }

  /** @internal */
  expireSentProposals(): void {
    return expireSentProposals(this);
  }

  /** @internal */
  expireDecisions(): Promise<void> {
    return expireDecisions(this);
  }

  /** @internal */
  abandonProposals(intention: Intention, reason: string): Promise<void> {
    return abandonProposals(this, intention, reason);
  }

  /** @internal */
  handleAcceptProposal(msg: Message): Promise<void> {
    return handleAcceptProposal(this, msg);
  }

  /** @internal */
  handleRejectProposal(msg: Message): void {
    return handleRejectProposal(this, msg);
  }

  /** @internal */
  expireProposals(): void {
    return expireProposals(this);
  }

  /** @internal */
  pendingProposalFor(msg: Message): PendingProposal | undefined {
    return pendingProposalFor(this, msg);
  }

  /** @internal */
  receiveProposal(msg: Message): Promise<void> {
    return receiveProposal(this, msg);
  }

  /** @internal */
  fileCallRefusal(msg: Message): boolean {
    return fileCallRefusal(this, msg);
  }

  /** @internal */
  closeCalls(): void {
    return closeCalls(this);
  }

  /** @internal */
  admitStanding(msg: Message): void {
    return admitStanding(this, msg);
  }

  /** @internal */
  evaluateStanding(): void {
    return evaluateStanding(this);
  }

  /** @internal */
  evaluateGoalConditions(): Promise<void> {
    return evaluateGoalConditions(this);
  }

  /** @internal */
  applyStandingOutcome(
    commitment: StandingCommitment,
    outcome: { value: unknown } | { error: unknown },
  ): Promise<void> {
    return applyStandingOutcome(this, commitment, outcome);
  }

  /** @internal */
  tryFire(commitment: StandingCommitment): void {
    return tryFire(this, commitment);
  }

  /** @internal */
  retryPendingFires(): void {
    return retryPendingFires(this);
  }

  /** @internal */
  fireStanding(commitment: StandingCommitment, goalId: string): void {
    return fireStanding(this, commitment, goalId);
  }

  /** @internal */
  sendStandingReply(
    commitment: StandingCommitment,
    performative: "inform" | "failure",
    content: Record<string, unknown>,
  ): Promise<void> {
    return sendStandingReply(this, commitment, performative, content);
  }

  /** @internal */
  handleCancel(msg: Message): Promise<void> {
    return handleCancel(this, msg);
  }

  /** @internal */
  cancelRequest(msg: Message, rootGoalId: string): Promise<void> {
    return cancelRequest(this, msg, rootGoalId);
  }

  /** @internal */
  withdraw(
    goalId: string,
    by: string,
    settle: (outcome: Withdrawal) => Promise<void>,
  ): Promise<void> {
    return withdraw(this, goalId, by, settle);
  }

  /** @internal */
  isWithin(goal: Goal, ancestorId: string): boolean {
    return isWithin(this, goal, ancestorId);
  }

  /** @internal */
  processQueuedCancels(): Promise<void> {
    return processQueuedCancels(this);
  }

  /** @internal */
  replyToCancel(
    msg: Message,
    performative: "inform" | "failure",
    content: Record<string, unknown>,
  ): Promise<void> {
    return replyToCancel(this, msg, performative, content);
  }

  /**
   * Handles a directive this agent cannot act on: {@link isUnsupportedDirective}
   * compels the hearer, but is not one of the performatives whose receiver takes
   * on work, so there is nothing to schedule and nothing to agree to.
   *
   * Declines with `reason: "unsupported"` by default. FIPA grants the hearer of
   * a directive the right to refuse, and refusing is the honest answer here: the
   * performative is not one this library knows how to represent, so admitting the
   * goal would mean quietly doing something the sender did not ask for.
   *
   * The refusal is about the work, not the sender — a {@link DirectiveMiddleware}
   * chain that would have declined the message anyway does not get to change the
   * reason, and does not get to be consulted first.
   *
   * Async because a subclass that hands the performative to ordinary admission
   * calls {@link considerDirective}, which is itself a chain, and that has to be
   * awaited before the tick considers the message done.
   *
   * Split out from {@link considerDirective} so a subclass that *can* honour the
   * performative overrides only this and inherits the rest of admission: the
   * plan check, the queue bound and the `agree`. An override that
   * decides the work is wanted calls {@link considerDirective} once, which runs
   * the ordinary path for it. The assertion half is ingested upstream either
   * way, so admitting the work does not also cost the sender its belief update.
   */
  protected handleUnsupportedDirective(msg: Message): Promise<void> {
    this.declineDirective(msg, "unsupported", {
      reason: `this agent does not implement "${msg.performative}"`,
    });
    return Promise.resolve();
  }

  /**
   * Declines a directive this agent will not act on, with a reason of its own.
   *
   * Reports it locally on `goal:refused` and queues the `refuse` the sender
   * will receive, so the refusal is visible to a monitor watching the agent's
   * own event stream as well as to the sender. Protected rather than private so
   * an override of {@link handleUnsupportedDirective} can answer in the same
   * shape as everything else — one event, one wire message, the same
   * `RefusalVerdict` vocabulary — instead of sending a bare `refuse`.
   *
   * `details`, when given, go out with the `reason` for the sender's program
   * to read; see {@link DirectiveResponse.refuse}. `send: false` reports
   * without answering, for a decline another path has already taken
   * responsibility for answering.
   */
  protected declineDirective(
    msg: Message,
    verdict: RefusalVerdict,
    options: { reason?: string; details?: unknown; send?: boolean } = {},
  ): void {
    if (!isRecord(msg.content)) {
      return;
    }

    // A query or a subscription creates no goal, so its refusal names the
    // proposition or expression that was asked for instead. A `goal` of ""
    // would tell the sender a refusal arrived, but not what it declined.
    const query =
      (isQueryDirective(msg.performative) ||
        msg.performative === "subscribe") &&
      typeof msg.content.name === "string"
        ? msg.content.name
        : undefined;
    const goalName =
      query === undefined ? ((msg.content.goal as string) ?? "") : "";
    const refusal: GoalRefusal = {
      agentId: this.id,
      goal: goalName,
      ...(query !== undefined ? { query } : {}),
      verdict,
      ...(options.reason ? { reason: options.reason } : {}),
      ...withDetails({}, options.details),
      ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
      ...(msg.replyWith ? { inReplyTo: msg.replyWith } : {}),
    };

    this.emitter.emit("goal:refused", refusal);

    // Answering ourselves would be noise: a subscribed agent receives its own
    // publishes, and it was never going to wait on its own agreement.
    const to = replyAddress(msg);
    if (
      options.send === false ||
      !msg.sender ||
      msg.sender === this.id ||
      !to ||
      to === this.id
    ) {
      return;
    }

    this.pendingRefusals.push({
      to,
      ...(msg.performative === "propose"
        ? { performative: "reject-proposal" as const }
        : {}),
      goal: goalName,
      ...(query !== undefined ? { query } : {}),
      verdict,
      ...(options.reason ? { reason: options.reason } : {}),
      ...withDetails({}, options.details),
      ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
      ...(msg.replyWith ? { inReplyTo: msg.replyWith } : {}),
    });
  }

  /** @internal */
  ingestAssertion(
    msg: Message,
    store?: () => { keys: string[]; status: BeliefStatus },
  ): Promise<boolean> {
    return ingestAssertion(this, msg, store);
  }

  /** @internal */
  handleAgreement(msg: Message): void {
    return handleAgreement(this, msg);
  }

  /** @internal */
  handleRefusalMessage(msg: Message): Promise<void> {
    return handleRefusalMessage(this, msg);
  }

  /** @internal */
  pendingCancelFor(msg: Message): PendingCancel | undefined {
    return pendingCancelFor(this, msg);
  }

  /** @internal */
  settleCancelReply(msg: Message, pending: PendingCancel): Promise<void> {
    return settleCancelReply(this, msg, pending);
  }

  /** @internal */
  sentRequestFor(msg: Message): SentRequest | undefined {
    return sentRequestFor(this, msg);
  }

  /** @internal */
  settleRequestInform(msg: Message, sent: SentRequest): Promise<void> {
    return settleRequestInform(this, msg, sent);
  }

  /** @internal */
  handleFailureMessage(msg: Message): Promise<void> {
    return handleFailureMessage(this, msg);
  }

  /** @internal */
  handleNotUnderstoodMessage(msg: Message): Promise<void> {
    return handleNotUnderstoodMessage(this, msg);
  }

  /** @internal */
  goalFromMessage(
    msg: Message,
    priority: number,
    options: { content?: unknown; agree?: boolean; when?: string } = {},
  ): DirectiveOutcome | undefined {
    return goalFromMessage(this, msg, priority, options);
  }

  /** @internal */
  flushDirectiveAnswers(): Promise<void> {
    return flushDirectiveAnswers(this);
  }

  /** @internal */
  queueOutcome(goal: Goal): void {
    return queueOutcome(this, goal);
  }

  /** @internal */
  flushTerminalAnswers(): Promise<void> {
    return flushTerminalAnswers(this);
  }

  /**
   * Drops everything that finished this cycle. Nothing is ever evicted: a goal
   * or intention leaves only once it has reached a terminal status, so the queue
   * and the stack stay bounded by the work in flight rather than by the number
   * of jobs the agent has ever run.
   */
  private collectFinished(): void {
    this.goals.flush();
    this.intentions.flush();
  }

  /**
   * Reconsiders the agent's desires — the goals it pursues of its own accord —
   * and generates a goal for each item one is asking about that is due to
   * fire. The deliberation step that turns a standing preference into work:
   * after it, a generated goal is an ordinary pending goal, selected and
   * planned like any other.
   *
   * Each desire is asked what it wants against the current beliefs, by calling
   * its `intend`. Its answer is one goal, which is one item, or several — one
   * per item, told apart by `key` — and each item is fed to its own
   * trigger, the firing rule a standing `request-whenever` follows. An
   * item missing from the answer has stopped asking. An `intend` that throws
   * is reported on `desire:error` and not observed at all, so it neither fires
   * the desire nor makes it stop asking. An item that stops asking under
   * `onRetract: "withdraw"` has its goal in flight withdrawn.
   *
   * The items that are due are then fired in order of the priority they ask
   * for, highest first, while the goal queue has room. At the bound an item
   * waits rather than generating a goal the queue would only reject, and fires
   * once there is room. A goal no plan declares is not generated: the desire is
   * reported on `desire:error` instead, since a goal no plan serves would only
   * fail. Neither is an item whose key an earlier item of the same answer
   * already has.
   */
  private async reconsiderDesires(): Promise<void> {
    const asking: Array<{
      desire: Desire;
      state: DesireState;
      item: string;
      wanted: DesiredGoal;
    }> = [];

    for (const desire of this.desires.all()) {
      const state = this.desireState(desire);
      let answer: DesiredGoal | readonly DesiredGoal[] | undefined;
      try {
        answer = desire.intend(this.beliefs);
      } catch (error) {
        this.reportDesireProblems(desire, state, [
          `intend threw: ${error instanceof Error ? error.message : String(error)}`,
        ]);
        continue;
      }

      const problems: string[] = [];
      const items = new Map<string, DesiredGoal>();
      if (isDesiredGoalList(answer)) {
        for (const wanted of answer) {
          const item = desireItem(wanted);
          if (items.has(item)) {
            problems.push(
              wanted.key !== undefined
                ? `asked twice for key "${wanted.key}"`
                : `asked twice for "${wanted.goal}" with the same data; give each item a \`key\``,
            );
            continue;
          }
          items.set(item, wanted);
        }
      } else if (answer !== undefined) {
        items.set(SINGLE_DESIRE_ITEM, answer);
      }

      const options = desireTrigger(desire);
      for (const [item, wanted] of items) {
        const seen = state.items.get(item) ?? INITIAL_TRIGGER_STATE;
        putTrigger(state, item, observeTrigger(seen, options, true).state);
        if (!this.planLibrary.declares(wanted.goal)) {
          problems.push(`no plan serves "${wanted.goal}"`);
          continue;
        }
        asking.push({ desire, state, item, wanted });
      }

      // An item missing from the answer has stopped asking. Its trigger is
      // dropped once nothing about it is left to remember, so a desire fanning
      // out over a changing set keeps no trigger for every item it ever saw.
      for (const [item, seen] of [...state.items]) {
        if (items.has(item)) continue;
        const observed = observeTrigger(seen, options, false);
        const settled = settleTrigger(observed.state, options);
        putTrigger(state, item, settled);
        if (observed.change.fell && desire.onRetract === "withdraw") {
          await this.retractDesire(desire, settled.inFlight);
        }
        if (triggerIdle(settled)) state.items.delete(item);
      }

      this.reportDesireProblems(desire, state, problems);
    }

    // Stable, so items asking at the same priority keep registration order,
    // and one desire's items the order it gave them in.
    asking.sort((a, b) => (b.wanted.priority ?? 5) - (a.wanted.priority ?? 5));
    for (const { desire, state, item, wanted } of asking) {
      const options = desireTrigger(desire);
      const seen = settleTrigger(state.items.get(item)!, options);
      putTrigger(
        state,
        item,
        triggerReady(seen, options, this.goals)
          ? fireTrigger(seen, options, this.fireDesire(desire, wanted))
          : seen,
      );
    }
  }

  /** A desire's firing state, created the first time it is reconsidered. */
  private desireState(desire: Desire): DesireState {
    let state = this.desireStates.get(desire.name);
    if (!state) {
      const items = new KeptMap<TriggerState>(
        () => this.store,
        desireKind(desire.name),
        encodeTrigger,
      );
      restoreDesire(this, items);
      state = { items, problems: new Set() };
      this.desireStates.set(desire.name, state);
    }
    return state;
  }

  /**
   * Reports what keeps a desire from being acted on, on `desire:error` — each
   * problem once, not every cycle it persists. A problem missing from
   * `problems` has cleared, and is reported again should it recur.
   */
  private reportDesireProblems(
    desire: Desire,
    state: DesireState,
    problems: readonly string[],
  ): void {
    for (const reason of problems) {
      if (!state.problems.has(reason)) {
        this.emitter.emit("desire:error", { desire, reason });
      }
    }
    state.problems = new Set(problems);
  }

  /**
   * Withdraws the goal a desire has in flight, now that it has stopped asking
   * for it, and reports how that went on `desire:retracted`. Withdrawn by the
   * agent itself, under the rules a requester's `cancel` follows.
   */
  private async retractDesire(
    desire: Desire,
    goal: Goal | undefined,
  ): Promise<void> {
    if (!goal) return;
    await this.withdraw(goal.id, this.id, async (outcome) => {
      this.emitter.emit("desire:retracted", {
        desire,
        goal,
        withdrawn: outcome.withdrawn,
        ...(!outcome.withdrawn ? { reason: outcome.reason } : {}),
      });
      if (!outcome.withdrawn) {
        this.reportRefusedRetraction(desire, goal, outcome.reason);
      }
    });
  }

  /**
   * Reports a goal a desire stopped asking for that could not be withdrawn,
   * once, on `desire:error` — or on the console when nobody listens, as
   * `cycle:failed` is: work the desire no longer wants is running on, and
   * `desire:retracted` alone is easy to miss.
   */
  private reportRefusedRetraction(
    desire: Desire,
    goal: Goal,
    why: string,
  ): void {
    const reason = `could not withdraw "${goal.name}" (${goal.id}): ${why}`;
    if (this.emitter.listenerCount("desire:error") === 0) {
      console.warn(`[${this.id}] Desire "${desire.name}" ${reason}`);
      return;
    }
    this.emitter.emit("desire:error", { desire, reason });
  }

  /**
   * Generates the goal a desire asks for and reports it on `desire:triggered`.
   * Called only once the desire is known to be due and the queue to have
   * room. The goal carries the desire's name, and no `source` unless the
   * desire names a conversation, in which case the agent is its sender: either
   * way the agent owes no reply for it — from here it is an ordinary pending
   * goal.
   */
  private fireDesire(desire: Desire, wanted: DesiredGoal): Goal | undefined {
    const goalId = `goal-${randomUUID()}`;
    this.goals.add({
      id: goalId,
      name: wanted.goal,
      priority: wanted.priority ?? 5,
      status: "pending",
      ...(wanted.data !== undefined ? { data: wanted.data } : {}),
      ...(wanted.dependsOn ? { dependsOn: [...wanted.dependsOn] } : {}),
      ...(wanted.when !== undefined ? { when: wanted.when } : {}),
      desire: desire.name,
      ...(wanted.key !== undefined ? { key: wanted.key } : {}),
      // A conversation the desire acts in. The agent is the source's sender,
      // so the goal is still answered to nobody.
      ...(wanted.conversationId !== undefined
        ? {
            source: { sender: this.id, conversationId: wanted.conversationId },
          }
        : {}),
    });

    const goal = this.goals.get(goalId);
    if (goal) {
      this.emitter.emit("desire:triggered", { desire, goal });
    }
    return goal;
  }

  /**
   * Promotes the highest-priority eligible pending goal to active.
   *
   * Only this. Work starts because a goal says it should: a plan that ran with
   * no goal behind it could not say what it was for, could not be correlated
   * with the request that occasioned it, and could not be declined.
   */
  private deliberate(): void {
    // A goal waiting on a `when` is eligible once its last evaluation held.
    const nextGoal = this.goals.selectNext(
      (goal) => this.goalConditions.get(goal.id)?.holds === true,
    );
    if (nextGoal) {
      this.goals.setStatus(nextGoal.id, "active");
    }
  }

  private async meansEndsReasoning(): Promise<void> {
    const activeGoals = this.goals.getByStatus("active");
    const activeIntentions = this.intentions.getActive();

    if (activeGoals.length === 0) {
      return;
    }

    // A waiting intention does nothing until its work settles, which may take
    // days when it waits for a person, so it holds no running slot. Waiting
    // ones are bounded on their own, and only when the agent asks.
    if (
      this.intentions.countRunnable() >= this.config.maxConcurrentIntentions ||
      this.intentions.countByStatus("waiting") >=
        this.config.maxWaitingIntentions
    ) {
      return;
    }

    const activeGoalIds = new Set(activeIntentions.map((i) => i.goal.id));
    // Only goals that actually declare dependencies need the achieved set, so an
    // agent whose goals have no `dependsOn` never pays for building it. Read
    // from the queue's record rather than its status index: an achieved
    // dependency is collected at the end of the cycle that finished it, so by
    // the time this runs it is no longer in `getByStatus("achieved")`.
    const needsAchieved = activeGoals.some((g) => g.dependsOn?.length);
    const achievedGoalIds = needsAchieved
      ? this.goals.achievedIds()
      : undefined;

    for (const goal of activeGoals) {
      if (activeGoalIds.has(goal.id)) {
        continue;
      }

      if (
        goal.dependsOn &&
        !goal.dependsOn.every((depId) => achievedGoalIds!.has(depId))
      ) {
        continue;
      }

      // A goal that reached the queue without passing through directive
      // admission: a sub-goal an action spawned, or one added directly. The
      // same no-plan answer applies, and it has to be given here as well or
      // these goals would be the ones that leak. A directive-admitted goal
      // never reaches this: admission already refused it if nothing served it.
      // Matched as the goal was raised: a decision on a proposal needs a plan
      // marked `on: "propose"`, and any other goal one that is not.
      if (!this.planLibrary.match(goal)) {
        this.declineGoal(goal, "no-plan", `no plan serves "${goal.name}"`);
        continue;
      }

      // The agent can do it, but no way of doing it fits what it believes now.
      // That is not a refusal — the request may have been agreed to already —
      // and not a reason to wait, which a context never is: the goal fails.
      const plan = this.selectPlan(goal);
      if (!plan) {
        await this.failUnplannedGoal(
          goal,
          `no applicable plan for "${goal.name}"`,
        );
        continue;
      }

      this.startIntention(this.newIntention(goal, plan));
    }
  }

  /**
   * The first plan that serves the goal, is applicable in the current
   * beliefs, and has not been tried for it yet — recorded as tried.
   *
   * An awarded job is first offered to the plan whose bid won it, if that
   * plan is applicable: its terms are the ones agreed. Should it fail, or its
   * context not hold, the goal falls to the other plans as any goal does.
   */
  private selectPlan(goal: Goal): Plan | undefined {
    let tried = this.triedPlans.get(goal.id);
    const candidates = this.planLibrary.applicable(this.beliefs, goal, tried);
    const awarded = this.awardedPlans.get(goal.id);
    this.awardedPlans.delete(goal.id);
    const plan =
      awarded && candidates.includes(awarded) ? awarded : candidates[0];
    if (plan) {
      if (!tried) {
        tried = new Set();
        this.triedPlans.set(goal.id, tried);
      }
      tried.add(plan);
    }
    return plan;
  }

  /** A new intention for `goal`, already `executing`: it starts at once. */
  private newIntention(goal: Goal, plan: Plan): Intention {
    return { ...createIntention(goal, plan), status: "executing" };
  }

  private startIntention(intention: Intention): void {
    this.intentions.push(intention);
    this.emitter.emit("intention:started", intention);
  }

  /**
   * Fails a goal no intention is working: every plan applicable to it has
   * been tried, or none was. Ends it exactly as a failed intention would.
   */
  /** @internal */
  async failUnplannedGoal(goal: Goal, reason: string): Promise<void> {
    const ending = await this.runGoalFailureHook(goal, { reason });
    this.goalEndings.set(goal.id, ending);
    this.goals.setStatus(goal.id, "failed");
    this.dropDependentGoals(goal.id);
    await this.failWaitingParents(goal, ending);
  }

  /**
   * Runs the failed plan's `onPlanFailure` hook, if it has one, and applies
   * what it returns. Returns the reason and details to fail with — the hook's,
   * where it gave them — and the error text if the hook threw, in which case
   * both are left as they were.
   */
  private async runPlanFailureHook(
    intention: Intention,
    failure: PlanFailure,
  ): Promise<GoalEnding & { error?: string }> {
    const unchanged = withDetails({ reason: failure.reason }, failure.details);
    const hook = intention.plan.onPlanFailure;
    if (!hook) {
      return unchanged;
    }
    try {
      const result = (await hook(intention, this.beliefs, failure)) ?? {};
      // Only what a hook may do: it reacts to the failure, it starts no work.
      await this.applyActionResult(
        {
          beliefUpdates: result.beliefUpdates,
          beliefRemovals: result.beliefRemovals,
          messages: result.messages,
        },
        intention,
      );
      return overrideEnding(unchanged, result);
    } catch (error) {
      return {
        ...unchanged,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Hands a goal whose plan just failed to the next applicable plan, if there
   * is one and the goal is still wanted, and reports the failed intention.
   * Returns whether it did.
   *
   * Not for work being withdrawn — a goal removed, or within a queued cancel —
   * which must stop rather than try another way.
   */
  private replan(
    failed: Intention,
    ending: GoalEnding,
    hookError: string | undefined,
  ): boolean {
    const goal = this.goals.get(failed.goal.id);
    if (
      !goal ||
      goal.status !== "active" ||
      this.queuedCancels.some((q) => this.isWithin(goal, q.goalId))
    ) {
      return false;
    }
    const plan = this.selectPlan(goal);
    if (!plan) {
      return false;
    }
    const intention = this.newIntention(goal, plan);
    this.emitter.emit("intention:failed", {
      intention: failed,
      ...ending,
      ...(hookError !== undefined ? { onPlanFailureError: hookError } : {}),
    } satisfies IntentionFailed);
    this.emitter.emit("goal:replanned", {
      goal,
      failed,
      ...ending,
      intention,
    } satisfies GoalReplanned);
    this.startIntention(intention);
    return true;
  }

  /** @internal */
  declineGoal(goal: Goal, verdict: RefusalVerdict, reason?: string): void {
    return declineGoal(this, goal, verdict, reason);
  }

  private async execute(): Promise<void> {
    // Only the intentions with an action to run: a waiting one is blocked on
    // its sub-goals, and a finished one has nothing left to advance. Skip
    // intentions whose action is already running so a stray tick does not
    // restart it while the first run is still in flight.
    const active = this.intentions
      .getRunnable()
      .filter((intention) => !this.actionsInFlight.has(intention.id));

    const results = await Promise.allSettled(
      active.map((intention) => this.executeIntention(intention)),
    );

    for (const result of results) {
      if (result.status === "rejected") {
        this.reportError("execute", result.reason);
      }
    }
  }

  private async executeIntention(intention: Intention): Promise<void> {
    // Work being withdrawn starts no further action.
    if (
      this.queuedCancels.some((q) => this.isWithin(intention.goal, q.goalId))
    ) {
      return;
    }
    // Nor does work whose goal was removed.
    if (!this.goals.get(intention.goal.id)) {
      await this.failOrphanedIntention(intention);
      return;
    }

    const action = intention.plan.body[intention.actionIndex];
    if (!action) {
      this.completeIntention(intention, intention.result ?? {});
      return;
    }

    let result: ActionResult | undefined;
    try {
      this.actionsInFlight.add(intention.id);
      try {
        result = await action.execute(intention, this.beliefs);
      } finally {
        this.actionsInFlight.delete(intention.id);
      }

      // A hand-off that cannot be honoured fails the intention instead, and
      // starts none of the work it came with, so nothing is left running for
      // a goal that is about to fail.
      const misplaced = result.continueWith
        ? this.misplacedContinuation(result)
        : undefined;
      if (misplaced && !result.failure) {
        result = {
          ...result,
          continueWith: undefined,
          delegations: undefined,
          calls: undefined,
          awards: undefined,
          proposals: undefined,
          failure: { reason: misplaced },
        };
      }

      // Every other effect the action reports is applied even when it also
      // reports a failure: partial progress is real progress, and dropping it
      // would lose the beliefs, sub-goals and messages the action did produce.
      const hasChildren = await this.applyActionResult(result, intention);

      // The goal was removed while the action ran: the action's result stands,
      // but nothing after it starts.
      if (!this.goals.get(intention.goal.id)) {
        await this.failOrphanedIntention(intention);
        return;
      }

      if (result.failure) {
        await this.failIntention(intention, result.failure.reason, {
          cause: "action",
          action: action.name,
          ...withDetails({}, result.failure.details),
        });
        return;
      }

      this.intentions.advance(intention.id);
      this.emitter.emit("intention:advanced", {
        intention,
        action,
        result,
      } satisfies IntentionAdvanced);

      // Waiting is decided before completion: work an action hands off is
      // part of the plan's outcome, even from its last action, so the plan is
      // not done until that work is. Once it settles, the intention resumes
      // with no action left and completes then.
      if (hasChildren) {
        this.intentions.update(intention.id, { result, status: "waiting" });
        this.emitter.emit("intention:waiting", {
          intention,
          children: [...intention.children],
          delegations: openDelegations(intention).map((d) => ({ ...d })),
        } satisfies IntentionWaiting);
        return;
      }

      if (result.continueWith) {
        this.continueGoal(intention, result, result.continueWith);
        return;
      }

      const nextAction = intention.plan.body[intention.actionIndex];
      if (!nextAction) {
        this.completeIntention(intention, result);
        return;
      }
    } catch (error) {
      // An action that reported a failure stays failed for the reason it
      // reported, even if applying its other results then threw.
      const reason =
        result?.failure?.reason ??
        (error instanceof Error ? error.message : String(error));
      await this.failIntention(intention, reason, {
        cause: "action",
        action: action.name,
        ...withDetails({}, result?.failure?.details),
        error,
      });
    }
  }

  /**
   * Completes an intention and its goal in that order, so a listener on
   * `intention:completed` already sees the goal as `achieved`.
   */
  private completeIntention(intention: Intention, result: ActionResult): void {
    this.intentions.complete(intention.id, result);
    this.goals.setStatus(intention.goal.id, "achieved");
    this.emitter.emit("intention:completed", intention);
  }

  /**
   * Why an action's `continueWith` cannot be honoured, if it cannot: a
   * hand-off replaces the goal and ends the plan, so it leaves nothing behind
   * for the intention to wait on.
   */
  private misplacedContinuation(result: ActionResult): string | undefined {
    const goal = result.continueWith!.goal;
    if (
      result.delegations?.length ||
      result.calls?.length ||
      result.awards?.length ||
      result.proposals?.length
    ) {
      return `continueWith "${goal}" cannot be combined with delegations, calls, awards or proposals`;
    }
    return undefined;
  }

  /**
   * Hands a goal on from the intention whose plan it ends — whatever actions
   * the plan had left are not run: the goal
   * keeps its id — and with it its parent, its requester, its place in any
   * `dependsOn` and in a cancel's tree — and goes back to `pending` under its
   * new name, to be planned afresh. The intention completes without
   * achieving it, so a chain of hand-offs holds one intention at a time.
   */
  private continueGoal(
    intention: Intention,
    result: ActionResult,
    next: NonNullable<ActionResult["continueWith"]>,
  ): void {
    this.intentions.complete(intention.id, result);
    const goal = this.goals.get(intention.goal.id) ?? intention.goal;
    const from = {
      name: goal.name,
      ...(goal.data !== undefined ? { data: goal.data } : {}),
    };
    goal.name = next.goal;
    goal.data = next.data;
    if (next.priority !== undefined) {
      goal.priority = next.priority;
    }
    // The condition it waited for was met when it was first selected; the
    // goal it is handed on as does not wait again.
    delete goal.when;
    this.goals.setStatus(goal.id, "pending");
    this.emitter.emit("goal:continued", {
      goal,
      from,
      intention,
    } satisfies GoalContinued);
    this.emitter.emit("intention:completed", intention);
  }

  /** @internal */
  async failIntention(
    intention: Intention,
    reason: string,
    detail: Omit<PlanFailure, "reason">,
  ): Promise<void> {
    const { error: hookError, ...ending } = await this.runPlanFailureHook(
      intention,
      { ...detail, reason },
    );
    reason = ending.reason;
    // The attempt is recorded as the hook left it: its details replace the
    // action's, or are cleared, just as its reason replaces the action's.
    const { details: _actionDetails, ...cause } = detail;
    const attempts = this.planAttempts.get(intention.goal.id) ?? [];
    attempts.push({
      plan: intention.plan,
      intentionId: intention.id,
      ...cause,
      ...ending,
    });
    this.planAttempts.set(intention.goal.id, attempts);
    this.intentions.fail(intention.id, reason, ending.details);
    await this.abandonDelegations(intention, reason);
    await this.abandonCalls(intention, reason);
    await this.abandonProposals(intention, reason);
    // A plan failing is not yet the goal failing: another applicable plan
    // may still achieve it. The goal fails once none is left.
    if (this.replan(intention, ending, hookError)) {
      return;
    }
    // The plan's reason and details stay on `intention:failed`; the goal's —
    // the `onGoalFailure` hook may have replaced them — are what everyone
    // else hears.
    const goalEnding = await this.runGoalFailureHook(
      intention.goal,
      ending,
      intention,
    );
    // Recorded before the transition, which is what will read it: the goal
    // carries no reason, and the requester is owed one with its `failure`.
    this.goalEndings.set(intention.goal.id, goalEnding);
    this.goals.setStatus(intention.goal.id, "failed");
    this.emitter.emit("intention:failed", {
      intention,
      ...ending,
      ...(hookError !== undefined ? { onPlanFailureError: hookError } : {}),
    } satisfies IntentionFailed);
    this.dropDependentGoals(intention.goal.id);
    await this.failWaitingParents(intention.goal, goalEnding);
  }

  /**
   * Runs the agent's `onGoalFailure` hook, if it has one, for a goal whose
   * work failed for good, and applies what it returns. Returns the reason and
   * details to fail the goal with: the hook's, where it gave them. A hook that
   * throws leaves both as they were, and its error is kept for `goal:failed`.
   *
   * `last` is the intention that ran the goal's last plan, which the hook's
   * messages are sent from; absent when no plan ran.
   */
  private async runGoalFailureHook(
    goal: Goal,
    ending: GoalEnding,
    last?: Intention,
  ): Promise<GoalEnding> {
    const hook = this.config.onGoalFailure;
    if (!hook) {
      return ending;
    }
    try {
      const result =
        (await hook(goal, this.beliefs, {
          ...ending,
          attempts: [...(this.planAttempts.get(goal.id) ?? [])],
        })) ?? {};
      // Only what a hook may do: it reacts to the failure, it starts no work.
      await this.applyActionResult(
        {
          beliefUpdates: result.beliefUpdates,
          beliefRemovals: result.beliefRemovals,
          messages: result.messages,
        },
        last ?? this.standInIntention(goal),
      );
      return overrideEnding(ending, result);
    } catch (error) {
      this.goalFailureHookErrors.set(
        goal.id,
        error instanceof Error ? error.message : String(error),
      );
      return ending;
    }
  }

  /**
   * An intention-shaped record for a goal no plan ran, so a goal-level hook's
   * messages are correlated with the goal's request like any plan's. It never
   * enters the stack, and takes no intention id from the counter.
   */
  private standInIntention(goal: Goal): Intention {
    return {
      id: `${goal.id}:unplanned`,
      goal,
      plan: { goal: goal.name, body: [] },
      actionIndex: 0,
      status: "failed",
      children: [],
      delegations: [],
      childFailures: [],
      calls: [],
      proposals: [],
    };
  }

  /**
   * A sub-goal that fails must not leave its parent waiting forever: the parent
   * either fails with it or resumes, so it always leaves `waiting`
   * and stops counting against `maxWaitingIntentions`. Failing parents cascade the same way, so the whole chain
   * of waiting ancestors unwinds up to the top-level goal.
   *
   * Takes the child goal rather than its intention, so a goal that was refused
   * at admission — which never had one — takes the same path.
   */
  /** @internal */
  async failWaitingParents(child: Goal, ending: GoalEnding): Promise<void> {
    if (!child.parentGoalId) {
      return;
    }

    const parents = this.intentions
      .getByGoal(child.parentGoalId)
      .filter((i) => i.status === "waiting" && i.children.includes(child.id));

    for (const parent of parents) {
      await this.settleDelegation(
        parent,
        this.localDelegation(parent, child),
        withDetails({ failed: ending.reason }, ending.details),
      );
    }
  }

  /** @internal */
  localDelegation(intention: Intention, child: Goal): Delegation {
    return localDelegation(this, intention, child);
  }

  /** @internal */
  settleDelegation(
    intention: Intention,
    delegation: Delegation,
    outcome: WorkOutcome,
  ): Promise<void> {
    return settleDelegation(this, intention, delegation, outcome);
  }

  /** @internal */
  reviewDelegations(
    intention: Intention,
    justFailed: Delegation | undefined,
  ): Promise<void> {
    return reviewDelegations(this, intention, justFailed);
  }

  /** @internal */
  failurePolicy(delegation: Delegation): "fail" | "continue" {
    return failurePolicy(this, delegation);
  }

  /** @internal */
  resumeIntention(intention: Intention): void {
    return resumeIntention(this, intention);
  }

  /** @internal */
  delegate(
    request: DelegationRequest & { receiver?: string },
    intention: Intention,
    addressees?: string[],
  ): Promise<Delegation> {
    return delegate(this, request, intention, addressees);
  }

  /** @internal */
  endSentRequest(exchange: string, outcome: WorkOutcome): Promise<void> {
    return endSentRequest(this, exchange, outcome);
  }

  /** @internal */
  expireDelegations(): Promise<void> {
    return expireDelegations(this);
  }

  /** @internal */
  abandonDelegations(
    intention: Intention,
    reason: string,
    options: { remoteOnly?: boolean } = {},
  ): Promise<void> {
    return abandonDelegations(this, intention, reason, options);
  }

  /** @internal */
  abandonCalls(intention: Intention, reason: string): Promise<void> {
    return abandonCalls(this, intention, reason);
  }

  /** @internal */
  withdrawSubGoal(delegation: Delegation): Promise<void> {
    return withdrawSubGoal(this, delegation);
  }

  /** @internal */
  cancelDelegation(
    delegation: Delegation,
    conversationId: string | undefined,
  ): Promise<void> {
    return cancelDelegation(this, delegation, conversationId);
  }

  /** @internal */
  async applyActionResult(
    result: ActionResult,
    intention: Intention,
  ): Promise<boolean> {
    // User-defined parameters are checked first too: a key that is not `X-`
    // would otherwise be written over a standard parameter, or dropped.
    checkUserDefinedParams(result);
    // A delegation to a set of receivers is one per receiver, and `waitFor`
    // counts each of them. Expanded first, so a set that is a mistake fails
    // the action before any of it takes effect.
    const delegations = result.delegations
      ? expandDelegations(this, result.delegations)
      : [];
    const proposals = result.proposals ? expandProposals(result.proposals) : [];

    if (result.result !== undefined) {
      this.goalResults.set(intention.goal.id, result.result);
    }

    if (result.beliefUpdates) {
      for (const { key, value } of result.beliefUpdates) {
        this.beliefs.set(key, value);
      }
    }

    if (result.beliefRemovals) {
      for (const key of result.beliefRemovals) {
        this.beliefs.remove(key);
      }
    }

    // Independent work: root goals with no parent and no source, which this
    // intention neither waits for nor answers for.
    if (result.spawn) {
      for (const goal of result.spawn) {
        this.goals.add({
          id: `goal-${randomUUID()}`,
          name: goal.name,
          priority: goal.priority,
          status: "pending",
          data: goal.data,
        });
      }
    }

    let hasChildren = false;

    // Calls for proposals: one `cfp` per invitee (or a published one). The
    // intention waits while any call is open; the next action awards the bids.
    if (result.calls && result.calls.length > 0) {
      for (const request of result.calls) {
        await openCall(this, request, intention);
      }
      hasChildren = true;
    }

    // Proposals: one `propose` each, answering no call. The intention waits
    // until every one is decided; the next action reads the decisions.
    if (proposals.length > 0) {
      for (const { request, addressees } of proposals) {
        await openProposal(this, request, intention, addressees);
      }
      hasChildren = true;
    }

    // This action's delegations and awards are one batch, which its `waitFor`
    // counts against: both are work the intention waits for.
    const batchFrom = intention.delegations.length;

    if (delegations.length > 0) {
      // Set before any is sent, so the batch is in place whatever settles
      // first; widened below if the action also awards.
      this.delegationBatches.set(intention.id, {
        from: batchFrom,
        needed: resolveWaitFor(result.waitFor, delegations.length),
      });
      const made: Delegation[] = [];
      for (const { request, addressees } of delegations) {
        made.push(await this.delegate(request, intention, addressees));
      }
      this.emitter.emit("intention:delegated", {
        intention,
        delegations: made.map((d) => ({ ...d })),
      } satisfies IntentionDelegated);
      hasChildren = true;
    }

    // Awards: each chosen bid becomes an agreed delegation, and every bid the
    // action did not choose is rejected. An action run after a call has closed
    // is the award step, so a failure or a bare `{}` also rejects them all —
    // no bidder is left holding a bid open for a call that is over.
    const settled =
      intention.calls.some((c) => c.status === "closed") ||
      result.awards !== undefined ||
      result.failure !== undefined;
    if (settled) {
      const awarded = await settleCallAwards(this, intention, result);
      if (awarded) {
        const batchSize = intention.delegations.length - batchFrom;
        this.delegationBatches.set(intention.id, {
          from: batchFrom,
          needed: resolveWaitFor(result.waitFor, batchSize),
        });
      }
      hasChildren = hasChildren || awarded;
    }

    if (result.messages) {
      const source = intention.goal.source;
      for (const msg of result.messages) {
        // `in-reply-to` names the earlier message *this* one answers (SC00061),
        // so it only means anything to the agent that sent that message — the
        // requester, whose `replyWith` is what `source` recorded. A third agent
        // or a topic subscriber never saw it, and inheriting it would have them
        // reading a reply to nothing. `conversationId` names the thread rather
        // than a message, so the decomposition stays in one conversation
        // wherever it speaks, and the fresh `replyWith` `sendMessage` and
        // `publishMessage` stamp keeps each leg distinguishable. An explicit
        // `inReplyTo` on the action's own message wins: the plan may be
        // answering something the goal's source knows nothing about.
        //
        // Only a point-to-point message can answer the requester: a topic
        // message is heard by every subscriber, whatever `receiver` it also
        // names. And only an act that is not itself a directive answers
        // anything — a `request` or `query-if` back to the requester opens a
        // new exchange rather than replying to the old one.
        const toRequester =
          msg.topic === undefined &&
          msg.receiver !== undefined &&
          source !== undefined &&
          addressedTo(msg.receiver, replyAddress(source));
        const answersRequester =
          toRequester && !hasHearerEffect(msg.performative);
        const inReplyTo =
          msg.inReplyTo ?? (answersRequester ? source?.inReplyTo : undefined);
        // A conversation the plan names wins over the goal's own.
        const conversationId = msg.conversationId ?? source?.conversationId;
        const correlation = {
          ...(conversationId ? { conversationId } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
        };

        // A plan may set its own `reply-by`, or opt out of the agent's default
        // with `null`, and may route the replies elsewhere with `reply-to`.
        const routing = {
          ...(typeof msg.replyBy === "string" ? { replyBy: msg.replyBy } : {}),
          ...(msg.replyTo !== undefined ? { replyTo: msg.replyTo } : {}),
        };

        if (msg.topic !== undefined) {
          const sent = await this.publishMessage(msg.topic, {
            performative: msg.performative,
            sender: this.id,
            topic: msg.topic,
            ...correlation,
            ...routing,
            ...userDefinedParameters(msg.params),
            content: msg.content,
            timestamp: Date.now(),
          });
          // A `cfp` sent this way is not waited on, but is tracked so its bids
          // correlate instead of being rejected as unsolicited.
          if (msg.performative === "cfp") {
            trackCallMessage(
              this,
              intention,
              sent,
              isRecord(msg.content) ? msg.content : {},
            );
          }
        } else if (msg.receiver !== undefined) {
          const recipients = asReceiverList(msg.receiver);
          // A set is fanned out: one message per receiver, one conversation,
          // one exchange each, every copy naming the whole set. A single
          // receiver sends exactly as before.
          const legs = await this.sendMessageTo(
            recipients,
            {
              performative: msg.performative,
              sender: this.id,
              receiver: recipients.length === 1 ? recipients[0] : recipients,
              ...correlation,
              ...routing,
              // Every copy of a fan-out carries them, as it does the set.
              ...userDefinedParameters(msg.params),
              content: msg.content,
              timestamp: Date.now(),
            },
            msg.replyBy === null ? { replyBy: null } : {},
          );
          // A `cfp` sent this way is not waited on, but is tracked so its bids
          // correlate instead of being rejected as unsolicited. A set is one
          // leg per receiver.
          // Legs come back in the order of `recipients`, so the leg's peer is
          // the one at its index, whatever set its `receiver` names.
          if (msg.performative === "cfp") {
            legs.forEach((sent, i) =>
              trackCallMessage(
                this,
                intention,
                sent,
                isRecord(msg.content) ? msg.content : {},
                recipients[i],
              ),
            );
          }
          if (answersRequester && inReplyTo === source?.inReplyTo) {
            this.recordPlanAnswer(
              intention.goal,
              msg.performative,
              msg.content,
            );
          }
        } else {
          throw new Error(
            "ActionResult message must specify a topic or a receiver",
          );
        }
      }
    }

    return hasChildren;
  }

  /**
   * Records that the plan has answered the exchange its goal was requested
   * under itself. Only called for a point-to-point message to the requester
   * whose `inReplyTo` names the request — a message answering something else
   * says nothing about this exchange.
   *
   * A `failure` is terminal and closes the exchange, so the automatic one does
   * not follow it. An `inform` is terminal only when it says so with
   * `done: true` in its content — the marker the automatic `inform` carries —
   * and then it stands in for the automatic one if the goal is achieved. Any
   * other `inform` is a note (progress, a partial result) and changes nothing:
   * the requester still gets `inform { done: true }` on success, so it always
   * has one reply it can close the request on. A plan that marks its result
   * done and then fails still owes the requester its `failure`. FIPA's request
   * protocol asks for exactly one terminal reply after `agree`, and which of
   * the plan's messages was terminal is only known once the goal ends.
   *
   * Keyed on the root goal: a sub-goal's messages inherit the same `source`,
   * so they answer the same request the root does.
   */
  private recordPlanAnswer(
    goal: Goal,
    performative: string,
    content: unknown,
  ): void {
    const rootId = goal.rootGoalId ?? goal.id;
    // A decision on a proposal is terminal either way: nothing follows it.
    if (
      performative === "failure" ||
      performative === "accept-proposal" ||
      performative === "reject-proposal"
    ) {
      this.openRequests.delete(rootId);
      return;
    }
    if (performative === "inform" && isDone(content)) {
      const open = this.openRequests.get(rootId);
      if (open && !open.informed) {
        this.openRequests.set(rootId, { ...open, informed: true });
      }
    }
  }

  /** @internal */
  dropDependentGoals(failedGoalId: string): void {
    for (const goal of this.goals.getUnfinished()) {
      if (goal.dependsOn?.includes(failedGoalId)) {
        // Recorded before the transition: a goal dropped this way never ran,
        // so nothing else can say why, and a requester that was agreed to is
        // owed that much with its `failure`.
        const ending = {
          reason: `dropped: dependency "${failedGoalId}" failed`,
        };
        this.goalEndings.set(goal.id, ending);
        this.goals.setStatus(goal.id, "dropped");
        // A parent waiting on it will not get it.
        if (goal.parentGoalId) {
          void this.failWaitingParents(goal, ending);
        }
      }
    }
  }

  /**
   * Releases the intentions waiting on a sub-goal that has just left the queue,
   * so a parent never waits on a goal that is gone. An achieved one settles
   * its delegation as done; one that left any other way — taken out with
   * `goals.remove()` before it finished — as failed. A sub-goal that failed or
   * was dropped has already settled by the time it is collected.
   *
   * Driven by collection rather than by a sweep over every waiting intention:
   * the sub-goal knows its parent, and the parent knows its own goal, so both
   * lookups are direct.
   */
  /** @internal */
  releaseWaitingParents(child: Goal): void {
    if (!child.parentGoalId) {
      return;
    }

    for (const intention of this.intentions.getByGoal(child.parentGoalId)) {
      if (
        intention.status !== "waiting" ||
        !intention.children.includes(child.id)
      ) {
        continue;
      }

      void this.settleDelegation(
        intention,
        this.localDelegation(intention, child),
        child.status === "achieved"
          ? { done: this.goalResults.get(child.id) }
          : { failed: "removed before it finished" },
      );
    }
  }
}

/**
 * Fails the action when any of its messages, delegations, calls or proposals
 * names a `params` key that is not a FIPA user-defined (`X-`) parameter, so a
 * plan cannot set a standard parameter through it and a misspelt one is not
 * silently lost.
 */
function checkUserDefinedParams(result: ActionResult): void {
  const check = (params: unknown, what: string): void => {
    if (params === undefined) return;
    if (
      typeof params !== "object" ||
      params === null ||
      Array.isArray(params)
    ) {
      throw new Error(`${what}: params must be an object`);
    }
    for (const key of Object.keys(params)) {
      if (!isUserDefinedParameter(key)) {
        throw new Error(
          `${what}: params key "${key}" is not a user-defined (X-) parameter`,
        );
      }
    }
  };
  for (const m of result.messages ?? []) {
    check(m.params, `message "${m.performative}"`);
  }
  for (const d of result.delegations ?? []) {
    check(d.params, `delegation of "${d.goal}"`);
  }
  for (const c of result.calls ?? []) {
    check(c.params, `call for "${c.goal}"`);
  }
  for (const p of result.proposals ?? []) {
    check(p.params, `proposal of "${p.goal}"`);
  }
}
