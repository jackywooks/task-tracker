// doing: being worked on · waiting: needs the user (a question to answer / something to merge) · blocked: waits on someone else · done · todo: not started
export type TopicStatus = 'doing' | 'waiting' | 'blocked' | 'done' | 'todo'

// A topic is one thing worked on this session; one line when collapsed, full context when expanded
export type Topic = {
  id: string
  title: string
  status: TopicStatus
  line?: string
  background?: string
  decided?: string[]
  outputs?: string[]
  pending?: string[]
  asks?: Ask[]
}

// An option button under a question: label is shown, reply (default: label) is the exact text put in the prompt box
export type AskOption = { label: string; reply?: string }

// A question for the user: a plain string, or a question with option buttons
export type Ask = string | { question: string; options: AskOption[] }

// A link kept at session level: a URL under test (note) or something created this session (kind: issue / pr / page ...; parent: the url of the epic / parent issue a sub-issue hangs under)
export type SessionLink = {
  label: string
  url: string
  note?: string
  kind?: string
  parent?: string
  topic?: string
}

// A change left on this machine that outlives the session; cleanup marks one that still has to be cleaned up
export type LocalChange = {
  label: string
  detail?: string
  path?: string
  cleanup?: boolean
}

export type AgentRunStatus = 'running' | 'done' | 'aborted' | 'error'

export type AgentRun = {
  key: string
  agentId?: string
  topic?: string
  description: string
  type: string
  model: string
  background: boolean
  startedAt: number
  endedAt?: number
  status: AgentRunStatus
  tools: number
  lastTool?: string
  report?: string
  summary?: string[]
}

// Review queue: everything the user still has to go through, one item at a time.
// new: not reviewed yet · asking: being gone through with the user now (at most one) · done: reviewed · dropped: needs no review
export type QueueState = 'new' | 'asking' | 'done' | 'dropped'

export type QueueItem = {
  // R1, R2, ... only ever increasing, never reused
  id: string
  // agent: a subagent's result (queued automatically) · claude: a question Claude raised itself
  source: 'agent' | 'claude'
  title: string
  topic?: string
  agentId?: string
  runKey?: string
  // how the agent ended, when it did not complete
  outcome?: 'failed' | 'stopped'
  // the agent's own text, cut to a limit
  report?: string
  // short result points, written by Claude
  points?: string[]
  question?: string
  // the ask text this item was made from (set_topics asks[]), the dedupe key even after the question is reworded
  askText?: string
  options?: AskOption[]
  urgent?: boolean
  // an agent result that arrived but no model request has been made since
  unsent?: true
  state: QueueState
  // the user's own words while the item was being asked
  // unsent: arrived, but no model request has been made since (so the model has not seen it yet)
  replies: { text: string; at: number; unsent?: true }[]
  // how many of the replies Claude has already dealt with (kept the item open after them)
  seen?: number
  decision?: string
  reason?: string
  createdAt: number
  askedAt?: number
  closedAt?: number
}

declare module 'claude-code' {
  interface PluginState {
    'task-tracker': {
      topics: Topic[]
      now: string
      updatedAt: string
      expanded: string[]
      agents: AgentRun[]
      // items, id counter, this round's flags and whether old asks were already moved in, all in one atom so they change together
      queue: { items: QueueItem[]; seq: number; round: { handled: boolean; closedAsking: boolean; paused: boolean }; migrated: boolean }
      summary: string
      testing: SessionLink[]
      created: SessionLink[]
      merges: SessionLink[]
      changes: LocalChange[]
      closedMerges: string[]
      flipped: string[]
      copied: string
      parkedTick: number
      parkedFlipped: string[]
      restoredNote: string
      saveWarning: boolean
      restoreOffer: { id: string; savedAt: number; topics: number }[]
    }
  }
}
