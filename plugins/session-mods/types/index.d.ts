export type Entry = { kind: 'think' | 'say' | 'tool' | 'result' | 'error'; text: string }

export type Agent = {
  id: string | null
  toolUseId: string
  /** Tells drafts apart while they have no id: a workflow run's agents share one toolUseId. Absent from entries recorded before it. */
  spawnKey?: string
  description: string
  type: string
  prompt: string
  model: string | null
  isBackground: boolean
  isTeammate: boolean
  startedAt: number
  endedAt: number | null
  history: Entry[]
}

export type FileChange = {
  path: string
  status: 'added' | 'modified' | 'deleted'
  added: number
  removed: number
}

export type Commit = { hash: string; subject: string; body: string; at: number; isPushed: boolean }

export type RepoChanges = { root: string; branch: string; files: FileChange[]; commits: Commit[] }

export type Step = {
  id: string
  /** What the step did, in the agent's own words (a Bash call's description). */
  label: string
  /** How: the command, path or pattern. */
  how?: string
  /** Why: the first sentence of the thinking before it. */
  why?: string
  toolIds?: string[]
  /** The calls of `toolIds` that have returned. */
  doneIds?: string[]
  /** The model's answer has streamed in full. */
  isDone: boolean
  /** Refused or failed calls, and the same action taken again. */
  flag?: 'refused' | 'failed' | 'repeat'
  note?: string
  repeats?: number
}

export type TrackedIssue = {
  platform: 'github' | 'linear'
  /** `owner/repo#N` or `KEY-N`. */
  key: string
  title: string | null
  url: string | null
  /** Linear's desktop link, opened instead of `url` where the app is installed. */
  appUrl: string | null
  rank: number
}

export type TrackedPr = {
  repo: string
  number: number
  title: string | null
  url: string
  state: 'draft' | 'open' | 'closed' | 'merged' | null
  rank: number
}

export type Tracker = {
  issue: TrackedIssue | null
  /** One pull request per repository, `owner/repo`. */
  prs: TrackedPr[]
  /** Bare `KEY-N` identifiers the prompts named, matched once a Linear tool shows one. */
  mentioned: string[]
}

/** A repository the session worked on: its git common dir, `owner/repo` from its origin, its name, and the linked worktree it last edited in. */
export type Repo = { common: string; slug: string | null; name: string; worktree: string | null }

/** A handover file, with its length and last change (epoch ms) as read, null when unread. */
export type HandoverFile = { path: string; title: string | null; lines: number | null; modifiedAt: number | null }

/** Context sizes, in tokens: the handover is suggested, the status line turns yellow, the wind-down starts (0: off). */
export type HandoverThresholds = { suggest: number; warnAt: number; trigger: number }

export type Handover = {
  /** The handover plugin runs in this session. */
  isOn: boolean
  /** Why the handover plugin gives no state (not installed, or older than its `state` command); null when it does. */
  unknown: string | null
  /** The handover this session started from, and the one it wrote. */
  loaded: HandoverFile | null
  written: HandoverFile | null
  /** The token thresholds this session runs with, as the handover plugin recorded them at session start; null when unknown. */
  thresholds: HandoverThresholds | null
  /** Why the thresholds could not be read, when they could not. */
  thresholdsError: string | null
  /** Thresholds the handover plugin's options resolve to now, which apply from the next session; null when none differs. */
  pending: Partial<HandoverThresholds> | null
  isWriting: boolean
  /** The wind-down has started (the trigger, a request or /handover:trigger): no new task, those in progress finish. */
  isWindingDown: boolean
  error: string | null
  /** The message the closing reply gives the next session to start on, once the handover is written. */
  resume: string | null
  /** The AFK run in progress, its goal and its deadline (epoch ms, null without one); null when AFK mode is off. */
  afk: { goal: string; until: number | null } | null
  /** Whether the session can relay, as AFK mode needs; null when the handover plugin does not say (older than 0.35.0). */
  relays: boolean | null
}

/** A pull request a merge plan names, linked. */
export type SituationPr = { label: string; url: string; repo: string; number: number }
export type MergeRow = { wave: string; prs: SituationPr[]; status: string; note: string }
/** The topic's merge plan file: its table, its `Refreshed:` line and its last change (epoch ms). */
export type MergePlan = { path: string; modifiedAt: number | null; refreshed: string | null; rows: MergeRow[] }
export type Question = { id: string; title: string }
/** A register entry still `proposed`, and the `Why:` clause beneath it (null without one). */
export type Proposed = { id: string; text: string; why: string | null }
/** A tab of the topic's Rex session, as its screen's foot shows it. */
export type Worker = { label: string; state: 'running' | 'waiting' | 'idle' | 'done' | 'blocked' | 'shell'; last: string | null }
/** A pull request's live state, read from GitHub. */
export type PrLive = { state: 'draft' | 'open' | 'closed' | 'merged'; isRed: boolean }

/** The Situation section: the live state of the session's topic, read from the notes, Rex and GitHub. */
export type Situation = {
  topic: string | null
  /** How the session learned its topic: its Rex session's label, or a notes document it read or wrote. */
  from: 'rex' | 'notes' | null
  mergePlan: MergePlan | null
  questions: Question[]
  proposed: Proposed[]
  /** The topic's decision register, linked from the Awaiting you block. */
  register: string | null
  /** null while no Rex session carries the topic. */
  workers: Worker[] | null
  workersError: string | null
  prs: Record<string, PrLive>
  prsError: string | null
  /** When the notes were last read (epoch ms); null before the first read. */
  readAt: number | null
}

/** The pane's tabs: the session at a glance, the rest (steps, sub-agents, git), the values it reads from configuration, and what each item means. */
/** A typed prompt and when it was submitted (epoch ms); `at` null for one read back from the transcript. */
export type Prompt = { text: string; at: number | null }

export type Tab = 'main' | 'misc' | 'config' | 'help'

/** Something tangible the session wrote: an artifact it published, or a Markdown file outside the project. */
export type Doc = {
  /** Its real path, or the artifact's link: one entry each. */
  id: string
  /** The path as written, or the artifact's link. */
  path: string
  /** `Artifacts`, `Agent handovers`, `Plans`, else its folder's name. */
  kind: string
  /** Its file name without `.md`, or the artifact's title. */
  name: string
}

/** The values the pane reads from configuration, as set; null where unset and the default applies. */
export type Config = {
  plansDirectory: string | null
  handoverDir: string | null
}

/** The bar beneath the prompt. */
export type Ttl = '5m' | '1h'

export type Info = {
  model: string | null
  effort: string | null
  lastRequestAt: number | null
  ttl: Ttl | null
}

export type Picker = 'model' | 'effort' | 'signal' | null

/** The plant-manager's global signal, as `factory plant-manager show` gives it. */
export type Signal = 'here' | 'away'

export type Quota = {
  label: string
  used: number
  /** Share of the window elapsed, 0 to 1; null while the reset time is unknown. */
  elapsed: number | null
  /** Where the average burn lands at the reset, or when the limit runs out. */
  verdict: { text: string; tone: 'ok' | 'tight' | 'out' } | null
  /** Milliseconds until the window resets. */
  resetsIn: number | null
}

declare module 'claude-code' {
  interface PluginState {
    /** The pane's keys, then the bar's (`info`, `picking`, `quotasOpen`, `signal`): one plugin, no key shared. */
    'session-mods': {
      agents: Agent[]
      steps: Step[]
      expanded: string | null
      stepsOpen: boolean
      prompts: (Prompt | string)[]
      view: 'overview' | 'prompts'
      roots: string[]
      changes: RepoChanges[]
      tracker: Tracker
      home: string | null
      handover: Handover | null
      repos: Repo[]
      documents: Doc[]
      config: Config
      tab: Tab
      topic: string | null
      situation: Situation
      /** The last notes document the session read or wrote, as named. */
      lastNote: string | null
      /** The session whose title is set (by the agent or from its handover), and the one already reminded to set it. */
      titled: { set: string | null; reminded: string | null }
      info: Info
      picking: Picker
      quotasOpen: boolean
      /** The plant-manager's global signal; null while factory is missing or gives none, and the bar hides it. */
      signal: Signal | null
    }
  }
}
