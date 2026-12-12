import { timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { kindsOf, otherWorktrees, preflight, prepareHomes, type Probe, realProbe } from '../agents/launch';
import { ConfigError, flowConfig, loadProject } from '../config/project';
import { agentFileDrift, driftError } from '../engine/agent-files';
import { budgetView } from '../engine/budget';
import { chosenFlow } from '../engine/commands';
import { takeOver } from '../engine/control';
import type { Core } from '../engine/core';
import { EngineError } from '../engine/errors';
import { evidenceText } from '../engine/evidence';
import { removeRule } from '../engine/grants';
import { ruleApplies } from '../policy/run-policy';
import { ownDir, readKept, resultFile } from '../engine/folder';
import { keptRounds, roundsDiff } from '../engine/kept';
import { clearHold, limitsView } from '../engine/limits';
import { onboardOffers, onboardTicket } from '../engine/onboard';
import { present } from '../engine/ownership';
import { seatPane } from '../engine/seats';
import { type DriftInput, driftPlan, startDrift } from '../engine/drift';
import { type LoopInput, LOOP_ROUNDS, loopPlan, startLoop } from '../engine/oneoff';
import { openReview, prepareReview } from '../engine/prreview';
import { accept, setAuto } from '../engine/proposals';
import { notesDraft } from '../engine/reject-notes';
import type { Engine } from '../engine/engine';
import { runTrees, treeNow } from '../engine/stage-diff';
import { shownProof } from '../engine/stage-panel';
import { boardView, inboxRows, otherFlow, stats } from '../engine/views';
import { orderedWorktrees, rootPane } from '../engine/worktrees';
import { type HerdrDriver, HerdrError } from '../herdr/driver';
import { stateDir } from '../paths';
import { parsePrUrl } from '../pr/driver';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { ProjectConfig, StageRun, Ticket } from '../types';
import { MAX_LINE, PROTOCOL, type Request, type Response } from './protocol';
import { vaultWarnings } from '../engine/remember';

/** `probe`: what the preflight asks of this machine; the installed programs when left out. */
export interface ServerDeps { engine: Engine; repo: Repo; herdr: HerdrDriver; key: string; onStop?: () => void; probe?: Probe }

const DROVER_ROOT = resolve(import.meta.dir, '../..'); // this checkout of drover, where herdr-plugin.toml is
const PLUGIN_ID = 'drover'; // the manifest's `id`
const DIFF_PLUGINS = ['herdr-reviewr', 'herdr-annotate']; // herdr plugins that show a diff, by plugin id or name (spec section 17)
const TREE_ID = /^[0-9a-f]{40,64}$/; // a git object id (sha1 or sha256)

/**
 * The one command typed into a diff pane, or null unless both trees are plain object ids. Tree against
 * tree, so files the stage created show and files untracked at its base are not taken as deleted; no
 * external diff or textconv driver runs, whatever the repository's config and the worktree's
 * `.gitattributes` name; `cat -v` makes any control character a file holds visible instead of acting on the human's terminal.
 */
export const diffCommand = (base: string, end: string): string | null =>
  (TREE_ID.test(base) && TREE_ID.test(end) ? `git --no-pager diff --no-color --no-ext-diff --no-textconv ${base} ${end} | cat -v` : null);

const SOCKET_PATH_LIMIT = 100; // bytes; macOS allows 104, Linux 108
const HERDR_HEALTH_MS = 2_000; // herdr's own calls take no timeout (30 s): `health` gives it this long
const DAY_MS = 86_400_000;

/** Accepting a question or choice names the proposal accepted, so that only one the human was shown is. */
export const PROPOSAL_NEEDED = 'a question or choice is accepted with the id of its proposal, as drover inbox shows it: drover accept <ask-id> <proposal-id>';

export class BadParams extends Error {}
export type Params = Record<string, unknown>;

export const bad = (name: string, want: string): never => { throw new BadParams(`${name} must be ${want}`); };
export const str = (p: Params, name: string): string => (typeof p[name] === 'string' ? p[name] as string : bad(name, 'a string'));
export const optStr = (p: Params, name: string): string | undefined => (p[name] === undefined ? undefined : str(p, name));
const int = (p: Params, name: string): number => (Number.isInteger(p[name]) ? p[name] as number : bad(name, 'an integer'));

/**
 * A ticket that will run real agents starts only where they can be contained (`preflight`); every
 * problem is said at once. It is asked outside the engine's queue (its probes start programs and may
 * take seconds), on the project as it is read here; the returned text is that reading, which the
 * start, in the queue, must find unchanged. Undefined when there is nothing to ask: the ticket is not
 * new or is unknown, which the start itself says; a start that then finds
 * a flow with real agents refuses it (the state changed between the two reads). The agents' homes are
 * made first, so that what a refusal tells the human to run (a login for drover's Claude Code folder)
 * has its folder; what was taken out of them is logged (`home.clean`).
 */
async function vetRealAgents(probe: Probe, repo: Repo, key: string, flow?: string): Promise<string | undefined> {
  const ticket = repo.getTicket(key);
  const project = ticket?.state === 'new' ? repo.getProject(ticket.project) : undefined;
  if (!project) return undefined;
  const loaded = loadProject(project.path);
  const config = flowConfig(loaded, chosenFlow(loaded, flow ?? ticket!.flow))!; // the flow the start takes, as `startTicket` reads it
  const homes = prepareHomes(kindsOf(config));
  if (homes.removed.length) repo.log({ ticket: key, actor: 'daemon', action: 'home.clean', reason: homes.removed.join(', ') });
  const problems = await preflight(config, probe, stateDir(), homes, otherWorktrees(repo, key));
  if (problems.length) throw new EngineError('preflight_failed', problems.join('; '));
  return JSON.stringify(config);
}

/**
 * `vetRealAgents` for a one-off loop, which has no ticket yet: asked on the loop's own config (its one repo, its persona and judge), as
 * `loopPlan` reads it here; `startLoop`, in the queue, must find that reading unchanged. `project`: the one the search found, so the
 * start reads that project alone.
 */
async function vetLoop(probe: Probe, repo: Repo, input: LoopInput): Promise<{ project: string; vetted: string }> {
  const { project, config } = loopPlan(repo, input);
  await vetConfig(probe, repo, config);
  return { project, vetted: JSON.stringify(config) };
}

/** The preflight of a config that has no ticket yet (a one-off loop's, a review's), asked outside the engine's queue as `vetRealAgents` is. */
async function vetConfig(probe: Probe, repo: Repo, config: ProjectConfig): Promise<void> {
  const homes = prepareHomes(kindsOf(config));
  if (homes.removed.length) repo.log({ ticket: null, actor: 'daemon', action: 'home.clean', reason: homes.removed.join(', ') });
  const problems = await preflight(config, probe, stateDir(), homes, otherWorktrees(repo, ''));
  if (problems.length) throw new EngineError('preflight_failed', problems.join('; '));
}

/** What `loop.start` was sent, each field of its type; what the values may be is `loopPlan`'s to say. */
function loopInput(p: Params): LoopInput {
  const paths = p.paths === undefined || (Array.isArray(p.paths) && p.paths.every(x => typeof x === 'string')) ? p.paths as string[] | undefined : bad('paths', 'a list of strings');
  const rounds = p.rounds === undefined || typeof p.rounds === 'number' ? p.rounds as number | undefined : bad('rounds', 'a number');
  return {
    goal: str(p, 'goal'), until: optStr(p, 'until'), judge: optStr(p, 'judge'), persona: str(p, 'persona'), repo: str(p, 'repo'),
    project: optStr(p, 'project'), paths, rounds, dry: p.dry === true,
  };
}

/**
 * Personas whose token usage drover cannot read, so their stages run without a token cap (spec
 * section 12): `opencode` and `cursor` keep no session record drover reads. A run whose record is
 * never found is logged as `usage.unknown`.
 */
function usageWarnings(config: ProjectConfig): string[] {
  return Object.values(config.personas).flatMap(p => (p.agent === 'opencode' || p.agent === 'cursor'
    ? [`persona ${p.name} (${p.agent}): token usage is unknown, so the token budget does not apply to its stages; its model and effort settings are not passed on`] : []));
}

/** The ticket without its config snapshot (large) unless the caller asked for it; `otherFlow`: whether its flow is another than its project's default (views.ts), as the board has it. */
const view = (repo: Repo, t: Ticket, p: Params): Partial<Ticket> & { otherFlow: boolean } => {
  const { config, ...rest } = t;
  return { ...rest, ...(p.config === true ? { config } : {}), otherFlow: otherFlow(t, repo.getProject(t.project)?.defaultFlow ?? null) };
};

/** The artifact the run's last `done` named, from its result in the ticket folder; null when it named none or has no result. */
function artifactOf(key: string, run: StageRun): string | null {
  const kept = readKept(resultFile(key, run.n, run.stageId));
  return kept === undefined ? null : JSON.parse(kept).artifact ?? null;
}

const herdrDown = (): never => { throw new EngineError('herdr_failed', 'herdr cannot be read; try again'); };

/**
 * Brings the ticket to the front in herdr, to the first of these the snapshot shows as the ticket's own: the pane of its latest live
 * run, the pane of its latest live seat, its first worktree's workspace still open (config order).
 */
async function focusAgent(core: Core, key: string): Promise<void> {
  const { repo, herdr } = core.deps;
  const ticket = core.ticket(key);
  const panes = await core.snapshot() ?? herdrDown();
  const run = repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);
  if (run?.paneId && core.runPane(ticket, run, panes)) return herdr.focusPane(run.paneId);
  const seat = repo.liveSeats().filter(s => s.ticket === key && s.paneId !== null && seatPane(core, s, panes)).at(-1);
  if (seat) return herdr.focusPane(seat.paneId!);
  const wt = ticket.config === null ? undefined : orderedWorktrees(repo, ticket).find(w => present(w, panes));
  if (!wt) throw new EngineError('bad_state', `ticket ${key} has no workspace left`);
  await herdr.focusWorkspace(wt.workspaceId);
}

/**
 * A pane split off the ticket's first worktree's root pane that shows its latest run's diff there,
 * whatever that run's state (a stopped or failed one too): a diff plugin's first pane when herdr has
 * one (`DIFF_PLUGINS`), else a shell started in the worktree (its path is herdr's, so it is passed as
 * the pane's `cwd`, never typed) that runs `diffCommand` from the run's recorded base tree to its
 * judged end tree, or with none recorded to the worktree's tree now; both checked before anything is
 * split, and so are the files that shell reads (`agentFileDrift`). Returns the new pane's id.
 * `rounds`: the same shell and command, from the tree of the round kept before the last to the tree of the last one kept (kept.ts), in
 * the first worktree's repo; a diff plugin shows the stage's diff, so none is asked.
 */
async function diffPane(core: Core, key: string, rounds = false): Promise<string> {
  const { repo, herdr } = core.deps;
  const ticket = core.ticket(key);
  const wt = ticket.config === null ? undefined : orderedWorktrees(repo, ticket)[0];
  if (!wt) throw new EngineError('bad_state', `ticket ${key} has no worktree`);
  const panes = await core.snapshot() ?? herdrDown();
  if (!present(wt, panes)) throw new EngineError('bad_state', `the worktree for ${wt.repo} of ticket ${key} is not open in herdr`);
  // A plugin's pane runs the plugin's own command, not a shell of yours: no start file of the worktree is read for it.
  const plugin = rounds ? undefined : (await herdr.plugins()).find(p => (DIFF_PLUGINS.includes(p.pluginId) || DIFF_PLUGINS.includes(p.name)) && p.panes.length > 0);
  if (plugin) return herdr.openPluginPane(plugin.pluginId, plugin.panes[0]!, { targetPaneId: rootPane(core, ticket, panes), cwd: wt.path, placement: 'split' });
  const run = repo.runsFor(key).at(-1);
  const kept = rounds ? keptRounds(ticket).slice(-2).map(r => new Map<string, string | null>(JSON.parse(r.trees)).get(wt.repo) ?? '') : null;
  if (kept && (!run || kept.length < 2)) throw new EngineError('no_rounds', `ticket ${key} has fewer than two kept rounds`);
  const trees = run === undefined ? null : runTrees(ticket, run, wt.repo);
  if (!run || (!kept && (trees?.base == null || !TREE_ID.test(trees.base)))) throw new EngineError('bad_state', `ticket ${key} has no recorded base to diff against`);
  // The shell is yours, unsandboxed, in a worktree an agent may just have written: the files a new pane's shell reads must be as committed, as for an agent's launch.
  const drift = await agentFileDrift(core, ticket, run, process.platform, 'diff'); // its own index: a launch's look of the run may be running
  if (drift.length) throw new EngineError('bad_state', driftError(drift, false).message);
  const end = kept ? kept[1]! : trees!.end ?? await treeNow(core, ticket, run, wt);
  const command = end === null ? null : diffCommand(kept ? kept[0]! : trees!.base!, end);
  if (command === null) throw new EngineError('bad_state', `ticket ${key}: the worktree's tree to diff against could not be read`);
  const paneId = await herdr.splitPane(rootPane(core, ticket, panes), { cwd: wt.path });
  await herdr.runInPane(paneId, command);
  return paneId;
}

/**
 * A pane that shows the ticket's pull request (spec section 17): ghzinga on its files tab when `gzg` is installed (`viewer`), else
 * `gh pr view`. The command is typed into a pane the human sees and is no child of the daemon; whatever the human does from there is
 * their own act. The link is that of the ticket's first open pull request, else the first one drover stored for it, and only in the one form drover takes (`parsePrUrl`: letters,
 * digits, `.`, `_`, `-`, `/` and `:`, so nothing a shell reads as more than a word); it is the only thing typed that is not fixed.
 * The pane is split off `beside`, the board's own, when herdr shows that pane, else off the ticket's root pane as a diff is. Its shell
 * starts in the human's home, never in a worktree: an agent, or the author of a pull request under review, wrote the files there.
 * Returns the new pane's id.
 */
async function prPane(core: Core, key: string, beside: string | undefined, viewer: boolean): Promise<string> {
  const { repo, herdr } = core.deps;
  const ticket = core.ticket(key);
  const rows = repo.prsFor(key).filter(p => p.url !== null);
  const url = (rows.find(p => p.state === 'open') ?? rows[0])?.url; // the open one, as the board offered it; a review's row is `reviewing`
  if (!url || !parsePrUrl(url)) throw new EngineError('bad_state', `ticket ${key} has no pull request link drover can open`);
  const panes = await core.snapshot() ?? herdrDown();
  const wt = ticket.config === null ? undefined : orderedWorktrees(repo, ticket)[0];
  const target = beside !== undefined && panes.some(p => p.paneId === beside) ? beside : wt && present(wt, panes) ? rootPane(core, ticket, panes) : undefined;
  if (target === undefined) throw new EngineError('bad_state', `ticket ${key} has no pane in herdr to open its pull request beside`);
  const paneId = await herdr.splitPane(target, { cwd: homedir() });
  await herdr.runInPane(paneId, viewer ? `gzg ${url} --tab files` : `gh pr view ${url}`);
  return paneId;
}

/**
 * A pane with the human's editor on the notes file of a gate's or a human stage's open ask (reject-notes.ts `notesDraft`), made empty
 * when it is not there; a reject of that ask then takes what was saved. Split off `beside` or the ticket's root pane, in the human's
 * home, as a pull request's pane is. What is typed is fixed but for that path, which is drover's own (the state directory, the ticket's
 * key, the ask's number) and is refused when it holds a quote; a file already there must be a regular one. Returns the new pane's id.
 */
async function notesPane(core: Core, askId: number, beside: string | undefined): Promise<string> {
  const { repo, herdr } = core.deps;
  const ask = repo.getAsk(askId);
  if (!ask) throw new EngineError('unknown_ask', `unknown ask: ${askId}`);
  if (ask.state === 'answered') throw new EngineError('already_answered', `ask ${askId} is already answered`);
  if (ask.kind !== 'gate' && ask.kind !== 'human_stage') throw new EngineError('bad_ask', 'notes go with a reject of a gate or of a human stage');
  const ticket = core.ticket(ask.ticket);
  const file = notesDraft(ticket.key, ask.id);
  if (file.includes("'")) throw new EngineError('bad_state', 'the notes file cannot be opened from here: the path of drover\'s state directory holds a quote');
  const panes = await core.snapshot() ?? herdrDown();
  const wt = ticket.config === null ? undefined : orderedWorktrees(repo, ticket)[0];
  const target = beside !== undefined && panes.some(p => p.paneId === beside) ? beside : wt && present(wt, panes) ? rootPane(core, ticket, panes) : undefined;
  if (target === undefined) throw new EngineError('bad_state', `ticket ${ticket.key} has no pane in herdr to open its notes beside`);
  mkdirSync(dirname(file), { recursive: true });
  // The editor writes what it is given: only a regular file, in an asks folder that is drover's own (no link in either place). What the human saved there before stays.
  const there = lstatSync(file, { throwIfNoEntry: false });
  if (!ownDir(dirname(file)) || (there && !there.isFile())) throw new EngineError('bad_state', 'the notes file of this ask is not a regular file of drover\'s own; nothing was opened');
  if (!there) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const paneId = await herdr.splitPane(target, { cwd: homedir() });
  await herdr.runInPane(paneId, `"\${EDITOR:-vi}" '${file}'`);
  return paneId;
}

/** The two places `ticket.rounds` was sent, as `[a, b]`, each an integer; undefined when it sent none. */
function roundsOf(p: Params): [number, number] | undefined {
  const r = p.rounds;
  if (r === undefined) return undefined;
  return Array.isArray(r) && r.length === 2 && r.every(Number.isInteger) ? [r[0], r[1]] : bad('rounds', 'two integers');
}

export function startServer(deps: ServerDeps, socket: string): Promise<{ close(): Promise<void> }> {
  const { engine, repo } = deps;
  // An empty key would let a request with `key: ''` pass as the human.
  if (deps.key === '') return Promise.reject(new Error('the daemon cannot serve without its human key'));
  if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) {
    return Promise.reject(new Error(`socket path is too long (${Buffer.byteLength(socket)} bytes, limit ${SOCKET_PATH_LIMIT}): ${socket}; use a shorter DROVER_STATE_DIR`));
  }
  const ticketOrThrow = (key: string): Ticket => {
    const t = repo.getTicket(key);
    if (!t) throw new EngineError('unknown_ticket', `unknown ticket: ${key}`);
    return t;
  };
  const ok = { ok: true };
  const key = Buffer.from(deps.key);
  /** Whether a request carries the human key; a missing, empty or wrong key is the same no. */
  const human = (k: unknown): boolean => {
    if (typeof k !== 'string') return false;
    const given = Buffer.from(k);
    return given.length === key.length && timingSafeEqual(given, key);
  };

  let herdrCheck: Promise<boolean> | null = null; // `health`'s herdr check in flight
  const methods: Record<string, (p: Params) => unknown> = {
    ping: () => ({ type: 'pong', protocol: PROTOCOL }),
    // What `drover daemon status` says first: FAILING when herdr does not answer within `HERDR_HEALTH_MS` (one `ensureReady`), else
    // DEGRADED for each kind held by a limit, failed tickets and asks open more than 24 hours, else OK. The reasons are drover's own words.
    health: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // One herdr check at a time: every `health` meanwhile waits on that one (a check that lost the race goes on until herdr's own timeout).
      herdrCheck ??= deps.herdr.ensureReady().then(() => true, () => false).finally(() => { herdrCheck = null; });
      const answers = await Promise.race([
        herdrCheck,
        new Promise<boolean>(r => void (timer = setTimeout(() => r(false), HERDR_HEALTH_MS))),
      ]).finally(() => clearTimeout(timer));
      const failed = repo.ticketRows().filter(t => t.state === 'failed').length;
      const waiting = repo.openAsksBefore(Date.now() - DAY_MS);
      const reasons = [
        ...(answers ? [] : ['herdr does not answer']),
        ...repo.holds().map(h => `${h.kind} held by a limit`),
        ...(failed ? [`${failed} ticket${failed === 1 ? '' : 's'} failed`] : []),
        ...(waiting ? [`${waiting} ask${waiting === 1 ? '' : 's'} waiting more than 24 hours`] : []),
      ];
      return { verdict: !answers ? 'FAILING' : reasons.length ? 'DEGRADED' : 'OK', reasons, waiting, failed };
    },
    'project.add': async p => {
      const c = await engine.addProject(str(p, 'path'));
      let offers: string[] = [];
      // The project is added by now: an offer that cannot be made is left out, never a failed `project add`.
      try { offers = onboardOffers(c); } catch (e) { console.error('drover: the onboarding offers could not be made:', e); }
      let vault: string[] = [];
      try { vault = await engine.op(core => vaultWarnings(core.deps, c)); } catch (e) { console.error('drover: the vault could not be looked at:', e); }
      return { name: c.name, path: c.root, warnings: [...usageWarnings(c), ...await engine.repoWarnings(c.root), ...vault], offers };
    },
    // The onboarding ticket of one repo (onboard.ts): added as `ticket.add` adds one, in the project's default flow, and not started.
    'project.onboard': async p => {
      const project = repo.getProject(str(p, 'project')), name = str(p, 'repo');
      if (!project) throw new EngineError('unknown_project', `unknown project: ${str(p, 'project')}`);
      return view(repo, await engine.addTicket({ project: project.name, ...onboardTicket(loadProject(project.path), name) }), p);
    },
    'project.list': () => repo.listProjects(),
    'ticket.add': async p => view(repo, await engine.addTicket({
      project: str(p, 'project'), key: str(p, 'key'), title: str(p, 'title'), body: optStr(p, 'body') ?? '', flow: optStr(p, 'flow'),
    }), p),
    'ticket.start': async p => {
      const dry = p.dry === true, flow = optStr(p, 'flow');
      const vetted = dry ? undefined : await vetRealAgents(deps.probe ?? realProbe, repo, str(p, 'key'), flow);
      // What the start finds must be what was checked; a flow with real agents that was not checked at all (the ticket was not new yet
      // when it was read above) does not start unchecked.
      await engine.startTicket(str(p, 'key'), { dry, flow, vet: dry ? undefined : config => {
        if (vetted === undefined ? kindsOf(config).length > 0 : JSON.stringify(config) !== vetted) {
          throw new EngineError('preflight_failed', 'the project changed while it was being checked; start the ticket again');
        }
      } });
      return ok;
    },
    // A one-off loop (oneoff.ts): a ticket of one stage, made and started here. Preflighted as `ticket.start` is, on the loop's own config.
    'loop.start': async p => {
      const input = loopInput(p);
      const checked = input.dry ? undefined : await vetLoop(deps.probe ?? realProbe, repo, input);
      const t = await engine.op(core => (checked === undefined ? startLoop(core, input) : startLoop(core, { ...input, project: checked.project }, async config => {
        if (JSON.stringify(config) !== checked.vetted) throw new EngineError('preflight_failed', 'the project changed while it was being checked; start the loop again');
      })));
      return { key: t.key, repo: input.repo, rounds: input.rounds ?? LOOP_ROUNDS };
    },
    // A drift report (drift.ts): a read-only ticket, made and started here. Preflighted as a loop is, on the report's own config.
    'drift.start': async p => {
      const input: DriftInput = { project: str(p, 'project'), repo: optStr(p, 'repo'), persona: optStr(p, 'persona'), dry: p.dry === true };
      const { config: read, repos } = driftPlan(repo, input);
      if (!input.dry) await vetConfig(deps.probe ?? realProbe, repo, read);
      const t = await engine.op(core => startDrift(core, input, async config => {
        if (JSON.stringify(config) !== JSON.stringify(read)) throw new EngineError('preflight_failed', 'the project changed while it was being checked; start the drift report again');
      }));
      return { key: t.key, repos };
    },
    // A review of someone else's pull request (prreview.ts): read and fetched outside the engine's queue, preflighted as a loop is on the
    // review's own config, which is the one the ticket is opened with, then opened in the queue. Nothing is ever written to the pull request.
    'review.start': async p => {
      const url = str(p, 'url');
      const { pr, git } = await engine.op(core => core.deps);
      const prepared = await prepareReview({ repo, pr, git }, url);
      await vetConfig(deps.probe ?? realProbe, repo, prepared.config);
      const t = await engine.op(core => openReview(core, prepared));
      return { key: t.key, pr: url.slice('https://github.com/'.length).replace('/pull/', '#'), head: prepared.pr.head };
    },
    'ticket.list': p => repo.listTickets(optStr(p, 'project')).map(t => ({ ...view(repo, t, p), runCount: repo.runsFor(t.key).length, ...budgetView(repo, t) })),
    'ticket.show': p => {
      const ticket = ticketOrThrow(str(p, 'key'));
      if (p.evidence === true) return { evidence: evidenceText(repo, ticket, Date.now()) }; // computed now, not read from the file
      return {
        ...budgetView(repo, ticket),
        ticket: view(repo, ticket, p),
        kind: ticket.kind,
        prs: repo.prsFor(ticket.key),
        seats: repo.seatsForTicket(ticket.key),
        runs: repo.runsFor(ticket.key).map(r => ({ ...r, proof: shownProof(ticket, r), artifact: artifactOf(ticket.key, r) })), // a run whose panel decides: the proof it earned (stage-panel.ts)
        asks: repo.openAsks().filter(a => a.ticket === ticket.key),
        worktrees: repo.worktreesFor(ticket.key),
      };
    },
    'ticket.pause': async p => (await engine.pauseTicket(str(p, 'key')), ok),
    'ticket.resume': async p => (await engine.resumeTicket(str(p, 'key')), ok),
    'ticket.takeover': async p => (await engine.op(core => takeOver(core, core.ticket(str(p, 'key')))), ok),
    'ticket.handback': async p => (await engine.resumeTicket(str(p, 'key')), ok),
    'ticket.cancel': async p => (await engine.cancelTicket(str(p, 'key')), ok),
    'ticket.move': async p => (await engine.moveTicket(str(p, 'key'), str(p, 'stage')), ok),
    'ticket.close': p => engine.closeTicket(str(p, 'key')),
    'ticket.focus': p => {
      const key = str(p, 'key');
      return engine.op(core => focusAgent(core, key)).then(() => ok);
    },
    // `rounds`: the last two kept rounds instead of the latest run's diff (the board's `D`).
    'ticket.diff': p => {
      const key = str(p, 'key'), rounds = p.rounds === undefined || typeof p.rounds === 'boolean' ? p.rounds === true : bad('rounds', 'true or false');
      return engine.op(core => diffPane(core, key, rounds)).then(paneId => ({ paneId }));
    },
    // The diff between two kept rounds as text (`drover ticket diff`): the last two, of `stage` when given, or the two `rounds` names.
    'ticket.rounds': p => {
      const key = str(p, 'key'), stage = optStr(p, 'stage'), rounds = roundsOf(p);
      return engine.op(core => roundsDiff(core, key, { stage, rounds }));
    },
    // `pane`: the board's own pane, as its `v` key sends it; the daemon keeps none.
    'ticket.pr': p => {
      const key = str(p, 'key'), beside = optStr(p, 'pane');
      const viewer = (deps.probe ?? realProbe).which('gzg') !== null;
      return engine.op(core => prPane(core, key, beside, viewer)).then(paneId => ({ paneId }));
    },
    board: p => boardView(repo, optStr(p, 'project')),
    inbox: p => inboxRows(repo, optStr(p, 'project')),
    stats: p => stats(repo, optStr(p, 'project')),
    // The holds on agent kinds, the limited runs and the near-limit warnings; `limits.clear` drops a kind's hold and has its waiting runs tried now (engine/limits.ts).
    limits: () => limitsView(repo, Date.now()),
    'limits.clear': async p => {
      const kind = p.kind === 'claude' || p.kind === 'codex' || p.kind === 'fake' ? p.kind : bad('kind', 'claude, codex or fake');
      return (await engine.op(core => clearHold(core, kind)), ok);
    },
    // Failed tickets with why they failed (their last `stage.fail` or `ticket.fail`), but those whose `failed` ask is open: the inbox shows that one.
    failed: () => repo.ticketRows().filter(t => t.state === 'failed' && !repo.openAsks().some(a => a.ticket === t.key && a.kind === 'failed')).map(t => ({
      key: t.key, stageId: repo.getTicket(t.key)!.stageId,
      reason: repo.logFor(t.key).filter(e => e.action === 'stage.fail' || e.action === 'ticket.fail').at(-1)?.reason ?? '',
    })),
    // `notes`: a human's reject notes, kept as a file for the next agent and never typed (reject-notes.ts).
    // `warning` in the answer: the reject went through, but the notes file the board's editor left for the ask could not be taken.
    // `why`: the human's reason for an approval, kept on the ask; approving a grant, a diff finding or a budget without one is refused (engine/why.ts).
    // `remember`: the approval of a grant ask also makes a standing rule of its one shell command (engine/grants.ts `ruleOf`).
    'ask.answer': async p => {
      let warning: string | undefined;
      let rule: { id: number; persona: string; repo: string; dir: string; command: string; lifts: string; kept: 'new' | 'already' } | undefined;
      const remember = p.remember === undefined ? undefined : typeof p.remember === 'boolean' ? p.remember : bad('remember', 'true or false');
      await engine.answerAsk(int(p, 'id'), {
        answer: str(p, 'answer'), note: optStr(p, 'note'), notes: optStr(p, 'notes'), why: optStr(p, 'why'), remember, warn: text => void (warning = text),
        kept: (r, already) => void (rule = { id: r.id, persona: r.persona, repo: r.repo, dir: r.dir, command: r.command, lifts: r.lifts, kept: already ? 'already' : 'new' }),
      });
      return { ...ok, ...(warning === undefined ? {} : { warning }), ...(rule === undefined ? {} : { rule }) };
    },
    // `applies`: the project is still at the folder the rule was made in (run-policy.ts `ruleApplies`).
    'rules.list': p => ({
      rules: repo.rulesFor(str(p, 'project')).map(r => ({
        id: r.id, persona: r.persona, repo: r.repo, dir: r.dir, command: r.command, lifts: r.lifts, root: r.root, applies: ruleApplies(repo, r), why: r.why, createdAt: r.createdAt,
      })),
    }),
    'rules.remove': async p => {
      const id = int(p, 'id'), why = str(p, 'why');
      await engine.op(core => removeRule(core, id, why));
      return ok;
    },
    // `pane`: the board's own pane, as its `n` key sends it.
    'ask.notes': p => {
      const id = int(p, 'id'), beside = optStr(p, 'pane');
      return engine.op(core => notesPane(core, id, beside)).then(paneId => ({ paneId }));
    },
    // `proposal`: the id of the proposal the human was shown, needed for a question or choice; another one open is refused (proposals.ts `accept`).
    'ask.accept': async p => {
      const id = int(p, 'id');
      const type = repo.getAsk(id)?.type;
      if ((type === 'question' || type === 'choice') && p.proposal === undefined) throw new BadParams(PROPOSAL_NEEDED);
      await engine.op(core => accept(core, id, p.proposal === undefined ? undefined : int(p, 'proposal')));
      return ok;
    },
    'auto.set': async p => {
      const project = optStr(p, 'project'), ticket = optStr(p, 'ticket');
      if ((project === undefined) === (ticket === undefined)) throw new BadParams('give project or ticket, one of them');
      const on = typeof p.on === 'boolean' ? p.on : bad('on', 'true or false');
      await engine.op(core => setAuto(core, project !== undefined ? { project } : { ticket: ticket! }, on));
      return ok;
    },
    log: p => repo.logFor(str(p, 'ticket')),
    'plugin.link': () => deps.herdr.linkPlugin(DROVER_ROOT),
    // The board pane split off the human's pane (`pane`, herdr's HERDR_PANE_ID), else in a tab of `workspace` (HERDR_WORKSPACE_ID), else of herdr's active workspace.
    'board.open': async p => {
      const pane = optStr(p, 'pane'), workspace = optStr(p, 'workspace');
      if (!(await deps.herdr.plugins()).some(x => x.pluginId === PLUGIN_ID)) {
        throw new EngineError('bad_state', 'the drover plugin is not linked to herdr; run drover plugin link');
      }
      const where = pane !== undefined ? { targetPaneId: pane, placement: 'split' as const }
        : { ...(workspace === undefined ? {} : { workspaceId: workspace }), placement: 'tab' as const };
      return { paneId: await deps.herdr.openPluginPane(PLUGIN_ID, 'board', where) };
    },
  };

  const fail = (id: string, code: string, message: string): Response => ({ id, error: { code, message } });

  async function handle(line: string): Promise<{ response: Response; stop?: boolean }> {
    let req: Request;
    try {
      req = JSON.parse(line);
      if (!req || typeof req !== 'object' || typeof req.id !== 'string' || typeof req.method !== 'string') throw new Error();
      if (req.params === undefined) req.params = {};
      if (typeof req.params !== 'object' || req.params === null || Array.isArray(req.params)) throw new Error();
    } catch {
      return { response: fail('', 'bad_request', 'each line must be a JSON object {id, method, params}') };
    }
    // Every method but `ping`, `daemon.stop` and unknown ones included, is for the human only.
    if (req.method !== 'ping' && !human(req.key)) return { response: fail(req.id, 'forbidden', 'this command is for the human at the terminal') };
    const fn = Object.hasOwn(methods, req.method) ? methods[req.method] : undefined;
    if (req.method === 'daemon.stop') return { response: { id: req.id, result: ok }, stop: true };
    if (!fn) return { response: fail(req.id, 'unknown_method', `unknown method: ${req.method}`) };
    try {
      return { response: { id: req.id, result: await fn(req.params) } };
    } catch (e) {
      if (e instanceof BadParams) return { response: fail(req.id, 'bad_params', e.message) };
      if (e instanceof EngineError) return { response: fail(req.id, e.code, e.message) };
      if (e instanceof ConfigError) return { response: fail(req.id, 'config_error', e.problems.join('; ')) };
      if (e instanceof HerdrError) return { response: fail(req.id, `herdr_${e.code}`, e.message) };
      console.error(e instanceof Error ? e.stack : e);
      return { response: fail(req.id, 'internal', 'internal error (see daemon.log)') };
    }
  }

  const sockets = new Set<Socket>();
  const server = createServer(conn => {
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    conn.on('error', () => conn.destroy());
    let buffer = '';
    let chain = Promise.resolve(); // requests on one connection are answered in order
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length > MAX_LINE) return void conn.destroy();
        if (!line.trim()) continue;
        chain = chain.then(async () => {
          const { response, stop } = await handle(line);
          if (conn.destroyed) return;
          await new Promise<void>(done => conn.write(`${JSON.stringify(response)}\n`, () => done()));
          if (stop) deps.onStop?.();
        });
      }
      if (buffer.length > MAX_LINE) conn.destroy();
    });
  });

  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  rmSync(socket, { force: true });
  return new Promise((resolve, reject) => {
    const umask = process.umask(0o177); // the socket is never world-accessible, not even briefly
    const onError = (e: Error) => {
      process.umask(umask);
      reject(e);
    };
    server.once('error', onError);
    server.listen(socket, () => {
      process.umask(umask);
      server.off('error', onError);
      chmodSync(socket, 0o600);
      resolve({
        close: () => new Promise<void>(done => {
          server.close(() => {
            rmSync(socket, { force: true });
            done();
          });
          for (const s of sockets) s.destroy();
        }),
      });
    });
  });
}
