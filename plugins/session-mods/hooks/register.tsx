import { atom, read, update } from 'claude-code'
import type { EngineInterface, Hook, Register, RenderElement, ToolCallInput, ToolCallResult, UiCopyArgs } from 'claude-code'

import type { Agent, Config, Doc, Entry, Handover, HandoverFile, Info, Picker, Prompt, Quota, Repo, RepoChanges, Signal, Situation, Step, Tab, TrackedIssue, TrackedPr, Ttl } from '../types'

import { duration, HERDR_BUNDLE, herdrScheme, prettyModel, recolor, type Scheme } from './appearance'
import { ACTION, barRuns, cacheColor, contextOf, effortColor, effortLabel, EFFORTS, minutesLeft, modelColor, modelId, MODELS, quotaOf, relayLimitOf, RESERVE, signalColor, signalOf, SIGNALS, span, TONE, ttlMs, whole, WINDOW, type Limit } from './bar'
import { changesOf, treeRows } from './files'
import { HANDOVER_STATE, handoverOf } from './handover'
import { ARTIFACTS, DOC_CONTEXT, HANDOVER_DIR, PLANS_DIR, WRITTEN_SINCE, artifactOf, type DocContext, docContextOf, docGroups, docOf, docPaths, tilde, writtenSpots } from './documents'
import { frontMatterOf, fromNotes, isTopic, NOTE_HEAD, notesOf, notesPathsIn, PR_JQ, prLiveOf, rexSessionLabelled, rexSessionOf, STALE_MS, staleOf, TOPIC_NOTES, WORKER_LOOK, workerOf, type RexSession } from './situation'
import { afkGoal, afkLine, afkState, AFK, ago, cleanTitle, clockTime, describeCall, fileMeta, handoverActions, handoverPhase, handoverStatus, headline, markText, HELP_EXAMPLE, intentOf, isPastTrigger, isRunning, kilo, lastSentence, NEXT_ACTIONS, oneLine, phaseLine, PHASES, previousPrompts, promptOf, promptText, SIGN, SIGN_COLOR, TRIGGER_NOW, type HandoverPhase } from './panel'
import { PR_COLOR, RANK, findRefs, linearOfResult, prState, refKey, refsOfGh, repoOfRemote, titleOfSlug } from './tracker'
import type { GithubRef, LinearRef } from './tracker'

/**
 * The plugin's one hooks module: the side pane and the bar beneath the prompt.
 * Claude Code follows `$` and `on` only into functions of this same file, so
 * every hook and every function handed `$` lives here; `panel.tsx`, `bar.tsx`
 * and the other files hold the pure helpers they draw and parse with.
 */

// --- appearance
/**
 * The terminal's appearance. In Herdr, its own `appearance` setting when one is
 * set, since it can pin a light theme on a dark macOS. Otherwise macOS's:
 * `AppleInterfaceStyle` is `Dark` in dark mode and unset in light mode; dark elsewhere.
 */
async function readScheme($: EngineInterface): Promise<Scheme> {
  if ((await $.env.get('__CFBundleIdentifier')) === HERDR_BUNDLE) {
    const settings = await $.process.run(['sh', '-c', 'cat "$HOME/.config/herdr-app/settings.json"'])
    const pinned = settings.exitCode === 0 ? herdrScheme(settings.stdout) : null
    if (pinned) return pinned
  }
  const r = await $.process.run(['defaults', 'read', '-g', 'AppleInterfaceStyle'])
  if (r.exitCode === 0) return 'dark'
  return /does not exist/.test(r.stderr) ? 'light' : 'dark'
}

/** How often the appearance is read again, so a switch shows within this time. */
const SCHEME_EVERY_MS = 5000

let scheme: Scheme = 'dark'
let schemeTicker: { cancel: () => void } | null = null

/** The appearance both mods draw with: dark until `startScheme` has read it. */
const currentScheme = (): Scheme => scheme

/** Reads the appearance at session start, then every SCHEME_EVERY_MS; `register` calls it once for both mods. */
export async function startScheme($: EngineInterface): Promise<void> {
  schemeTicker?.cancel()
  schemeTicker = $.clock.every(SCHEME_EVERY_MS, () => {
    void readScheme($).then(s => (scheme = s))
  })
  scheme = await readScheme($)
}

// --- bar
const info = atom({ plugin: 'session-mods', key: 'info' } as const, {
  model: null,
  effort: null,
  lastRequestAt: null,
  ttl: null,
} as Info)
const picking = atom({ plugin: 'session-mods', key: 'picking' } as const, null as Picker)
const quotasOpen = atom({ plugin: 'session-mods', key: 'quotasOpen' } as const, false)
const signal = atom({ plugin: 'session-mods', key: 'signal' } as const, null as Signal | null)
/** How long the bar waits for `factory relay show`, so a stalled factory costs it one fallback read. */
const RELAY_TIMEOUT_MS = 3000
/** Looks factory up on the PATH without running it. */
const FACTORY_LOOKUP = ['sh', '-c', 'command -v factory']
/** Whether factory is installed, looked up once per session at its start: without it, the bar never queries it. */
let hasFactory: Promise<boolean> = Promise.resolve(false)

/**
 * The relay's trigger and suggested point, as factory gives them for the
 * session's folder (`factory relay show`); without factory (not on the PATH at
 * session start: never queried then), or when it fails, the auto-compact
 * trigger as the engine sets it (/context's figures), else as the status line
 * reckons it: CC_TOKEN_LIMIT, else `autoCompactWindow`, else 200k; less
 * CC_TOKEN_RESERVE.
 */
async function readLimit($: EngineInterface, cwd: string): Promise<Limit> {
  const shown = (await hasFactory)
    ? await $.process.run(['factory', 'relay', 'show', '--json'], { cwd, timeoutMs: RELAY_TIMEOUT_MS }).catch(() => null)
    : null
  const relay = shown && shown.exitCode === 0 ? relayLimitOf(shown.stdout) : null
  if (relay) return relay
  const compact = (n: number): Limit => ({ limit: n, suggest: null, source: 'compact' })
  const b = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
  if (b?.autoCompactThreshold && b.autoCompactThreshold > 0) return compact(b.autoCompactThreshold)
  if (b && !b.isAutoCompactEnabled && b.rawMaxTokens > 0) return compact(b.rawMaxTokens)
  const window = whole(await $.env.get('CC_TOKEN_LIMIT')) ?? whole((await $.settings.read()).autoCompactWindow) ?? WINDOW
  const limit = window - (whole(await $.env.get('CC_TOKEN_RESERVE')) ?? RESERVE)
  return compact(limit > 0 ? limit : window)
}

/**
 * Selects the session's model and effort before its first turn reports them:
 * the model `/model` shows, the effort from the variable, else the model's own
 * `modelSettings` entry, else the settings' `effortLevel`, the order Claude Code applies.
 */
async function seedModel($: EngineInterface) {
  const model = modelId(await $.session.model())
  const settings = await $.settings.read()
  const perModel = (settings.modelSettings as Record<string, { effortLevel?: unknown }> | undefined)?.[model]?.effortLevel
  const saved = (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL')) ?? perModel ?? settings.effortLevel
  const effort = typeof saved === 'string' && EFFORTS.some(e => e.level === saved) ? saved : null
  await update($, info, i => ({ ...i, model: i.model ?? model, effort: i.effort ?? effort }))
}

type StartArgs = Parameters<Hook<'session.start'>>
type StepArgs = Parameters<Hook<'turn.step'>>

/** The bar's tick and what its context counter counts against, shared by its session start and its drawing. */
let barTicker: { cancel: () => void } | null = null
/** The session's folder, where the bar runs factory. */
let barCwd = '/'
let limit: Limit = { limit: WINDOW - RESERVE, suggest: null, source: 'compact' }
/** The reads of the signal started, so a slow one resolving late never overwrites a newer one or a pick. */
let signalReads = 0
/** The picks still being written, so a read started meanwhile never shows the old signal over a pick. */
let signalSets = 0
/**
 * The plant-manager's global signal, as factory gives it
 * (`factory plant-manager show`); null without factory, or when it fails, and
 * the bar then hides it.
 */
const refreshSignal = async ($: EngineInterface, cwd: string): Promise<void> => {
  const read = ++signalReads
  const shown = (await hasFactory)
    ? await $.process.run(['factory', 'plant-manager', 'show', '--json'], { cwd, timeoutMs: RELAY_TIMEOUT_MS }).catch(() => null)
    : null
  const next = shown && shown.exitCode === 0 ? signalOf(shown.stdout) : null
  if (read !== signalReads || signalSets !== 0) return
  await update($, signal, () => next)
  if (next === null) await update($, picking, cur => (cur === 'signal' ? null : cur))
}

/**
 * Sets the plant-manager's global signal through factory, shown at once, then
 * read back; a refused or failed switch says so in a toast.
 */
const setSignal = async ($: EngineInterface, cwd: string, to: Signal): Promise<void> => {
  ++signalReads
  signalSets++
  try {
    await update($, signal, () => to)
    const set = await $.process.run(['factory', 'plant-manager', to], { cwd, timeoutMs: RELAY_TIMEOUT_MS }).catch(() => null)
    if (set?.exitCode !== 0) $.ui.toast(`factory plant-manager ${to} failed: the bar shows the signal factory reads back.`)
  } finally {
    signalSets--
  }
  await refreshSignal($, cwd)
}

/** The reads of `limit` started, so a slow one resolving late never overwrites a newer one. */
let limitReads = 0
const refreshLimit = ($: EngineInterface, cwd: string): Promise<void> => {
  const read = ++limitReads
  return readLimit($, cwd).then(n => {
    if (read === limitReads) limit = n
  })
}

/** The bar's work at session start, before `register` lets the chain go on. */
export async function startBar($: StartArgs[0], e: StartArgs[1]): Promise<void> {
  await update($, picking, () => null)
  barTicker?.cancel()
  let ticks = 0
  barTicker = $.clock.every(1000, () => {
    ticks++
    if (ticks % 30 === 0) {
      void refreshLimit($, e.cwd)
      void refreshSignal($, e.cwd)
    }
    $.ui.invalidate('ui.render')
  })
  hasFactory = $.process
    .run(FACTORY_LOOKUP, { timeoutMs: RELAY_TIMEOUT_MS })
    .then(r => r.exitCode === 0)
    .catch(() => false)
  barCwd = e.cwd
  // Not awaited: the session's start never waits on factory.
  void refreshLimit($, e.cwd)
  void refreshSignal($, e.cwd)
  await seedModel($)
}

/** The bar's work before a `turn.step` goes down the chain, and after it returns: `register` wraps the pane's hook in them. */
export async function beforeStepBar($: StepArgs[0], e: StepArgs[1]): Promise<void> {
  if (!e.agentId) await update($, info, i => ({ ...i, model: e.model, effort: e.effort === undefined ? null : String(e.effort) }))
}

export async function afterStepBar($: StepArgs[0], e: StepArgs[1]): Promise<void> {
  if (!e.agentId) {
    const now = await $.clock.now()
    await update($, info, i => ({ ...i, lastRequestAt: now }))
  }
}

// --- panel
const PANE = 'session-panel'

const TITLE = 'Session'
/** The dock's opening width in fullscreen: more than any terminal gives, so the engine opens it at its ceiling (45% of the terminal); a width the person dragged or keyed wins. */
const DOCK_COLUMNS = 512
const HISTORY_CAP = 400
/** An open sub-agent's latest entries and the head of its task: the whole of either can pass the engine's 100,000 drawn characters. */
const OPEN_HISTORY = 40
const OPEN_PROMPT = 4000
const STEPS_CAP = 300
/** Finished steps shown while the list is folded, above the current one. */
const DONE_SHOWN = 4

const agents = atom({ plugin: 'session-mods', key: 'agents' } as const, [] as Agent[])
const steps = atom({ plugin: 'session-mods', key: 'steps' } as const, [] as Step[])
const expanded = atom({ plugin: 'session-mods', key: 'expanded' } as const, null as string | null)
const stepsOpen = atom({ plugin: 'session-mods', key: 'stepsOpen' } as const, false)
const roots = atom({ plugin: 'session-mods', key: 'roots' } as const, [] as string[])
const changes = atom({ plugin: 'session-mods', key: 'changes' } as const, [] as RepoChanges[])
const EDITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash'])
const prompts = atom({ plugin: 'session-mods', key: 'prompts' } as const, [] as (Prompt | string)[])
const view = atom({ plugin: 'session-mods', key: 'view' } as const, 'overview' as 'overview' | 'prompts')
/** The repositories the session worked on, in the order it first touched them. */
const workedRepos = atom({ plugin: 'session-mods', key: 'repos' } as const, [] as Repo[])
/** A repository as the Git section draws it; `isLocal` false for one known only by a pull request. */
type RepoBlock = { key: string; name: string; pr: TrackedPr | null; worktree: string | null; isLocal: boolean }
const tracker = atom({ plugin: 'session-mods', key: 'tracker' } as const, { issue: null, prs: [], mentioned: [] } as {
  issue: TrackedIssue | null
  prs: TrackedPr[]
  mentioned: string[]
})
const handover = atom({ plugin: 'session-mods', key: 'handover' } as const, null as Handover | null)
const documents = atom({ plugin: 'session-mods', key: 'documents' } as const, [] as Doc[])
const config = atom({ plugin: 'session-mods', key: 'config' } as const, {
  plansDirectory: null,
  handoverDir: null,
} as Config)
const tab = atom({ plugin: 'session-mods', key: 'tab' } as const, 'main' as Tab)
/** The session's overall topic, as the main agent names it with the session_title tool. */
const topic = atom({ plugin: 'session-mods', key: 'topic' } as const, null as string | null)
/** The session whose title is set, and the one reminded to set it: a title carried over through /clear or a reload belongs to another. */
const titled = atom({ plugin: 'session-mods', key: 'titled' } as const, { set: null, reminded: null } as { set: string | null; reminded: string | null })
const WRITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
/** Where documents are told apart, for the handover and plans folders it was read with. */
let docContext: { key: string; ctx: DocContext } | null = null
/** Main-loop calls that returned, possibly before the step that made them ended. */
const returned = new Set<string>()
let hasLinearApp = false
const home = atom({ plugin: 'session-mods', key: 'home' } as const, null as string | null)
const LINEAR_ID = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g
const ISSUE_ICON = { github: { glyph: '◉', color: '#3fb950' }, linear: { glyph: '◐', color: '#5e6ad2' } } as const

async function addEntry($: EngineInterface, agentId: string, entry: Entry) {
  await update($, agents, list =>
    list.map(a =>
      a.id === agentId
        ? { ...a, history: [...a.history, { ...entry, text: oneLine(entry.text, 400) }].slice(-HISTORY_CAP) }
        : a,
    ),
  )
}

/** Records one of a sub-agent's tool calls and its outcome in its history. */
async function logCall($: EngineInterface, agentId: string, e: ToolCallInput, ran: ToolCallResult) {
  await addEntry($, agentId, { kind: 'tool', text: describeCall(String(e.tool), e as unknown as Record<string, unknown>) })
  if (ran.deny !== undefined) await addEntry($, agentId, { kind: 'error', text: `denied: ${ran.deny}` })
  else if (ran.isError) await addEntry($, agentId, { kind: 'error', text: ran.text ?? 'failed' })
  else if (ran.text) await addEntry($, agentId, { kind: 'result', text: ran.text })
}

/**
 * A sub-agent's key in the pane: its id once started, before that its own draft's key, as a workflow run's agents
 * share one toolUseId. The spawn hook carries an open row over to the id.
 */
const agentKey = (a: Agent) => a.id ?? a.spawnKey ?? a.toolUseId

/** Marks the main-loop step a refused or failed call belongs to. */
async function flagStep($: EngineInterface, toolUseId: string, ran: ToolCallResult) {
  const flag: Step['flag'] = ran.deny !== undefined ? 'refused' : ran.isError ? 'failed' : undefined
  if (!flag) return
  const note = oneLine(ran.deny ?? ran.text ?? '', 160)
  await update($, steps, list => list.map((s): Step => (s.toolIds?.includes(toolUseId) ? { ...s, flag, note } : s)))
}

/** Adds the repository holding `dir` to those the Files and Git sections show, noting the linked worktree it lies in. */
async function trackRepo($: EngineInterface, dir: string) {
  const out = await $.process.run(['git', '-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])
  const [root = '', gitDir = '', commonDir = ''] = out.stdout.trim().split('\n')
  if (out.exitCode !== 0 || !root) return
  await update($, roots, list => (list.includes(root) ? list : [...list, root]))
  const common = commonDir || root
  const worktree = gitDir && commonDir && gitDir !== commonDir ? (root.split('/').pop() ?? root) : null
  const known = (await read($, workedRepos)).find(r => r.common === common)
  if (known) {
    if (known.worktree !== worktree) await update($, workedRepos, list => list.map(r => (r.common === common ? { ...r, worktree } : r)))
    return
  }
  const remote = await $.process.run(['git', '-C', root, 'remote', 'get-url', 'origin'])
  const slug = remote.exitCode === 0 ? repoOfRemote(remote.stdout) : null
  const name = slug?.split('/').pop() ?? (common.replace(/\/\.git\/?$/, '').split('/').pop() || root)
  await update($, workedRepos, list => (list.some(r => r.common === common) ? list : [...list, { common, slug, name, worktree }]))
}

/** Reads each tracked repository's changes, the repositories side by side, kept in their order. */
async function refreshFiles($: EngineInterface) {
  const since = Math.floor((await $.session.usage()).startedAt / 1000)
  const found = await Promise.all((await read($, roots)).map(root => changesOf(args => $.process.run(['git', '-C', root, ...args]), root, since)))
  const next = found.filter((repo): repo is RepoChanges => repo !== null)
  await update($, changes, () => next)
}

/** Marks a main-loop call as returned, so the step that made it can end. */
async function markReturned($: EngineInterface, toolUseId: string) {
  await update($, steps, list =>
    list.map(s => (s.toolIds?.includes(toolUseId) ? { ...s, doneIds: [...(s.doneIds ?? []), toolUseId] } : s)),
  )
}

/** Keeps the issue seen with the best rank, the first one on a tie. */
async function keep($: EngineInterface, next: TrackedIssue) {
  await update($, tracker, t => {
    const cur = t.issue
    if (cur?.key === next.key) return { ...t, issue: { ...next, rank: Math.min(cur.rank, next.rank) } }
    if (cur && cur.rank <= next.rank) return t
    return { ...t, issue: next }
  })
}

/** Keeps, per repository, the pull request seen with the best rank, the first one on a tie. */
async function keepPr($: EngineInterface, next: TrackedPr) {
  await update($, tracker, t => {
    const prs = t.prs ?? []
    const cur = prs.find(p => p.repo.toLowerCase() === next.repo.toLowerCase())
    if (!cur) return { ...t, prs: [...prs, next] }
    if (cur.number !== next.number && cur.rank <= next.rank) return t
    const kept = cur.number === next.number ? { ...next, rank: Math.min(cur.rank, next.rank) } : next
    return { ...t, prs: prs.map(p => (p === cur ? kept : p)) }
  })
}

/** Reads a GitHub issue or pull request and keeps it in its slot; `seen` skips one already read at that rank. */
async function noteGithub($: EngineInterface, ref: GithubRef, rank: number, seen?: Set<string>) {
  if (seen?.has(`${refKey(ref)}@${rank}`)) return
  seen?.add(`${refKey(ref)}@${rank}`)
  const jq = '{title,state,url:.html_url,isPr:(.pull_request!=null),merged:(.pull_request.merged_at!=null),draft:(.draft // false)}'
  const got = await $.process.run(['gh', 'api', `repos/${ref.repo}/issues/${ref.number}`, '--jq', jq])
  let data: { title?: string; state?: string; url?: string; isPr?: boolean; merged?: boolean; draft?: boolean } | null = null
  try {
    data = got.exitCode === 0 ? JSON.parse(got.stdout) : null
  } catch {
    data = null
  }
  if (!data && ref.type === null) return
  const isPr = data ? Boolean(data.isPr) : ref.type === 'pull'
  const url = data?.url ?? `https://github.com/${ref.repo}/${isPr ? 'pull' : 'issues'}/${ref.number}`
  if (isPr) {
    const state = data ? prState(data) : null
    await keepPr($, { repo: ref.repo, number: ref.number, title: data?.title ?? null, url, state, rank })
  } else {
    await keep($, { platform: 'github', key: `${ref.repo}#${ref.number}`, title: data?.title ?? null, url, appUrl: null, rank })
  }
}

async function noteLinear($: EngineInterface, ref: LinearRef, title: string | null, rank: number) {
  const mentioned = (await read($, tracker)).mentioned.includes(ref.id)
  const base = ref.workspace ? `linear.app/${ref.workspace}/issue/${ref.id}` : null
  await keep($, {
    platform: 'linear',
    key: ref.id,
    title: title ?? titleOfSlug(ref.slug),
    url: base && `https://${base}${ref.slug ? `/${ref.slug}` : ''}`,
    appUrl: ref.workspace ? `linear://${ref.workspace}/issue/${ref.id}` : null,
    rank: mentioned ? RANK.prompt : rank,
  })
}

/** Looks for the issues and pull requests a prompt names. */
async function scanPrompt($: EngineInterface, text: string, seen?: Set<string>) {
  const ids = text.match(LINEAR_ID) ?? []
  if (ids.length) await update($, tracker, t => ({ ...t, mentioned: [...new Set([...t.mentioned, ...ids])] }))
  for (const ref of findRefs(text, await read($, home))) {
    if (ref.platform === 'github') await noteGithub($, ref, ref.isBare ? RANK.mentioned : RANK.prompt, seen)
    else await noteLinear($, ref, null, RANK.prompt)
  }
}

/** Looks for an issue or pull request a `gh` command or a Linear tool worked on. */
async function scanCall($: EngineInterface, tool: string, input: Record<string, unknown>, ran: ToolCallResult, seen?: Set<string>) {
  if (ran.deny !== undefined || ran.isError) return
  if (tool === 'Bash' && typeof input.command === 'string') {
    const found = refsOfGh(input.command, ran.text ?? '', await read($, home))
    for (const ref of found?.refs ?? []) {
      if (ref.platform === 'github') await noteGithub($, ref, found!.rank, seen)
      else await noteLinear($, ref, null, found!.rank)
    }
  } else if (/linear/i.test(tool) && ran.text) {
    const issue = linearOfResult(ran.text)
    if (issue) await noteLinear($, issue.ref, issue.title, /create/i.test(tool) ? RANK.created : RANK.worked)
  }
}

/**
 * Finds the session's issue and pull request again from its whole transcript,
 * its prompts and calls in order: a plugin loaded mid-session missed the earlier ones.
 */
async function rescanTracker($: EngineInterface) {
  const messages = await $.session.messages()
  await update($, tracker, t => ({ ...t, issue: null, prs: [] }))
  const seen = new Set<string>()
  let lastDir: string | null = null
  for (const m of messages) {
    const text = m.role === 'user' && !m.toolResults?.length ? promptText(m.text) : null
    if (text) await scanPrompt($, text, seen)
    for (const call of m.toolUses) {
      if (call.text !== undefined) await scanCall($, call.tool, call.input, { text: call.text, isError: call.isError } as ToolCallResult, seen)
      const path = call.input.file_path
      const dir = typeof path === 'string' && path.startsWith('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : null
      if (dir && dir !== lastDir && !call.isError) {
        lastDir = dir
        await trackRepo($, dir)
      }
    }
  }
}

/** Reads the shown pull request's state again: it moves on GitHub. */
async function refreshPr($: EngineInterface) {
  for (const pr of (await read($, tracker)).prs ?? []) await noteGithub($, { platform: 'github', repo: pr.repo, number: pr.number, type: 'pull' }, pr.rank)
}

/** Where documents are told apart, read again once the handover or plans folder changes. */
async function contextOfDocs($: EngineInterface): Promise<DocContext> {
  const c = await read($, config)
  const dirs = [c.handoverDir ?? HANDOVER_DIR, c.plansDirectory ?? PLANS_DIR]
  const key = dirs.join('\n')
  if (docContext?.key === key) return docContext.ctx
  const out = await $.process.run(['sh', '-c', DOC_CONTEXT, 'sh', ...dirs])
  const ctx = docContextOf(out.stdout)
  if (ctx.home) docContext = { key, ctx }
  return ctx
}

/** Adds the Markdown files among `paths` changed since `since` (epoch seconds) that are documents, once each. */
async function keepDocs($: EngineInterface, paths: string[], since = 0) {
  const named = paths.filter(path => /\.md$/i.test(path))
  if (!named.length) return
  const ctx = await contextOfDocs($)
  const out = await $.process.run(['sh', '-c', WRITTEN_SINCE, 'sh', String(since), ...named])
  const found = writtenSpots(out.stdout).flatMap(spot => docOf(spot, ctx) ?? [])
  if (found.length) await addDocs($, found)
}

/** Adds documents, once each; one already listed takes the newer name (an artifact retitled). */
const addDocs = ($: EngineInterface, found: Doc[]) =>
  update($, documents, list => [...list.map(d => found.find(f => f.id === d.id) ?? d), ...found.filter(f => !list.some(d => d.id === f.id))])

/** The documents a call wrote: an artifact it published, an editing tool's Markdown file, or one a command names that changed since the session began. */
async function scanDocs($: EngineInterface, tool: string, input: Record<string, unknown>, ran: ToolCallResult) {
  if (ran.deny !== undefined || ran.isError) return
  if (tool === 'Artifact') {
    const art = artifactOf(input, ran.result)
    return art ? addDocs($, [art]) : undefined
  }
  const path = input.file_path ?? input.notebook_path
  if (WRITING_TOOLS.has(tool) && typeof path === 'string') return keepDocs($, [path])
  if (tool !== 'Bash' || typeof input.command !== 'string' || !/\.md\b/i.test(input.command)) return
  const named = docPaths(input.command, (await contextOfDocs($)).home)
  if (!named.length) return
  await keepDocs($, named, Math.floor((await $.session.usage()).startedAt / 1000))
}

/** The handover plugin's options as set in Claude Code's settings: what the next session will resolve, defaults aside. */
const handoverOptions = (settings: Record<string, unknown>): Record<string, unknown> => {
  const configs = settings.pluginConfigs as Record<string, { options?: Record<string, unknown> }> | undefined
  return configs?.['handover@fundrivendev']?.options ?? {}
}

const EMPTY_SITUATION: Situation = {
  topic: null,
  from: null,
  mergePlan: null,
  questions: [],
  proposed: [],
  register: null,
  workers: null,
  workersError: null,
  prs: {},
  prsError: null,
  readAt: null,
}
const situation = atom({ plugin: 'session-mods', key: 'situation' } as const, EMPTY_SITUATION)
const lastNote = atom({ plugin: 'session-mods', key: 'lastNote' } as const, null as string | null)

/** The topic's notes, or null when none names it. */
async function topicNotes($: EngineInterface, topic: string) {
  const out = await $.process.run(['sh', '-c', TOPIC_NOTES, 'sh', topic])
  return out.exitCode === 0 ? notesOf(out.stdout) : null
}

/** The Rex session `id`'s windows, or null when Rex does not answer. */
async function rexSession($: EngineInterface, id: string): Promise<RexSession | null> {
  const out = await $.process.run(['rex', 'window', 'ls', '-s', id, '--json'])
  return out.exitCode === 0 ? rexSessionOf(out.stdout) : null
}

/** The id of the Rex session that holds `block` (Rex 0.1.0-preview.25 exports REX_BLOCK without REX_SESSION), or undefined, as an unset REX_SESSION. */
async function rexSessionOfBlock($: EngineInterface, block: string): Promise<string | undefined> {
  const out = await $.process.run(['rex', '--autostart=false', 'block', 'inspect', block, '--json'])
  if (out.exitCode !== 0) return undefined
  try {
    const id = (JSON.parse(out.stdout) as { session_id?: unknown }).session_id
    return typeof id === 'string' && id ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Reads the Situation section anew: the topic (the Rex session's label when a note names it, else the `topic:` of
 * the last notes document the session read or wrote), its notes, and the Rex session's other tabs.
 */
/** The latest refreshSituation call: an older one that finishes after it drops its result. */
let situationRun = 0

/** The `situation` option: off (its default), the section is neither drawn nor read. Set by `register`. */
let situationOn = false
/** The `panel` option: on (its default), the pane opens and records the session; off, none of its hooks run and the bar stands alone. Set by `register`. */
let panelOn = true
/** The `rename` option: on (its default), the session's title also names the session (`/rename`), and the agent gets the session_title tool and its reminder. Off, the title only heads the pane, so another tool can own the session's name. Set by `register`. */
let renameOn = true

async function refreshSituation($: EngineInterface) {
  if (!situationOn) return
  const run = ++situationRun
  const ownBlock = await $.env.get('REX_BLOCK')
  const rexId = (await $.env.get('REX_SESSION')) || (ownBlock ? await rexSessionOfBlock($, ownBlock) : undefined)
  const own = rexId ? await rexSession($, rexId) : null
  let topic: string | null = null
  let from: Situation['from'] = null
  let notes = isTopic(own?.label) ? await topicNotes($, own.label) : null
  if (notes && own?.label) [topic, from] = [own.label, 'rex']
  if (!topic) {
    const path = await read($, lastNote)
    if (path) {
      const head = await $.process.run(['sh', '-c', NOTE_HEAD, 'sh', path])
      const named = head.exitCode === 0 ? frontMatterOf(head.stdout).topic : undefined
      if (isTopic(named)) [topic, from, notes] = [named, 'notes', await topicNotes($, named)]
    }
  }
  if (!topic) {
    const at = await $.clock.now()
    if (run === situationRun) await update($, situation, () => ({ ...EMPTY_SITUATION, readAt: at }))
    return
  }
  let rex = from === 'rex' ? own : null
  let workersError: string | null = null
  if (!rex && rexId !== undefined) {
    const all = await $.process.run(['rex', 'ls', '--json'])
    const id = all.exitCode === 0 ? rexSessionLabelled(all.stdout, topic) : null
    if (all.exitCode !== 0) workersError = 'terminal sessions unreachable'
    else if (id) rex = await rexSession($, id)
  }
  if (rexId === undefined && !rex) workersError = 'not in a terminal session'
  const shown = rex
  const workers = shown
    ? await Promise.all(
        shown.windows
          .filter(w => !(ownBlock && w.blocks.includes(ownBlock)))
          .map(async w => {
            const screen = w.block ? await $.process.run(['rex', 'capture', '-s', shown.session_id, '-b', w.block, '--trim']) : null
            return workerOf(w.label || w.id, screen?.exitCode === 0 ? screen.stdout.split('\n').slice(-80).join('\n') : '')
          }),
      )
    : null
  const found = fromNotes(notes ?? [])
  const at = await $.clock.now()
  if (run === situationRun) await update($, situation, s => ({ ...s, ...found, topic, from, workers, workersError, readAt: at }))
}

/** Reads each merge-plan pull request's state and checks from GitHub. */
async function refreshSituationPrs($: EngineInterface) {
  if (!situationOn) return
  const urlsOf = (sit: Situation) => [...new Set(sit.mergePlan?.rows.flatMap(r => r.prs.map(p => p.url)) ?? [])]
  const urls = urlsOf(await read($, situation))
  if (!urls.length) {
    await update($, situation, s => ({ ...s, prs: {}, prsError: null }))
    return
  }
  const got = await Promise.all(urls.map(async url => [url, prLiveOf((await $.process.run(['gh', 'pr', 'view', url, '--json', 'state,isDraft,statusCheckRollup', '--jq', PR_JQ])).stdout)] as const))
  const read_ = got.filter((g): g is readonly [string, NonNullable<(typeof g)[1]>] => g[1] !== null)
  // A plan changed while gh answered: its own read, started since, writes its states.
  await update($, situation, s =>
    urlsOf(s).join(' ') !== urls.join(' ')
      ? s
      : {
          ...s,
          prs: Object.fromEntries(read_),
          prsError: read_.length === 0 ? 'gh unreachable' : null,
        },
  )
}

/** Notes the last notes document a call read or wrote; a new one is read at once while the session has no topic. */
async function noteNotes($: EngineInterface, tool: string, input: Record<string, unknown>) {
  if (!situationOn) return
  const named = ['Read', 'Edit', 'MultiEdit', 'Write'].includes(tool) ? input.file_path : tool === 'Bash' ? input.command : null
  const path = typeof named === 'string' ? notesPathsIn(named).at(-1) : undefined
  if (!path || path === (await read($, lastNote))) return
  await update($, lastNote, () => path)
  if ((await read($, situation)).from !== 'rex') void refreshSituation($).then(() => refreshSituationPrs($)).catch(() => undefined)
}

/** The values the pane reads from Claude Code's settings and the environment, as set. */
async function readConfig($: EngineInterface) {
  const settings = (await $.settings.read().catch(() => ({}))) as Record<string, unknown>
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const plansDirectory = text(settings.plansDirectory)
  const handoverDir = text(handoverOptions(settings).handover_dir)
  await update($, config, c => ({ ...c, plansDirectory, handoverDir }))
}

/** Asks the handover plugin for this session's handover state; it computes it, the pane only renders it. */
async function readHandover($: EngineInterface) {
  const next = await handoverOf(sid => $.process.run(['sh', '-c', HANDOVER_STATE, 'sh', sid]), await $.session.id())
  await update($, handover, () => next)
  if (next.written) await keepDocs($, [next.written.path])
}

/** How long the handover plugin's SessionStart hook may take to load the handover (its timeout, plus a margin). */
const LOAD_WAIT_MS = 190_000

/**
 * Waits for the session that followed `cleared` to have loaded its handover:
 * the handover plugin records `loaded_from` in the new session's state once
 * its SessionStart hook has put the handover in the context.
 */
async function waitForLoad($: EngineInterface, cleared: string): Promise<boolean> {
  const sleep = (ms: number) => new Promise<void>(resolve => $.clock.after(ms, () => resolve()))
  const start = await $.clock.now()
  while ((await $.clock.now()) - start < LOAD_WAIT_MS) {
    if ((await $.session.id()) !== cleared) {
      await readHandover($)
      if ((await read($, handover))?.loaded) return true
    }
    await sleep(1000)
  }
  return false
}

/**
 * Starts the next session from the handover: copies the resume message, runs
 * `/clear` (the handover plugin loads the handover into the new session),
 * waits for the handover to load, then enters the message in the prompt box
 * and, when `isSent`, sends it; left in the box when the handover does not load.
 */
async function startNext($: EngineInterface, resume: string | null, surface: UiCopyArgs['surface'], isSent: boolean) {
  const text = resume?.trim()
  if (text) await $.ui.copy({ text, surface })
  const cleared = await $.session.id()
  await $.command.run({ command: 'clear' })
  if (!text) return
  const isLoaded = await waitForLoad($, cleared)
  await $.prompt.fill({ text })
  if (!isLoaded) $.ui.toast('The handover did not load: the resume message waits in the prompt box.')
  else if (isSent) {
    await $.prompt.submit({ text })
    await $.prompt.fill({ text: '' })
  }
}

/** A session started from a handover takes the handover's title at once, until the agent names it. */
async function titleFromHandover($: EngineInterface) {
  const sid = await $.session.id()
  const title = (await read($, titled)).set === sid ? null : cleanTitle((await read($, handover))?.loaded?.title ?? '')
  if (!title) return
  await update($, titled, t => ({ ...t, set: sid }))
  await update($, topic, () => title)
  if (!renameOn) return
  const canRename = (await $.command.list()).some(c => c.name === 'rename')
  if (canRename) void $.command.run({ command: 'rename', args: title }).catch(() => undefined)
}

const TITLE_TOOL = 'session_title'
const TITLE_TOOL_ID = `mcp__session-mods__${TITLE_TOOL}`
const TITLE_TOOL_DESCRIPTION = `Sets this session's title: its overall topic in 3 to 7 words, in the language of the person's prompts. It heads the session panel and names the session (/resume, the terminal tab), so the person can tell sessions apart at a glance.
Call it once the first task is clear, then only when what the session is about changes significantly (a new task, not a new step of the same one). Never call it every turn.`

/** Added once to a session's first typed prompt while it has no title of its own: the name the terminal tab shows may be the previous session's. */
const TITLE_REMINDER = `This session has no title of its own yet (the terminal tab may still show the previous session's). Call ${TITLE_TOOL} once the task is clear.`

async function finish($: EngineInterface, agentId: string, answer?: string) {
  const now = await $.clock.now()
  await update($, agents, list =>
    list.map(a => {
      if (a.id !== agentId || a.endedAt !== null) return a
      const history = answer ? [...a.history, { kind: 'say' as const, text: oneLine(answer, 400) }] : a.history
      return { ...a, endedAt: now, history: history.slice(-HISTORY_CAP) }
    }),
  )
}

/** The pane's tick, shared by its session start and its drawing. */
let ticker: { cancel: () => void } | null = null

/** The pane's work at session start, before `register` lets the chain go on. */
export async function startPanel($: StartArgs[0], e: StartArgs[1]): Promise<void> {
  await update($, expanded, () => null)
  await update($, view, () => 'overview')
  await $.command.register({ name: 'session-panel', description: 'Open the session overview pane' })
  if (renameOn) await $.tool
    .register({
    name: TITLE_TOOL,
    description: TITLE_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'The overall topic, 3 to 7 words, no final period' } },
      required: ['title'],
    },
  })
    .catch(() => undefined)
  void $.ui.open({ id: PANE, title: TITLE, columns: DOCK_COLUMNS })
  ticker?.cancel()
  let ticks = 0
  ticker = $.clock.every(1000, () => {
    ticks++
    if (ticks % 5 === 0) void readHandover($).then(() => titleFromHandover($))
    if (ticks % 30 === 0) void readConfig($)
    if (ticks % 60 === 0) void refreshPr($)
    if (ticks % 30 === 0) void refreshSituation($).then(() => (ticks % 60 === 0 ? refreshSituationPrs($) : undefined)).catch(() => undefined)
    $.ui.invalidate('ui.render')
  })
  const remote = await $.process.run(['git', '-C', e.cwd, 'remote', 'get-url', 'origin'])
  await update($, home, () => (remote.exitCode === 0 ? repoOfRemote(remote.stdout) : null))
  hasLinearApp = (await $.process.run(['test', '-d', '/Applications/Linear.app'])).exitCode === 0
  await readHandover($)
  await titleFromHandover($)
  await readConfig($)
  await trackRepo($, e.cwd)
  await refreshFiles($)

  if ((await read($, prompts)).length === 0) {
    const typed = (await $.session.messages())
      .filter(m => m.role === 'user' && !m.toolResults?.length)
      .map(m => promptText(m.text))
      .filter((text): text is string => text !== null)
    if (typed.length) await update($, prompts, () => typed.map(text => ({ text, at: null })))
  }
  await rescanTracker($)
  void refreshSituation($).then(() => refreshSituationPrs($)).catch(() => undefined)
}

/** The pane's `turn.step` hook, which `register` wraps in the bar's work. */
export async function* stepPanel($: StepArgs[0], e: StepArgs[1], next: StepArgs[2]) {
  const agentId = e.agentId
  const stepId = `${e.turnId}:${e.index}`
  if (!agentId) {
    await update($, steps, list => [...list, { id: stepId, label: 'Thinking…', isDone: false }].slice(-STEPS_CAP))
  }

  const thinking = new Map<number, string>()
  const text = new Map<number, string>()
  const toolIds: string[] = []
  let live = 'Thinking…'
  const stream = next(e)
  let item = await stream.next()
  while (!item.done) {
    const chunk = item.value
    if (chunk.kind === 'thinking') thinking.set(chunk.index, (thinking.get(chunk.index) ?? '') + chunk.text)
    if (chunk.kind === 'text') text.set(chunk.index, (text.get(chunk.index) ?? '') + chunk.text)
    if (chunk.kind === 'tool') toolIds.push(chunk.id)
    if (!agentId) {
      const label =
        chunk.kind === 'tool'
          ? `${chunk.name}…`
          : lastSentence([...(chunk.kind === 'text' ? text : thinking).values()].join(' ')) ?? live
      if (label !== live) {
        live = label
        await update($, steps, list => list.map(s => (s.id === stepId ? { ...s, label } : s)))
      }
    }
    yield chunk
    item = await stream.next()
  }
  const result = item.value

  const thought = [...thinking.values()].join(' ').trim()
  const said = [...text.values()].join(' ').trim()
  if (agentId) {
    if (thought) await addEntry($, agentId, { kind: 'think', text: thought })
    if (said) await addEntry($, agentId, { kind: 'say', text: said })
  } else {
    const calls = result.toolUses.map(use =>
      intentOf(use.name, typeof use.input === 'object' && use.input !== null ? (use.input as Record<string, unknown>) : {}),
    )
    const label =
      (calls.length && calls.map(c => c.what).join(' · ')) || (thought && headline(thought)) || (said && headline(said)) || 'Answered'
    const how = calls.map(c => c.how).filter(Boolean).join(' · ') || undefined
    const why = calls.length && thought ? headline(thought) : undefined
    await update($, steps, list => {
      const index = list.findIndex(s => s.id === stepId)
      const earlier = list.slice(Math.max(0, index - 3), index)
      const same = calls.length ? earlier.reverse().find(s => s.label === label && s.how === how) : undefined
      const repeats = same ? (same.repeats ?? 1) + 1 : undefined
      return list.map(s =>
        s.id === stepId
          ? { ...s, label, how, why, toolIds, doneIds: toolIds.filter(id => returned.has(id)), isDone: true, ...(repeats ? { flag: 'repeat' as const, repeats } : {}) }
          : s,
      )
    })
  }

  return result
}

export const register: Register = (on, options) => {
  panelOn = options.panel !== false
  situationOn = options.situation === true
  renameOn = options.rename !== false
  if (panelOn) {

    on('command.run', { command: 'session-panel' }, async $ => {
      await update($, expanded, () => null)
      await update($, view, () => 'overview')
      await update($, tab, () => 'main')
      await $.ui.open({ id: PANE, title: TITLE, focus: true, columns: DOCK_COLUMNS })
      void $.ui.scroll({ in: PANE, to: 'start' }).catch(() => undefined)
      return { text: 'Session panel opened.' }
    })

    on('prompt.submit', async ($, e, next) => {
      const text = e.origin.kind === 'composer' ? promptText(e.text) : null
      if (text) {
        const at = await $.clock.now()
        await update($, prompts, list => [...list, { text, at }])
        await scanPrompt($, text)
        const sid = await $.session.id()
        const t = await read($, titled)
        if (renameOn && t.set !== sid && t.reminded !== sid) {
          await update($, titled, cur => ({ ...cur, reminded: sid }))
          return next({ ...e, context: [...(e.context ?? []), TITLE_REMINDER] })
        }
      }
      return next(e)
    })

    let spawnSeq = 0
    on('agent.spawn', async ($, e, next) => {
      const now = await $.clock.now()
      const draft: Agent = {
        id: null,
        toolUseId: e.tool_use_id,
        spawnKey: `${now}:${++spawnSeq}`,
        description: e.description,
        type: e.subagentType,
        prompt: e.prompt,
        model: null,
        isBackground: e.background,
        isTeammate: Boolean(e.isTeammate),
        startedAt: now,
        endedAt: null,
        history: [],
      }
      await update($, agents, list => [...list, draft])
      let spawned: Awaited<ReturnType<typeof next>> | undefined
      try {
        spawned = await next(e)
        return spawned
      } finally {
        // Also when the spawn throws: the draft would otherwise stay running, with no id to finish it by.
        await update($, agents, list =>
          list.flatMap(a => {
            if (a.spawnKey !== draft.spawnKey) return [a]
            if (!spawned || spawned.deny !== undefined || !spawned.agentId) return []
            return [{ ...a, id: spawned.agentId, model: spawned.model }]
          }),
        )
        // A row opened while starting stays open under the id it now goes by, or closes with its dropped draft.
        const id = spawned?.deny === undefined ? spawned?.agentId : undefined
        await update($, expanded, cur => (cur === draft.spawnKey ? (id ?? null) : cur))
      }
    })

    let refresh: { cancel: () => void } | null = null
    /** The title the agent set, given to `/rename` once its turn ends: a command run from a tool call would wait on that turn. */
    let renaming: string | null = null
    /** Hand over now was pressed: hidden until the handover is under way. */
    let triggered = false
    /** Start next session was pressed: one launch per handover. */
    let launched: string | null = null
    /** Go AFK was pressed: the goal field shows until it is sent or cancelled. */
    let afkEditing = false
    /** AFK mode was asked on or off, and when: the button waits for the handover state to follow, 2 minutes at most. */
    let afkAsked: { on: boolean; at: number } | null = null

    on('tool.call', async ($, e, next) => {
      const agentId = e.agentId
      const ran = await next(e)
      const tool = String(e.tool)
      const input = e as unknown as Record<string, unknown>
      if (EDITING_TOOLS.has(tool)) {
        const path = input.file_path
        if (typeof path === 'string' && path.includes('/')) await trackRepo($, path.slice(0, path.lastIndexOf('/')) || '/')
        refresh?.cancel()
        refresh = $.clock.after(400, () => void refreshFiles($))
      }
      if (agentId) await logCall($, agentId, e, ran)
      else {
        returned.add(e.tool_use_id)
        await flagStep($, e.tool_use_id, ran)
        await markReturned($, e.tool_use_id)
      }
      await scanCall($, tool, input, ran)
      await scanDocs($, tool, input, ran)
      if (!agentId) await noteNotes($, tool, input)
      return ran
    })

    on('tool.call', { tool: TITLE_TOOL_ID }, async ($, e) => {
      const title = cleanTitle(String((e as unknown as Record<string, unknown>).title ?? ''))
      if (!title) return { deny: 'An empty title: give the overall topic in 3 to 7 words.' }
      if (!renameOn) return { deny: 'The session-mods rename option is off: another tool names this session.' }
      await update($, topic, () => title)
      const sid = await $.session.id()
      await update($, titled, t => ({ ...t, set: sid }))
      renaming = title
      const said = `Session title set: ${title}`
      return { result: said as never, text: said }
    })

    on('turn.complete', async ($, e, next) => {
      const title = e.agentId ? null : renaming
      if (title) {
        renaming = null
        const canRename = (await $.command.list()).some(c => c.name === 'rename')
        if (canRename) void $.command.run({ command: 'rename', args: title }).catch(() => undefined)
      }
      if (e.agentId && !(await read($, agents)).find(a => a.id === e.agentId)?.isTeammate) {
        await finish($, e.agentId, e.answer)
      }
      return next(e)
    })

    on('classic.SubagentStop', async ($, e, next) => {
      await finish($, e.agent_id)
      return next(e)
    })

    on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
      const { Box, Text, Button, Link, Input } = $.ui.resolve(e)
      const [now, all, done, open, isStepsOpen, repos, stored, shown, t, ho, repoList, written, conf, usage, shownTab, title] = await Promise.all([
        $.clock.now(),
        read($, agents),
        read($, steps),
        read($, expanded),
        read($, stepsOpen),
        read($, changes),
        read($, prompts),
        read($, view),
        read($, tracker),
        read($, handover),
        read($, workedRepos),
        read($, documents),
        read($, config),
        $.session.usage(),
        read($, tab),
        read($, topic),
      ])
      const typed = stored.map(promptOf)
      const sit = await read($, situation)
      const lastPrompt = typed.at(-1)
      const running = all.filter(a => a.endedAt === null)
      const finished = all.filter(a => a.endedAt !== null)
      /** What a sub-agent is doing now: its last call, else its last thought or words. */
      const currentTask = (a: Agent) => {
        const last = a.history.findLast(entry => entry.kind !== 'result')
        return last ? last.text : 'starting…'
      }
      const kindOf = (a: Agent) => (a.isTeammate ? 'teammate' : a.isBackground ? 'background' : 'sub-agent')

      /** An action lights in its colour under the pointer; each is its own hover group. */
      const hot = (key: string, color: string = ACTION) => ({ scope: key.slice(-64), color })
      /** A link underlines under the pointer, alone: its Text stands outside any other Text. */
      const link = (key: string, href: string, label: RenderElement | string, color?: string) => (
        <Text key={`link:${key}`} wrap="truncate-end" color={color} hover={{ scope: `link:${key}`.slice(-64), underline: true }}>
          {typeof label === 'string' ? <Link href={href} label={label} /> : <Link href={href}>{label}</Link>}
        </Text>
      )

      const section = (title: string) => (
        <Text bold color="claude">
          {title}
        </Text>
      )

      /** Opens or closes a sub-agent, its heading brought to the top of the pane. */
      const toggleAgent = async (key: string) => {
        await update($, expanded, cur => (cur === key ? null : key))
        await $.ui.scroll({ to: { key: `agent:${key}` }, block: 'start' }).catch(() => undefined)
      }

      const card = (a: Agent, isDone: boolean) => {
        const key = agentKey(a)
        const isOpen = open === key
        const history = a.history.slice(isOpen ? -OPEN_HISTORY : -3)
        const earlier = a.history.length - history.length
        const prompt = a.prompt.length > OPEN_PROMPT ? `${a.prompt.slice(0, OPEN_PROMPT - 1)}…` : a.prompt
        const elapsed = duration((a.endedAt ?? now) - a.startedAt)
        return (
          <Box key={key} flexDirection="column" marginBottom={1}>
            <Button
              key={`agent:${key}`}
              label={`${isOpen ? '▾' : '▸'} ${a.description}`}
              plain
              dimColor={isDone}
              hover={hot(`agent:${key}`)}
              onPress={() => toggleAgent(key)}
            />
            <Text dimColor wrap="truncate-end">
              {a.type}
              {a.model ? ` · ${prettyModel(a.model)}` : ''} · {elapsed}
              {a.isBackground ? ' · bg' : ''}
            </Text>
            <Text dimColor={isDone} italic wrap={isOpen ? 'wrap' : 'truncate-end'}>
              {isOpen ? prompt : oneLine(a.prompt, 200)}
            </Text>
            {earlier > 0 && <Text dimColor>… {earlier} earlier</Text>}
            {history.map((entry, index) => (
              <Text
                key={`agent:${key}:${earlier + index}`}
                dimColor={isDone || entry.kind === 'result' || entry.kind === 'think'}
                color={entry.kind === 'error' ? 'error' : undefined}
                wrap={isOpen ? 'wrap' : 'truncate-end'}
              >
                {entry.kind === 'tool' ? '› ' : entry.kind === 'think' ? '∴ ' : entry.kind === 'result' ? '  ⎿ ' : entry.kind === 'error' ? '✗ ' : '“ '}
                {entry.text}
              </Text>
            ))}
            {isOpen && (
              <Button key={`agent:${key}:close`} label="▴ Collapse" plain dimColor hover={hot(`agent:${key}:close`)} onPress={() => toggleAgent(key)} />
            )}
          </Box>
        )
      }

      const last = done[done.length - 1]
      const current = last && isRunning(last) ? last : null
      const completed = current ? done.slice(0, -1) : done
      const shownSteps = isStepsOpen ? done : [...completed.slice(-DONE_SHOWN), ...(current ? [current] : [])]
      const folded = done.length - shownSteps.length
      const hidden = done.slice(0, folded)
      const foldedIssues = (['refused', 'failed', 'repeat'] as const)
        .map(flag => [flag, hidden.filter(s => s.flag === flag).length] as const)
        .filter(([, n]) => n > 0)
        .map(([flag, n]) => ` · ${n} ${flag === 'repeat' ? 'repeated' : flag}`)
        .join('')

      const issueHref = t.issue && (e.surface === 'terminal' && hasLinearApp && t.issue.appUrl ? t.issue.appUrl : t.issue.url)
      const prs = t.prs ?? []
      const sameRepo = (slug: string | null, pr: TrackedPr) => slug !== null && pr.repo.toLowerCase() === slug.toLowerCase()
      /** One block per repository worked on, then one per pull request worked on in a repository not checked out here. */
      const repoBlocks = (): RepoBlock[] => [
        ...repoList.map(r => ({ key: r.common, name: r.name, pr: prs.find(p => sameRepo(r.slug, p)) ?? null, worktree: r.worktree, isLocal: true })),
        ...prs
          .filter(p => !repoList.some(r => sameRepo(r.slug, p)))
          .map(p => ({ key: p.repo, name: p.repo.split('/').pop() ?? p.repo, pr: p, worktree: null, isLocal: false })),
      ]
      /** A repository: its pull request, linked in its state's colour, the state kept whatever the width; beneath, its worktree. */
      const repoBlock = (b: RepoBlock) => {
        const color = b.pr?.state ? PR_COLOR[b.pr.state] : '#a5adce'
        return (
          <Box key={`repo:${b.key}`} flexDirection="column" marginTop={1}>
            <Box flexDirection="row">
              <Box flexShrink={0}>
                <Text>⎇ {b.name} </Text>
              </Box>
              {b.pr ? link(`pr:${b.key}`, b.pr.url, `#${b.pr.number}${b.pr.title ? ` ${b.pr.title}` : ''}`, color) : <Text dimColor> no pull request yet</Text>}
              {b.pr?.state && (
                <Box flexShrink={0}>
                  <Text color={color}>  {b.pr.state}</Text>
                </Box>
              )}
            </Box>
            {b.isLocal &&
              (b.worktree ? (
                <Text color="#81c8be" wrap="truncate-end">
                  {'  '}▣ {b.worktree}
                </Text>
              ) : (
                <Text dimColor>{'  '}main checkout</Text>
              ))}
          </Box>
        )
      }
      const issueSection = () => (
        <Box flexDirection="row" marginBottom={1}>
          {section('Issue')}
          <Text>  </Text>
          {t.issue ? (
            <Box flexDirection="row" flexShrink={1}>
              <Text color={ISSUE_ICON[t.issue.platform].color}>{ISSUE_ICON[t.issue.platform].glyph} </Text>
              {issueHref ? link('issue', issueHref, t.issue.title ?? t.issue.key) : <Text wrap="truncate-end">{t.issue.title ?? t.issue.key}</Text>}
            </Box>
          ) : (
            <Text dimColor>no issue</Text>
          )}
        </Box>
      )
      const gitSection = (blocks: RepoBlock[]) =>
        blocks.length === 0 ? (
          <Box flexDirection="row" marginBottom={1}>
            {section('Git')}
            <Text dimColor>  no repository yet</Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginBottom={1}>
            {section('Git')}
            {blocks.map(repoBlock)}
          </Box>
        )

      /** A handover file by its title, linked, then greyed its length and last change; `none` without one. */
      const handoverFile = (label: string, f: HandoverFile | null) => {
        const meta = f && fileMeta(f.lines, f.modifiedAt)
        return (
          <Box flexDirection="row">
            <Text dimColor>{label} </Text>
            {f ? link(`handover:${label}`, `file://${f.path}`, f.title ?? f.path.split('/').pop() ?? f.path) : <Text dimColor>none</Text>}
            {meta && <Text dimColor wrap="truncate-end"> ({meta})</Text>}
          </Box>
        )
      }

      /** A button of the Handover section: its emoji, label and colour, and what a press does. */
      type Action = {
        key: string
        emoji: string
        label: string
        color: string
        autoFocus?: true
        onPress: (press: { surface: UiCopyArgs['surface'] }) => unknown
      }
      /** One action as a pill: a round border in its colour around its emoji and label. */
      const actionButton = (a: Action) => (
        <Box key={`${a.key}:box`} borderStyle="round" borderColor={a.color} paddingX={1} flexShrink={0}>
          <Text>{a.emoji} </Text>
          <Button key={a.key} label={a.label} plain autoFocus={a.autoFocus} hover={{ color: a.color }} onPress={press => a.onPress(press)} />
        </Box>
      )
      /** Related actions side by side on one row, after the line they act on when there is one, wrapping where the pane is too narrow. */
      const actionRow = (key: string, actions: Action[], lead?: RenderElement) => (
        <Box key={key} flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
          {lead}
          {actions.map(actionButton)}
        </Box>
      )

      /** AFK mode: its button for the Handover row of actions, and its line (on with its goal, the goal field, a press under way, or why it cannot be). */
      const afkParts = (): { action: Action | null; block: RenderElement | null } => {
        const afk = afkState(ho!)
        if (afkAsked && (afkAsked.on === (afk.kind === 'on') || now - afkAsked.at > 120_000)) afkAsked = null
        const ask = async (isOn: boolean, args: string) => {
          afkAsked = { on: isOn, at: now }
          afkEditing = false
          $.ui.invalidate('ui.render')
          await $.command.run({ command: 'handover:afk', args })
        }
        if (afk.kind === 'unavailable')
          return {
            action: null,
            block: (
              <Box key="afk" marginTop={1}>
                <Text dimColor wrap="wrap">
                  {afk.why}.
                </Text>
              </Box>
            ),
          }
        if (afkAsked)
          return {
            action: null,
            block: (
              <Box key="afk" marginTop={1}>
                <Text color={AFK.on.color}>{afkAsked.on ? 'Turning AFK on…' : 'Turning AFK off…'}</Text>
              </Box>
            ),
          }
        if (afk.kind === 'on') {
          const off: Action = { ...AFK.off, onPress: () => ask(false, 'off') }
          return {
            action: null,
            block: (
              <Box key="afk" flexDirection="column" marginTop={1}>
                {actionRow(
                  'afk:line',
                  [off],
                  <Text color={AFK.on.color} wrap="wrap">
                    {AFK.on.emoji} {afkLine(afk.until)}
                  </Text>,
                )}
                <Text dimColor italic wrap="wrap">
                  {afk.goal}
                </Text>
              </Box>
            ),
          }
        }
        if (afkEditing)
          return {
            action: null,
            block: (
              <Box key="afk" flexDirection="row" flexWrap="wrap" columnGap={1} marginTop={1}>
                <Input
                  key={AFK.input}
                  label="AFK goal "
                  placeholder={AFK.placeholder}
                  submitLabel="go AFK"
                  autoFocus
                  onSubmit={value => {
                    const goal = afkGoal(value)
                    if (goal) void ask(true, goal)
                  }}
                />
                <Button
                  key="afk:cancel"
                  label="cancel"
                  plain
                  dimColor
                  onPress={() => {
                    afkEditing = false
                    $.ui.invalidate('ui.render')
                  }}
                />
              </Box>
            ),
          }
        return {
          action: {
            ...AFK.on,
            onPress: () => {
              afkEditing = true
              $.ui.invalidate('ui.render')
              // A press leaves the keys in the prompt: the goal typed next would go out as a plain prompt.
              void $.ui
                .open({ id: PANE, title: TITLE, focus: true, columns: DOCK_COLUMNS })
                .then(() => $.ui.focus({ requestId: PANE, key: AFK.input }))
                .catch(() => undefined)
            },
          },
          block: null,
        }
      }

      const handoverRows = (() => {
        if (!ho) return [<Text dimColor>Not read yet.</Text>]
        if (ho.unknown) return [<Text dimColor wrap="wrap">Handover state unknown: {ho.unknown}.</Text>]
        if (!ho.isOn) return [<Text dimColor>The handover plugin is off in this session.</Text>]
        const status = handoverStatus(ho, usage.context.tokens ?? 0)
        const phase = handoverPhase(ho, usage.context.tokens ?? 0)
        const isStopped = ho.written !== null && current === null
        if (ho.written || ho.isWriting) triggered = false
        const isTriggerable = !ho.written && !ho.isWriting && !triggered && !isPastTrigger(ho, usage.context.tokens ?? 0)
        const launch = async (isSent: boolean, surface: UiCopyArgs['surface']) => {
          if (!ho.written || launched === ho.written.path) return
          launched = ho.written.path
          $.ui.invalidate('ui.render')
          await startNext($, ho.resume, surface, isSent)
        }
        const statusLine = phase ? (
          <Text color={PHASES[phase].color}>{phaseLine(phase, now)}</Text>
        ) : (
          <Text color={status.color}>
            ✋{' '}
            {status.marks
              ? status.marks.map((m, i) => (
                  <Text key={m.name} dimColor={m.isPassed}>
                    {i > 0 ? ' · ' : ''}
                    {markText(m)}
                  </Text>
                ))
              : status.text}
          </Text>
        )
        const afk = afkParts()
        const byKey: Record<string, Action> = {
          [TRIGGER_NOW.key]: {
            ...TRIGGER_NOW,
            onPress: async () => {
              triggered = true
              $.ui.invalidate('ui.render')
              await $.command.run({ command: 'handover:trigger' })
            },
          },
          ...Object.fromEntries(
            NEXT_ACTIONS.map(a => [
              a.key,
              {
                ...a,
                label: launched === ho.written?.path ? 'Starting…' : a.label,
                autoFocus: a.isSent ? true : undefined,
                onPress: (press: { surface: UiCopyArgs['surface'] }) => launch(a.isSent, press.surface),
              },
            ]),
          ),
          ...(afk.action ? { [afk.action.key]: afk.action } : {}),
        }
        const actions = handoverActions({ isTriggerable, isStopped, hasResume: Boolean(ho.resume), isAfkOffered: afk.action !== null }).flatMap(k => byKey[k] ?? [])
        return [
          statusLine,
          ...(ho.written ? [handoverFile('written', ho.written)] : []),
          ...(actions.length > 0
            ? [
                <Box key="handover:actions" flexDirection="column" marginTop={1}>
                  {actionRow('handover:row', actions)}
                  {isStopped && ho.resume && (
                    <Text dimColor italic wrap="wrap">
                      {ho.resume}
                    </Text>
                  )}
                </Box>,
              ]
            : []),
          ...(afk.block ? [afk.block] : []),
        ]
      })()

      const tabPill = (key: Tab, label: string) => (
        <Box key={`tab:${key}:box`} borderStyle="round" borderColor={shownTab === key ? '#8caaee' : '#51576d'} paddingX={1}>
          <Button
            key={`tab:${key}`}
            label={label}
            plain
            dimColor={shownTab !== key}
            hover={hot(`tab:${key}`)}
            onPress={async () => {
              await update($, view, () => 'overview')
              await update($, tab, () => key)
            }}
          />
        </Box>
      )

      /** The session's title on a line of its own; beneath, the tabs and a close mark wide enough to click. */
      const header = (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color="claude" wrap="wrap">
            {title ?? TITLE}
          </Text>
          <Box flexDirection="row" alignItems="center" columnGap={1}>
            {tabPill('main', 'Main')}
            {tabPill('misc', 'Misc')}
            {tabPill('config', 'Config')}
            {tabPill('help', 'Help')}
            <Box flexGrow={1} />
            <Box key="close:box" borderStyle="round" borderColor="#51576d" paddingX={1} flexShrink={0}>
              <Button
                key="close"
                label=" ✕ "
                plain
                hover={{ color: '#e78284' }}
                onPress={() => $.ui.close({ id: PANE }).catch(() => undefined)}
              />
            </Box>
          </Box>
        </Box>
      )

      if (shown === 'prompts') {
        return (
          <Box flexDirection="column" paddingX={1}>
            {header}
            <Button key="prompts:back" label="← Overview" plain hover={hot('prompts:back')} onPress={() => update($, view, () => 'overview')} />
            {section(`Prompts · ${typed.length}`)}
            {typed.map((p, index) => (
              <Box key={`prompt:${index}`} flexDirection="column" marginBottom={1}>
                <Text dimColor>
                  #{index + 1}
                  {p.at !== null ? ` · ${clockTime(p.at)}` : ''}
                </Text>
                <Text wrap="wrap">{p.text}</Text>
              </Box>
            ))}
          </Box>
        )
      }

      const agentLine = (a: Agent, isDone: boolean) => {
        const key = agentKey(a)
        if (open === key) return card(a, isDone)
        return (
          <Box key={key} flexDirection="column">
            <Button
              key={`agent:${key}`}
              label={`▸ ${a.description}`}
              plain
              dimColor={isDone}
              hover={hot(`agent:${key}`)}
              onPress={() => toggleAgent(key)}
            />
            <Text dimColor wrap="truncate-end">
              {'  '}
              {kindOf(a)} · {duration((a.endedAt ?? now) - a.startedAt)} · {isDone ? 'done' : currentTask(a)}
            </Text>
          </Box>
        )
      }

      /**
       * A Situation row the pane is too narrow for: `▸ ID` and the text cut to one line; a press opens the whole
       * text and, for a decision, its `Why:` clause beneath, `▾` closing it again (as Misc's sub-agents do).
       */
      const foldRow = (key: string, id: string, color: string, text: string, why?: string | null) => {
        const isOpen = open === key
        return (
          <Box key={key} flexDirection="column">
            <Box flexDirection="row">
              <Box flexShrink={0}>
                <Button key={`${key}:fold`} label={`${isOpen ? '▾' : '▸'} ${id}`} plain hover={hot(key, color)} onPress={() => update($, expanded, cur => (cur === key ? null : key))} />
              </Box>
              {!isOpen && <Text wrap="truncate-end"> {text}</Text>}
            </Box>
            {isOpen && (
              <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
                <Text wrap="wrap">{text}</Text>
                {why && <Text dimColor wrap="wrap">Why: {why}</Text>}
              </Box>
            )}
          </Box>
        )
      }

      /** A block of the Situation section: its heading, then its rows or one dim line when it has none. */
      const sitBlock = (key: string, heading: RenderElement, rows: RenderElement[], empty: string) => (
        <Box key={`sit:${key}`} flexDirection="column" marginTop={1}>
          {heading}
          {rows.length ? rows : <Text dimColor>{empty}</Text>}
        </Box>
      )
      const sitHeading = (label: string, hint?: RenderElement | string | null) => (
        <Box flexDirection="row">
          <Text bold>{label}</Text>
          {hint && (typeof hint === 'string' ? <Text dimColor wrap="truncate-end"> {hint}</Text> : hint)}
        </Box>
      )

      /** The live state of the session's topic: its merge plan, its workers, its open questions and the decisions awaiting Raphaël. */
      const situationSection = () => {
        if (!sit.topic)
          return (
            <Box key="sit" flexDirection="column">
              {section('Situation')}
              <Text dimColor wrap="wrap">
                {sit.readAt === null ? 'Not read yet.' : "No topic: the terminal session's label names none, and no notes document read or written names one."}
              </Text>
            </Box>
          )
        const plan = sit.mergePlan
        const age = plan?.modifiedAt != null ? now - plan.modifiedAt : null
        const planHint = plan && (
          <Box flexDirection="row" flexShrink={1}>
            <Text dimColor> · </Text>
            {link('sit:plan', `file://${plan.path}`, 'file')}
            {age !== null && <Text color={age > STALE_MS ? '#e5c890' : undefined} dimColor={age <= STALE_MS}> · changed {ago(age)}</Text>}
            {sit.prsError && <Text color="#e78284"> · {sit.prsError}</Text>}
          </Box>
        )
        const planRows = (plan?.rows ?? []).map((r, i) => {
          const stale = staleOf(r, sit.prs)
          return (
          <Box key={`sit:row:${i}`} flexDirection="row" columnGap={1}>
            <Text dimColor>{r.wave.padEnd(2)}</Text>
            <Text>{r.status}</Text>
            {stale && (
              <Box flexShrink={0}>
                <Text color="#e5c890">{stale}</Text>
              </Box>
            )}
            <Box flexDirection="row" columnGap={1} flexShrink={0}>
              {r.prs.map(pr => {
                const live = sit.prs[pr.url]
                return (
                  <Box key={`sit:pr:${i}:${pr.url}`} flexDirection="row">
                    {link(`sit:pr:${i}:${pr.url}`, pr.url, pr.label, live ? PR_COLOR[live.state] : undefined)}
                    {live?.isRed && <Text color="#e78284">!</Text>}
                  </Box>
                )
              })}
            </Box>
            <Text dimColor wrap="truncate-end">{r.note}</Text>
          </Box>
          )
        })
        const workerRows = (sit.workers ?? []).map((w, i) => (
          <Box key={`sit:worker:${i}`} flexDirection="row">
            <Text color={WORKER_LOOK[w.state].color}>{WORKER_LOOK[w.state].glyph} </Text>
            <Text>{w.label}</Text>
            <Text dimColor wrap="truncate-end"> · {WORKER_LOOK[w.state].word}{w.last ? ` · ${w.last}` : ''}</Text>
          </Box>
        ))
        const workersEmpty = sit.workersError ?? (sit.workers === null ? `no terminal session labelled ${sit.topic}` : "no other tab in the topic's terminal session")
        return (
          <Box key="sit" flexDirection="column">
            <Box flexDirection="row">
              {section('Situation')}
              <Text dimColor wrap="truncate-end">
                {' '}
                · {sit.topic} · {sit.from === 'rex' ? 'terminal session' : 'notes'}
              </Text>
            </Box>
            {sitBlock('plan', sitHeading('Merge plan', planHint), planRows, plan ? 'The merge plan holds no row.' : 'No merge plan.')}
            {sitBlock('workers', sitHeading('Workers'), workerRows, workersEmpty)}
            {sitBlock(
              'questions',
              sitHeading('Open questions'),
              sit.questions.map((q, i) => foldRow(`sit:q:${i}:${q.id}`, q.id, '#e5c890', q.title)),
              'No open question.',
            )}
            {sitBlock(
              'proposed',
              sitHeading('Awaiting you', sit.register && sit.proposed.length ? link('sit:register', `file://${sit.register}`, ' register') : null),
              sit.proposed.map((d, i) => foldRow(`sit:d:${i}:${d.id}`, d.id, '#ca9ee6', d.text, d.why)),
              'No proposed decision.',
            )}
          </Box>
        )
      }

      /** Each tab's body, drawn only for the tab shown: the ticker redraws the pane every second. */
      const mainBody = () => (
        <Box key="tab:main:body" flexDirection="column">
          {section('Handover')}
          <Box flexDirection="column" marginTop={1} marginBottom={1}>
            {ho?.isOn && !ho.unknown && <Box marginBottom={1}>{handoverFile('loaded', ho.loaded)}</Box>}
            {handoverRows}
          </Box>

          {situationOn && situationSection()}
        </Box>
      )

      const miscBody = () => (
        <Box key="tab:misc:body" flexDirection="column">
          {issueSection()}
          {gitSection(repoBlocks())}

          {section('Documents')}
          <Box flexDirection="column" marginBottom={1}>
            {written.length === 0 && <Text dimColor>None written yet.</Text>}
            {docGroups(written).map(group => (
              <Box key={`docs:${group.kind}`} flexDirection="column">
                <Text dimColor>{group.kind}</Text>
                {group.docs.map(d =>
                  e.surface === 'terminal' ? (
                    <Box key={`doc:${d.id}:row`} paddingLeft={2}>
                      {link(`doc:${d.id}`, d.kind === ARTIFACTS ? d.path : `file://${d.path}`, d.name)}
                    </Box>
                  ) : (
                    <Box key={`doc:${d.id}:row`} paddingLeft={2}>
                      <Button key={`doc:${d.id}`} label={d.name} plain hover={{ scope: `doc:${d.id}`.slice(-64), underline: true }} onPress={() => $.process.run(['open', d.path])} />
                    </Box>
                  ),
                )}
              </Box>
            ))}
          </Box>

          <Box flexDirection="row">
            {section('Last prompt ')}
            {lastPrompt?.at != null && <Text dimColor>{clockTime(lastPrompt.at)} </Text>}
            <Button
              key="prompts"
              label={`(${previousPrompts(typed.length - 1)})`}
              plain
              dimColor
              hover={hot('prompts')}
              onPress={() => update($, view, () => 'prompts')}
            />
          </Box>
          <Box marginBottom={1}>
            <Text wrap="wrap">{lastPrompt ? oneLine(lastPrompt.text, 360) : '—'}</Text>
          </Box>

          <Box flexDirection="row">
            {section('Steps ')}
            {folded > 0 || isStepsOpen ? (
              <Button
                key="steps"
                label={isStepsOpen ? '▾ fold earlier steps' : `▸ ${folded} earlier${foldedIssues}`}
                plain
                dimColor
                hover={hot('steps')}
                onPress={() => update($, stepsOpen, cur => !cur)}
              />
            ) : (
              done.length === 0 && <Text dimColor>none yet</Text>
            )}
          </Box>
          <Box flexDirection="column" marginBottom={1}>
            {shownSteps.map(s => {
              const isCurrent = s === current
              const mark =
                s.flag === 'refused' || s.flag === 'failed'
                  ? { glyph: '✗ ', color: '#e78284' }
                  : s.flag === 'repeat'
                    ? { glyph: '↻ ', color: '#e5c890' }
                    : isCurrent
                      ? { glyph: '● ', color: '#e5c890' }
                      : { glyph: '✓ ', color: '#a6d189' }
              const isIssue = s.flag !== undefined
              return (
                <Box key={s.id} flexDirection="column">
                  <Text wrap="wrap" dimColor={!isCurrent && !isIssue}>
                    <Text color={mark.color}>{mark.glyph}</Text>
                    {s.label}
                    {s.flag === 'repeat' && <Text color="#e5c890"> ×{s.repeats}</Text>}
                  </Text>
                  {(isStepsOpen || isCurrent) && s.why && (
                    <Text dimColor italic wrap="wrap">
                      {'  ∴ '}
                      {s.why}
                    </Text>
                  )}
                  {s.note && (
                    <Text wrap="wrap" color="#e78284">
                      {'  '}
                      {s.flag}: {s.note}
                    </Text>
                  )}
                </Box>
              )
            })}
          </Box>

          {section(`Sub-agents · ${running.length} running · ${finished.length} done`)}
          <Box flexDirection="column">
            {all.length === 0 && <Text dimColor>None yet.</Text>}
            {running.map(a => agentLine(a, false))}
            {[...finished].reverse().map(a => agentLine(a, true))}
          </Box>
          <Box flexDirection="column" marginTop={1}>
            {section('Git diff')}
            {repos.length === 0 && <Text dimColor>No change.</Text>}
            {repos.map(repo => (
              <Box key={repo.root} flexDirection="column" marginBottom={1}>
                <Text dimColor>
                  {repo.root.split('/').pop()} <Text color="#8caaee">⎇ {repo.branch}</Text>{' '}
                  <Text color="#a6d189">+{repo.files.reduce((n, f) => n + f.added, 0)}</Text>{' '}
                  <Text color="#e78284">−{repo.files.reduce((n, f) => n + f.removed, 0)}</Text>
                </Text>
                {repo.files.length === 0 && <Text dimColor>No change.</Text>}
                {treeRows(repo.files).map(row => (
                  <Text wrap="truncate-end">
                    <Text dimColor>{row.indent}</Text>
                    {row.change ? (
                      <Text>
                        <Text color={SIGN_COLOR[row.change.status]}>{SIGN[row.change.status]} </Text>
                        <Text dimColor={row.change.status === 'deleted'} strikethrough={row.change.status === 'deleted'}>
                          {row.name}
                        </Text>{' '}
                        {row.change.added > 0 && <Text color="#a6d189">+{row.change.added} </Text>}
                        {row.change.removed > 0 && <Text color="#e78284">−{row.change.removed}</Text>}
                      </Text>
                    ) : (
                      <Text dimColor>{row.name}</Text>
                    )}
                  </Text>
                ))}
                {repo.commits.length > 0 && (
                  <Box marginTop={1}>{section('Git History')}</Box>
                )}
                {repo.commits.map(c => {
                  const key = `commit:${repo.root}:${c.hash}`
                  const isOpen = open === key
                  return (
                    <Box key={key} flexDirection="column">
                      <Box flexDirection="row">
                        <Text color={c.isPushed ? '#a6d189' : '#e5c890'}>{c.isPushed ? '● ' : '○ '}</Text>
                        <Button
                          key={key}
                          label={c.subject}
                          plain
                          dimColor={c.isPushed && !isOpen}
                          hover={hot(key)}
                          onPress={() => update($, expanded, cur => (cur === key ? null : key))}
                        />
                      </Box>
                      <Text dimColor wrap="truncate-end">
                        {'  '}
                        {c.hash.slice(0, 7)} · {ago(now - c.at)} · {c.isPushed ? 'pushed' : 'local'}
                      </Text>
                      {isOpen && c.body && (
                        <Box paddingLeft={2}>
                          <Text wrap="wrap">{c.body}</Text>
                        </Box>
                      )}
                    </Box>
                  )
                })}
              </Box>
            ))}
          </Box>
        </Box>
      )

      const docHome = docContext?.ctx.home ?? ''
      /** An item as the pane draws it, in a fixed column, then greyed what it shows or does. */
      const helpRow = (key: string, example: RenderElement, does: string) => (
        <Box key={`help:${key}`} flexDirection="row" columnGap={1} alignItems="center" marginBottom={1}>
          <Box flexShrink={0} width={HELP_EXAMPLE}>
            {example}
          </Box>
          <Text dimColor wrap="wrap">
            {does}
          </Text>
        </Box>
      )
      /** A pill as drawn in the pane, without its press. */
      const framed = (border: string, content: RenderElement) => (
        <Box borderStyle="round" borderColor={border} paddingX={1} flexShrink={0}>
          {content}
        </Box>
      )
      const helpBody = () => (
        <Box key="tab:help:body" flexDirection="column">
          {section('Top lines')}
          <Box flexDirection="column">
            {helpRow('close', framed('#51576d', <Text> ✕ </Text>), 'Closes the pane; /session-panel reopens it on Main.')}
            {helpRow(
              'hover',
              <Text>
                <Text color={ACTION}>▸ Find hooks</Text>
                {'   '}
                <Text underline>session-panel guide</Text>
              </Text>,
              'Under the pointer, an action (a tab, a pill, a fold, a sub-agent, a commit) lights in its colour, blue when it has none; a link (an issue, a pull request, a document, a handover) underlines.',
            )}
          </Box>

          {section('Main')}
          <Box flexDirection="column">
            {helpRow('handover', section('Handover'), 'What the handover plugin does in this session: the handover it loaded, where it stands, and the one it wrote.')}
            {helpRow(
              'loaded',
              <Text>
                <Text dimColor>loaded </Text>
                <Text underline>Ship the panel</Text>
                <Text dimColor> (142 lines · 2026-10-07 09:32)</Text>
              </Text>,
              'The handover this session started from, linked; "none" for a fresh start.',
            )}
            {helpRow(
              'status',
              <Text color="#e5c890">
                ✋ <Text dimColor>✓ suggest 120k · ✓ warn 160k</Text> · trigger 200k
              </Text>,
              'Every threshold the handover plugin sets: suggest (a handover is worth doing at the next boundary), warn (the line turns yellow) and trigger (the session winds down). A passed one is dimmed, with a ✓.',
            )}
            {helpRow(
              'trigger',
              framed(TRIGGER_NOW.color, <Text>{TRIGGER_NOW.emoji} {TRIGGER_NOW.label}</Text>),
              'Starts the wind-down at once (/handover:trigger) instead of waiting for the trigger. The section\'s related buttons share one row, wrapping when the pane is too narrow.',
            )}
            {helpRow(
              'afk:on',
              framed(AFK.on.color, <Text>{AFK.on.emoji} {AFK.on.label}</Text>),
              'Opens a field for the goal (optionally followed by until 8, for 10h): Enter runs /handover:afk with it, and the session works toward it, handing over to fresh sessions, until it is met or blocked. Shown only where the session can relay, beside the other Handover buttons.',
            )}
            {helpRow(
              'afk:off',
              <Text color={AFK.on.color}>{AFK.on.emoji} AFK on · until Tue 17 Nov 08:00</Text>,
              'AFK mode is on, with its goal beneath; Turn AFK off, beside this line, runs /handover:afk off.',
            )}
            {(Object.keys(PHASES) as HandoverPhase[]).map(key =>
              helpRow(`phase:${key}`, <Text color={PHASES[key].color}>{phaseLine(key, now)}</Text>, PHASES[key].does),
            )}
            {helpRow(
              'written',
              <Text>
                <Text dimColor>written </Text>
                <Text underline>Next steps</Text>
                <Text dimColor> (84 lines · 1m ago)</Text>
              </Text>,
              'The handover just written, linked.',
            )}
            {NEXT_ACTIONS.map(a =>
              helpRow(
                a.key,
                framed(a.color, <Text>{a.emoji} {a.label}</Text>),
                a.isSent
                  ? 'Runs /clear, waits for the handover to load, then sends its resume prompt: the next session starts on its own.'
                  : 'The same, but leaves the prompt in the input for you to change before sending; alone when the reply gave no prompt.',
              ),
            )}
            {situationOn && [
              helpRow('situation', section('Situation'), "The live state of the session's topic, in every session of it and after a handover: the terminal session's label when a note names it as its topic, else the topic of the last notes document the session read or wrote. Read again every 30 s."),
              helpRow(
                'sit:plan',
                <Box flexDirection="column">
                  <Text bold>Merge plan</Text>
                  <Text>
                    <Text dimColor>2  </Text>🔧 <Text color={PR_COLOR.draft} underline>claude-plugins#90</Text>
                    <Text color="#e78284">!</Text>
                    <Text dimColor> worker running</Text>
                  </Text>
                  <Text>
                    <Text dimColor>3  </Text>⏳ <Text color="#e5c890">stale: merged</Text> <Text color={PR_COLOR.merged} underline>claude-plugins#91</Text>
                  </Text>
                </Box>,
                "The topic's merge plan (factory's plan titled Merge plan: <topic> or an imported plan of the topic with merge plan in its title, or an older *-merge-plan.md), one row per line: wave, status, pull requests in their live state's colour with ! on a red check (GitHub, every minute), note. Its age turns yellow past an hour. A yellow stale: open, merged or closed follows a status GitHub contradicts (✅ on an open or closed PR; 🔧 ⏳ 👤 ⚠️ once all are merged or closed; 🗑️ once merged or closed): the file needs a refresh.",
              ),
              helpRow(
                'sit:workers',
                <Text>
                  <Text color={WORKER_LOOK.running.color}>{WORKER_LOOK.running.glyph} </Text>
                  review · claude-plugins#90<Text dimColor> · running · Reading the diff</Text>
                </Text>,
                "The other tabs of the topic's terminal session: ● running, ◆ waiting for you, ○ idle, ✓ done or ✗ blocked on its AFK line, › a shell; then the last thing it said.",
              ),
              helpRow(
                'sit:questions',
                <Text>
                  ▸ Q1 Lock mode in mise.toml?
                </Text>,
                "The topic's open-questions plans still todo or doing, one line per question not yet decided; a press on ▸ Qn shows its whole title.",
              ),
              helpRow(
                'sit:proposed',
                <Text>
                  ▸ D02 Pin the lock in CI
                </Text>,
                "Awaiting you: the topic's decision register's entries still proposed, with a link to the register; a press on ▸ Dnn shows the whole decision and its Why: clause.",
              ),
            ]}
          </Box>

          {section('Misc')}
          <Box flexDirection="column">
            {helpRow(
              'issue',
              <Box flexDirection="row">
                {section('Issue')}
                <Text>  </Text>
                <Text color={ISSUE_ICON.linear.color}>{ISSUE_ICON.linear.glyph} </Text>
                {link('help:issue', 'https://linear.app', 'Fix the login loop')}
              </Box>,
              'The issue the session works on, linked (◐ Linear, ◉ GitHub): the one a prompt names, else the one it opened, else one it worked on; "no issue" until then.',
            )}
            {helpRow(
              'git',
              <Box flexDirection="row">
                {section('Git')}
                <Text dimColor>  no repository yet</Text>
              </Box>,
              'One block per repository the session worked on, in the order it first touched them, a blank line apart; "no repository yet" outside any.',
            )}
            {helpRow(
              'git:pr',
              repoBlock({
                key: 'help:pr',
                name: 'claude-plugins',
                pr: { repo: 'FunDrivenDev/claude-plugins', number: 21, title: 'session-panel 0.8.0', url: 'https://github.com/FunDrivenDev/claude-plugins/pull/21', state: 'draft', rank: 0 },
                worktree: 'session-panel-tabs',
                isLocal: true,
              }),
              "The repository, then its pull request, linked in its state's colour (draft, open, merged, closed); beneath, the linked worktree the session last edited in.",
            )}
            {helpRow(
              'git:none',
              repoBlock({ key: 'help:none', name: 'dotfiles', pr: null, worktree: null, isLocal: true }),
              'No pull request named, opened or worked on yet in this repository; "main checkout" when the session edits outside a linked worktree.',
            )}
            {helpRow('docs', section('Documents'), "What the session wrote that lasts, grouped by kind; 'None written yet.' until then.")}
            {helpRow(
              'docs:artifacts',
              <Box flexDirection="column">
                <Text dimColor>{ARTIFACTS}</Text>
                <Text>
                  {'  '}
                  <Text underline>Session panel guide</Text>
                </Text>
              </Box>,
              'First the artifacts it published, linked to claude.ai; press a document to open it.',
            )}
            {helpRow(
              'docs:handovers',
              <Box flexDirection="column">
                <Text dimColor>Agent handovers</Text>
                <Text>
                  {'  '}
                  <Text underline>21h57-session-panel</Text>
                </Text>
              </Box>,
              `The handovers written for the next session, in the handover plugin's handover_dir: ${tilde(conf.handoverDir ?? HANDOVER_DIR, docHome)}.`,
            )}
            {helpRow(
              'docs:plans',
              <Box flexDirection="column">
                <Text dimColor>Plans</Text>
                <Text>
                  {'  '}
                  <Text underline>quiet-river</Text>
                </Text>
              </Box>,
              `The plans, in Claude Code's plansDirectory setting: ${tilde(conf.plansDirectory ?? PLANS_DIR, docHome)}.`,
            )}
            {helpRow(
              'docs:other',
              <Box flexDirection="column">
                <Text dimColor>Reports</Text>
                <Text>
                  {'  '}
                  <Text underline>26-10-08-help-tab</Text>
                </Text>
              </Box>,
              "Any other Markdown file the agent wrote outside this project's repository, temporary and hidden folders, under its folder's name.",
            )}
            {helpRow(
              'prompts',
              <Text>
                <Text bold color="claude">
                  Last prompt{' '}
                </Text>
                <Text dimColor>14:32 (11 previous prompts)</Text>
              </Text>,
              'Your last typed prompt and when you sent it; press the count beside it to read every prompt of the session, each numbered with its time.',
            )}
            {helpRow(
              'steps',
              <Box flexDirection="column">
                <Text dimColor>
                  <Text color="#a6d189">✓ </Text>Read the panel
                </Text>
                <Text>
                  <Text color="#e5c890">● </Text>Write the help
                </Text>
                <Text dimColor italic>
                  {'  ∴ '}why it does it
                </Text>
              </Box>,
              "The agent's steps, one per intent: ✓ done, ● under way with its reason. The four latest show; press \"▸ n earlier\" for the rest.",
            )}
            {helpRow(
              'flags',
              <Box flexDirection="column">
                <Text>
                  <Text color="#e78284">✗ </Text>Push the branch
                </Text>
                <Text>
                  <Text color="#e5c890">↻ </Text>Run the tests<Text color="#e5c890"> ×3</Text>
                </Text>
              </Box>,
              '✗ a call refused or failed, with why beneath; ↻ the same call repeated, a sign the agent may be looping.',
            )}
            {helpRow(
              'agent',
              <Box flexDirection="column">
                <Text>▸ Find the hooks</Text>
                <Text dimColor>  sub-agent · 2m · › Read register.tsx</Text>
              </Box>,
              'A sub-agent: its kind, time, and what it does now; greyed once done. Press to open its prompt and latest calls.',
            )}
            {helpRow(
              'diff',
              <Box flexDirection="column">
                <Text dimColor>
                  claude-plugins <Text color="#8caaee">⎇ main</Text> <Text color="#a6d189">+12</Text> <Text color="#e78284">−3</Text>
                </Text>
                <Text>
                  <Text color={SIGN_COLOR.modified}>{SIGN.modified} </Text>register.tsx <Text color="#a6d189">+12</Text>
                </Text>
              </Box>,
              'Uncommitted changes in each repo the session touched, as a tree: + added, ~ modified, − deleted.',
            )}
            {helpRow(
              'commits',
              <Box flexDirection="column">
                <Text>
                  <Text color="#a6d189">● </Text>
                  <Text dimColor>Add the help tab</Text>
                </Text>
                <Text>
                  <Text color="#e5c890">○ </Text>Fix the quota pill
                </Text>
              </Box>,
              "This session's commits: ● pushed, ○ local only. Press one to read its message.",
            )}
          </Box>
        </Box>
      )

      /** A value the pane reads: its name and value as in effect, then greyed what it does and its default. */
      const configRow = (key: string, name: string, value: string | null, fallback: string, does: string) =>
        helpRow(
          `config:${key}`,
          <Box flexDirection="column">
            <Text bold>{name}</Text>
            <Text wrap="truncate-end" color={value === null ? undefined : '#8caaee'} dimColor={value === null}>
              {value ?? `${fallback} (default)`}
            </Text>
          </Box>,
          `${does} Default: ${fallback}.`,
        )
      /** A token threshold as this session runs with it, defaults included, the value set for the next session, or why it is unknown. */
      const thresholdRow = (key: string, name: string, value: number | undefined, next: number | undefined, does: string) =>
        helpRow(
          `config:${key}`,
          <Box flexDirection="column">
            <Text bold>{name}</Text>
            <Text wrap="truncate-end" color={value === undefined ? '#e78284' : '#8caaee'}>
              {value !== undefined ? kilo(value) : `unknown · ${ho ? ho.thresholdsError : 'not read yet'}`}
            </Text>
            {next !== undefined && (
              <Text wrap="truncate-end" color="#e5c890">
                {`${kilo(next)} set in settings · applies from the next session`}
              </Text>
            )}
          </Box>,
          does,
        )
      const whereSet = (text: string) => (
        <Box marginBottom={1}>
          <Text dimColor italic wrap="wrap">
            {text}
          </Text>
        </Box>
      )
      const configBody = () => (
        <Box key="tab:config:body" flexDirection="column">
          {section('Claude Code')}
          {whereSet('Settings: settings.json, or /config.')}
          {configRow('plans', 'plansDirectory', conf.plansDirectory && tilde(conf.plansDirectory, docHome), PLANS_DIR, 'Where Claude Code writes its plans: listed under Plans in Documents.')}

          {section('handover plugin')}
          {whereSet('Its options: pluginConfigs["handover@fundrivendev"].options in settings.json.')}
          {configRow('handover-dir', 'handover_dir', conf.handoverDir && tilde(conf.handoverDir, docHome), HANDOVER_DIR, 'Where handovers are written: listed under Agent handovers in Documents.')}
          {thresholdRow('suggest', 'suggest_tokens', ho?.thresholds?.suggest, ho?.pending?.suggest, 'Context size from which a handover is suggested at the next boundary.')}
          {thresholdRow('warn', 'thresholds.warn_at_tokens', ho?.thresholds?.warnAt, undefined, 'Context size at which the Handover line turns yellow, computed by the handover plugin.')}
          {thresholdRow('trigger', 'trigger_tokens', ho?.thresholds?.trigger, ho?.pending?.trigger, 'Context size at which the session winds down and hands over; 0 turns it off.')}

          {section('session-mods plugin')}
          {whereSet('Its options: pluginConfigs["session-mods@fundrivendev"].options in settings.json, or /config.')}
          {configRow('panel', 'panel', null, 'on', 'Opens this pane and records the session for it. Off, only the bar beneath the prompt runs.')}
          {configRow('situation', 'situation', situationOn ? 'on' : null, 'off', "Shows the Situation section on Main, read from the topic's notes, factory's log, its terminal session's tabs and GitHub.")}
          {configRow('rename', 'rename', renameOn ? null : 'off', 'on', "Names the session (/resume, the terminal tab) with the pane's title, and gives the agent the session_title tool and its first-prompt reminder. Off, the title only heads the pane.")}
        </Box>
      )

      const pane = (
        <Box flexDirection="column" paddingX={1}>
          {header}
          {shownTab === 'help' ? helpBody() : shownTab === 'config' ? configBody() : shownTab === 'misc' ? miscBody() : mainBody()}
        </Box>
      )
      return recolor(pane, currentScheme())
    })
  }
  {
    const defaultTtl: Ttl = options.cacheTtl === '5m' ? '5m' : '1h'

    on('classic.PreModelSwitch', async ($, e, next) => {
      await update($, info, i => ({ ...i, ttl: e.cache_ttl }))
      return next(e)
    })

    /** Beneath the prompt's hint line, the engine's own line kept live above the bar. */
    on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
      const { Box, Text, Button } = $.ui.resolve(e)
      const hint = await next(e)
      const [now, i, picker, isQuotasOpen, usage, shownSignal] = await Promise.all([
        $.clock.now(),
        read($, info),
        read($, picking),
        read($, quotasOpen),
        $.session.usage(),
        read($, signal),
      ])

      const ttl = i.ttl ?? defaultTtl
      const cache =
        i.lastRequestAt === null
          ? { text: 'no request yet', color: undefined }
          : (() => {
              const left = i.lastRequestAt + ttlMs(ttl) - now
              if (left <= 0) return { text: 'expired', color: '#ff0000' }
              return { text: minutesLeft(left), color: cacheColor(left, ttlMs(ttl)) }
            })()
      const context = contextOf(usage.context.tokens, limit)
      const quotas = usage.rateLimits.map(l => quotaOf(l.kind, l.percentUsed, l.resetsAt, now)).filter((q): q is Quota => q !== null)

      const columns = Math.max(12, (e.viewport?.columns ?? 80) - 2)
      const isBright = Math.floor(now / 1000) % 2 === 0
      const hot = (key: string, color: string = ACTION) => ({ scope: key.slice(-64), color })

      /** A coloured dot and a label that presses: Button takes no colour of its own. */
      const chip = (key: string, label: string, color: string, onPress: () => unknown, dot = '●') => (
        <Box key={`${key}:chip`} flexDirection="row" flexShrink={0}>
          <Text color={color}>{dot} </Text>
          <Button key={key} label={label} plain hover={hot(key, color)} onPress={onPress} />
        </Box>
      )

      const toggle = (which: Exclude<Picker, null>) => update($, picking, cur => (cur === which ? null : which))
      const pickModel = async (id: string) => {
        await update($, picking, () => null)
        await update($, info, cur => ({ ...cur, model: id }))
        await $.command.run({ command: 'model', args: id })
      }
      const pickEffort = async (level: string) => {
        await update($, picking, () => null)
        await update($, info, cur => ({ ...cur, effort: level }))
        await $.command.run({ command: 'effort', args: level })
      }
      const pickSignal = async (to: Signal) => {
        await update($, picking, () => null)
        await setSignal($, barCwd, to)
      }
      const toggleQuotas = () => update($, quotasOpen, cur => !cur)

      const options =
        picker === 'model'
          ? MODELS.map(m => chip(`model:${m.id}`, prettyModel(m.id), m.color, () => pickModel(m.id), i.model !== null && modelColor(i.model) === m.color ? '●' : '○'))
          : picker === 'effort'
            ? EFFORTS.map(l => chip(`effort:${l.level}`, effortLabel(l.level), l.color, () => pickEffort(l.level), i.effort === l.level ? '●' : '○'))
            : picker === 'signal'
              ? SIGNALS.map(s => chip(`signal:${s.state}`, s.state, s.color, () => pickSignal(s.state), shownSignal === s.state ? '●' : '○'))
              : null

      const quotaBar = (q: Quota, width: number) => (
        <Box key={`quota:${q.label}`} flexDirection="column" width={width}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text>
              <Text dimColor>{q.label} </Text>
              <Text bold color={TONE[q.verdict?.tone ?? 'ok']}>
                {q.used}%
              </Text>
              {q.verdict && <Text color={TONE[q.verdict.tone]}> {q.verdict.text}</Text>}
            </Text>
            {q.resetsIn !== null && <Text dimColor>🔄 {span(q.resetsIn)}</Text>}
          </Box>
          <Text>
            {barRuns(q, width).map((run, k) => (
              <Text key={`run:${k}`} color={run.color} bold={run.isPace} dimColor={run.isAhead && q.verdict?.tone !== 'ok' && !isBright}>
                {run.text}
              </Text>
            ))}
          </Text>
        </Box>
      )

      const bar = (
        <Box flexDirection="column">
          {hint}
          <Box flexDirection="row" flexWrap="wrap" columnGap={3} justifyContent="space-between">
            <Box flexDirection="row" columnGap={3} flexShrink={0}>
              {shownSignal !== null && chip('pick:signal', shownSignal, signalColor(shownSignal), () => toggle('signal'), picker === 'signal' ? '●' : '○')}
              <Text>
                ⏳ <Text dimColor>cache </Text>
                <Text color={cache.color}>{cache.text}</Text>
              </Text>
              <Text wrap="truncate-end">
                <Text dimColor>context </Text>
                <Text bold color={context.color} inverse={context.isPast}>
                  {context.text}
                </Text>
              </Text>
            </Box>
            <Box flexDirection="row" columnGap={2} flexShrink={0}>
              {chip('pick:model', i.model ? prettyModel(i.model) : 'model…', modelColor(i.model), () => toggle('model'), picker === 'model' ? '●' : '○')}
              {chip('pick:effort', effortLabel(i.effort), effortColor(i.effort), () => toggle('effort'), picker === 'effort' ? '●' : '○')}
              {quotas.length > 0 && (
                <Box key="quotas:row" flexDirection="row" flexShrink={0}>
                  {quotas.map((q, k) => (
                    <Box key={`quotas:${q.label}:row`} flexDirection="row">
                      {k > 0 && <Text dimColor> │ </Text>}
                      <Text color={TONE[q.verdict?.tone ?? 'ok']}>● </Text>
                      <Button key={`quotas:${q.label}`} label={`${q.label} ${q.used}%`} plain hover={{ color: TONE[q.verdict?.tone ?? 'ok'] }} onPress={toggleQuotas} />
                    </Box>
                  ))}
                  <Button key="quotas:fold" label={isQuotasOpen ? ' 🔼' : ' 🔽'} plain hover={hot('quotas:fold')} onPress={toggleQuotas} />
                </Box>
              )}
            </Box>
          </Box>
          {options && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={2} justifyContent={picker === 'signal' ? 'flex-start' : 'flex-end'}>
              {options}
            </Box>
          )}
          {isQuotasOpen && quotas.length > 0 && (
            <Box flexDirection="row" columnGap={3}>
              {quotas.map(q => quotaBar(q, Math.floor((columns - 3 * (quotas.length - 1)) / quotas.length)))}
            </Box>
          )}
        </Box>
      )
      return recolor(bar, currentScheme())
    })
  }

  /** Each mod starts even when the other fails (the pane only with the `panel` option on); the first failure is then rethrown, so the engine reports the hook as skipped. */
  on('session.start', async ($, e, next) => {
    const failures: unknown[] = []
    await startScheme($).catch((error: unknown) => failures.push(error))
    if (panelOn) await startPanel($, e).catch((error: unknown) => failures.push(error))
    await startBar($, e).catch((error: unknown) => failures.push(error))
    if (failures.length) throw failures[0]
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    await beforeStepBar($, e)
    const result = panelOn ? yield* stepPanel($, e, next) : yield* next(e)
    await afterStepBar($, e)
    return result
  })
}
