# task-tracker

A Claude Code plugin that keeps a **side pane recording the current session**: what was discussed, decided, produced and is still pending, so you do not have to scroll back through the chat. When you work on several things at once, each one is a collapsible card.

## What the pane shows

- **Review queue** (pinned on top): everything you still have to go through, one item at a time: **Reviewing now** (the one item open with you: points, question, answer buttons, and whether it waits for your reply), **Not yet reviewed** (the rest, urgent first; click to expand, each has a `Review R3` button that puts the request in the prompt box) and **Reviewed** (folded by default, with your decision or why it needed no review). Subagent results and every `asks[]` entry land here by themselves, see "Review queue (0.12.0)" below. Can be turned off (`asksOnTop`).
- **Awaiting merge** (right below the review queue): pull requests opened this session that still wait for you to merge, clickable, tagged with their topic when one is given. Claude adds one when it opens a PR and removes it once you say it is merged.
- **Summary**: a few lines on where the session stands (what got done, what is left), rewritten by Claude as work moves on. Can be turned off (`showSummary`).
- **Parked prompts** (right below Summary): questions you saved to ask later, kept across sessions and shared by every repo (see below).
- **Testing**: URLs you are asked to test right now (preview or test environments), clickable, each with an optional note. Removed once testing is over.
- **Created**: links to things created this session (issues, PRs, pages), clickable.
- **Local changes**: changes left on your machine that outlive the session: a registered scheduled task, an environment variable, a switched account, a deployed service (with version), a written memory. Temporary leftovers (worktree, branch, test session, temp directory) are flagged `CLEAN UP`, carry a `🧹 clean` button and are removed once cleaned (see below).
- **Topics**: one card per thing worked on this session, sorted 👉 doing / ❓ needs you / ⏳ waiting on others / ⬜ todo / ✅ done. Collapsed it is one line (title + where it stands); expanded it shows: now, background, decided, outputs (GitHub links are clickable and shown as `repo#123`), pending, asks, and the subagents launched for that topic.
- **Agents**: a subagent you launch is filed under the current topic (marked "now"); while running it shows elapsed time and tool-call count, and once finished you can expand the result summary Claude wrote. Agents without a topic are listed under "Other agents".

Session-level sections (Awaiting merge, Summary, Testing, Created, Local changes) fold: click the header (`▾` / `▸`) to collapse or expand; the header keeps showing the item count, e.g. `Local changes (7)`. Local changes starts folded, the others start open; the choice is kept in the session state (reset by `/clear`). The review queue and the topic cards are unchanged (the "Reviewed" part of the queue starts folded).

In **Created**, every row has a `⧉ copy` button, and the header has `⧉ copy all`. By default (`copyFormat: rich`) the copy is a real hyperlink, like Tab Copy: the plugin writes an HTML flavor (`<a href="url">label</a>`; for copy all a `<ul>` of links) plus a plain-text flavor (`label url`, one per line) through the operating system, so pasting into Lark, Notion, Slack, Gmail or Word gives a clickable link. Mechanism per platform: Windows runs the system `powershell.exe` (Windows PowerShell 5.1, `-STA`) with `System.Windows.Forms.Clipboard` and a CF_HTML block (UTF-8); macOS runs `osascript` setting `«class HTML»` plus text; Linux uses `wl-copy --type text/html`, else `xclip -selection clipboard -t text/html` (HTML flavor only). Labels and URLs are passed as data (JSON on stdin, or hex literals), never spliced into a command line. If the runtime cannot start a process, the platform is unsupported, or a tool fails, the copy falls back to the Markdown link `[label](url)` through the host's `$.ui.copy` (terminal clipboard tool / OSC 52). The button briefly shows `✓ Copied (rich link)`, `✓ Copied (Markdown)` or `✗ Copy failed`. Only Windows is verified so far; macOS and Linux are untested.

**Created** is grouped by type, in this order and hiding empty groups: **Issues** (a numbered list), **PRs** (a plain bullet list), **Other** (pages and the rest; a plain bullet list). An entry with `parent` (the url of its epic / parent issue) is listed under that parent as a sub-item (`1.1`, `1.2`, ...); if the parent is not in the list, or is itself a sub-issue, the entry is shown at top level. `kind` is `issue`, `pr` or anything else (page ...); without a `kind` it is inferred from the url (`/pull/N` is a PR, `/issues/N` is an issue, otherwise Other). Each group title has a `⧉ copy group` button, and `⧉ copy all` copies every group; a row's own `⧉ copy` is unchanged. The copy keeps the structure in all three `copyFormat`s: `rich` writes HTML `<p><b>Issues</b></p><ol><li><a>…</a><ol><li><a>…</a></li></ol></li></ol><p><b>PRs</b></p><ul>…</ul>` plus a plain-text flavor (`Issues` / `1. label url` / `   1.1 label url` / `PRs` / `- label url`); `markdown` writes `**Issues**`, `1. [label](url)`, three-space-indented `   1. [label](url)` sub-items, `**PRs**`, `- [label](url)`; `plain` writes the plain-text form. Group names follow `uiLanguage` (en: Issues / PRs / Other; zh and zh-TW: Issue / PR / 其他).

`copyFormat` (setting): `rich` (default), `markdown` (always `[label](url)` text, no process started) or `plain` (`label url` text).

Session-level sections (Summary, Testing, Created) belong to the whole session, not to a topic, and are hidden while empty. Top to bottom: Review queue, Awaiting merge, Summary, Parked prompts, Testing, Created, Local changes, Topics, Other agents.

The pane opens by itself the first time it has content; reopen it with `/tracker`.

## Cleanup button, merged-PR detection and answer buttons (0.10.0)

- **Cleanup button.** `set_session.changes[]` entries take an optional `path` (the directory, worktree or branch to clean). Every entry with `cleanup: true` gets a `🧹 clean` button. Clicking it puts a request such as `Please clean up: <label> (<path or detail>)` into the prompt box (`$.prompt.fill`, append mode); it is **never sent**. The plugin itself never deletes anything and never runs a process for this: Claude does the cleaning after you send the request, through your normal permissions. If there is no prompt box to fill, the same text is copied to the clipboard instead.
- **Merged PRs leave "Awaiting merge" by themselves.** For `merges[]` entries whose url looks like `https://github.com/<owner>/<repo>/pull/<n>`, the plugin runs the read-only command `gh pr view <url> --json state,mergedAt` (argv array, no shell, 15 s timeout, one PR at a time) when a PR is added, when a session starts with PRs waiting, and then every `mergeCheckMinutes` minutes (default 5, `0` turns it off), only while the list is non-empty. A merged PR is removed from Awaiting merge (it stays under Created) and a toast `PR merged: <label>` shows. A PR closed without merging stays, with a `[closed]` badge. If `gh` is missing, not logged in, or fails, the PR is skipped silently until the next period. This uses your **local `gh` login**; the plugin never switches accounts, never sets `GH_TOKEN` and runs nothing but `gh pr view`.
- **Answer buttons for questions.** Each `asks[]` item of `set_topics` is either a string (as before) or `{question, options: [{label, reply?}]}`. In the review queue, every option of the open item is a button; clicking it puts `reply` (default: the label) into the prompt box (replacing it when the box is empty, appending otherwise), and never sends. Without a prompt box the reply is copied instead. Claude is told to give 2-4 options, put the recommended one first with "(recommended)" in its label, and make `reply` the exact answer text you would type.

## Parked prompts

Sometimes you think of a question you do not want to ask right now. Park it, and ask it later.

- **Save**: type `/park <text>` (stored; the text is **not** sent to Claude and starts no turn), or tell Claude "park that" / "save this for later" and it calls `park_prompt`.
- **Storage**: one list for the whole machine, not per session: every repo and every session shares it, and `/clear`, `/compact` and restarts never touch it. It is kept in the plugin's own store (`$.store`), a JSON file under your Claude Code configuration directory (`plugins/store/`, named after the plugin). Each item: `id`, `text`, `created_at`, `repo`, `session` (`id` and `name`), `status` (`open` or `asked`), `asked_at`. `repo` is the git top-level directory name (the main working tree's for a worktree), or the last segment of the working directory outside git. The plugin API gives no session title, so `session.name` is the date and time the session began.
- **Pane section** "Parked prompts" (hidden when empty, `showParked` turns it off): grouped repo, then session, then item. The current repo is on top and open; other repos are folded and show their count. Inside a repo the current session is open, others are folded (date and count). An item is one truncated line with its time, and four buttons: `↵ fill` (puts the text in the prompt box, after what you already typed; it does not send), `⧉ copy` (plain text), `✓ asked` (marks it asked and hides it) and `✗ delete`. Asked items are hidden; a repo header offers `show asked (n)`, where each asked item has `↺ reopen`.
- **Claude can read them**: say "show my parked prompts" and Claude calls `list_parked`.

Shared storage caveat: the store file is per plugin install, so the same plugin installed twice (for example from two marketplaces, or loaded with `--plugin-dir`) keeps separate lists.

## Session lifecycle

| When | Pane |
|---|---|
| `/compact` (manual or automatic) | kept, and the whole record (topics, summary, testing, created, awaiting merge, local changes) is handed to the compaction summary so Claude realigns with it afterwards |
| `/clear` | emptied (topics, agents, summary, testing, created, awaiting merge, local changes), new work starts; the saved copy is deleted too, so it is not restorable |
| Restart of Claude Code, `claude --resume` / `--continue` | restored from the saved copy (see "Pane survives restarts") |
| New session (new session id) | starts empty; if a recent pane of the same repo and folder is saved, a `↺ Restore` button offers it |

Only this session's work belongs on the pane. Put follow-ups that outlive the session in your own project's tracker.

## Copy buttons, a Done section, multi-line background (0.13.0)

- **`⧉ copy` on every topic card (collapsed or expanded) and every review-queue item** (reviewing, waiting, reviewed), with the same `✓ Copied` / `✗ Copy failed` feedback as the Created links. The copy is plain text that works in another session or pasted to a person: for a card, the title (`id. title (status)`), Now, Background exactly as written (line breaks kept), Decided, Still open, Questions for you (with their options) and Outputs (full URLs), leaving out empty parts; for a queue item, `R# title`, Points, Question and Options, your replies, the decision (or why it was not needed) and the agent's full stored report last. The section labels follow `uiLanguage` (en, zh, zh-TW).
- **Done topics are folded** into one `Done (n)` section after the open ones, folded by default (click the header, same mechanism as the other sections); each card inside can still be expanded and copied. No done topic, no section. The open ones keep their order and the stats line is unchanged.
- **A multi-line Background** is shown line by line as written, and ``` fence lines are dropped, on the pane and in copies.

## Review queue (0.12.0)

Subagent results used to pile into the conversation all at once, some never reached the pane, and questions already asked could get lost. Now there is one queue and one rule: Claude goes through **one** item with you at a time.

- **Results queue themselves.** When a subagent of the main conversation reports back, the result is queued as `R1`, `R2`, ... (ids only ever go up) and marked not reviewed, with no action from Claude. The report text is delivered unchanged (and the host's review / warning stay), with one short note appended for Claude: queued as R#; give it points and the question with `review_queue`; drop it with a reason if you need not see it; do not relay it in the conversation while another item is open. A failed or stopped agent is queued and marked. A call from a subagent changes nothing. The same agent reporting again (a `SendMessage` resume) updates its earlier item while that is still unreviewed. A resumed agent also counts as running again on the pane, so its next answer is recorded (before 0.12.0 it was not). Subagents of subagents are not queued.
- **`review_queue` tool.** `add` (Claude's own question), `update` (title, points, question, options, topic, urgent), `ask` (start going through an item), `keep` (your message was not an answer, the item stays open), `close` (with your decision, required), `drop` (with a reason, required), `pause` (a reason: you asked to stop or changed the subject, so nothing pushes Claude to ask the next item until the next `ask`). Nothing is deleted. One call handles keep / close / drop, then add, update, ask in that order, so "close this one, open the next" is one step. Only one item can be open: asking another one while one is open is refused, naming the open item. The result says which item is open, how many are not reviewed and which is next (urgent first, then oldest). Claude is told to present an item as background, then the result, then one question.
- **`asks[]` of `set_topics`** each become a queue item (the same topic and question text is never queued twice). Replacing or clearing `asks[]` later does not remove them; the `set_topics` result lists the topic's unfinished items. `set_agent_summary` also fills the points of that agent's item.
- **Your replies are recorded.** While an item is open, what you type (not notifications, scheduled prompts, other sessions' messages or slash commands) is added to that item (cut to 1500 characters) and shown on the pane as `you replied "…" HH:MM, to be confirmed`, until Claude deals with it. Your text always goes through to Claude unchanged.
- **What Claude still owes the queue is saved, for a Stop hook of yours.** The plugin cannot stop a reply from ending: Claude Code deliberately skips `classic.Stop` for user-tier plugins (live check, 2.1.348: `classic.Stop bypassed ... (tier user)`), so 0.12.0 has no Stop hook of its own. Instead every save of the pane writes `data.stopReasons` (an array of strings, always present, empty when nothing is owed; always empty when `enforceQueue` is `false`) into the session record, and the record is on disk before the turn ends. It lists: an agent result with no points yet (with an excerpt of it); a reply of yours the model has seen that nothing closed, dropped or kept; the open item was closed, others wait and the next one was not asked (not after `pause`). Only what the model has **already been given** counts: a result or reply that arrived after the last model request (`turn.step` of the main loop) is not owed until the next request, and `keep` only covers replies the model has seen.
- **Reading it from a Stop hook (example).** The record is a plain JSON file the plugin writes itself, `~/.claude/plugins/store/task-tracker_*.json` (the plugin's store, `$.store`), key `session:<session_id>`, holding `savedAt` (ms) and `data.stopReasons`. Its format is this plugin's own and may change between versions (the field is `stopReasons` since 0.12.0). In `settings.json`:
  ```json
  { "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "python ~/.claude/task-tracker-stop.py" } ] } ] } }
  ```
  and the script reads the Stop input from stdin (`session_id`, `stop_hook_active`), exits quietly when `stop_hook_active` is true, finds the record, and if `stopReasons` is not empty prints `{"decision": "block", "reason": "<the reasons joined>"}`:
  ```python
  import glob, json, os, sys
  e = json.load(sys.stdin)
  if e.get("stop_hook_active"): sys.exit(0)
  for f in glob.glob(os.path.expanduser("~/.claude/plugins/store/task-tracker_*.json")):
      rec = json.load(open(f, encoding="utf-8")).get("session:" + e["session_id"])
      reasons = (rec or {}).get("data", {}).get("stopReasons") or []
      if reasons:
          print(json.dumps({"decision": "block", "reason": "The review queue is not finished:\n- " + "\n- ".join(reasons)}))
          break
  ```
- **Saved and kept like the rest of the pane**: stored, restored after a restart, emptied by `/clear`, and carried into the `/compact` summary (every unfinished item with your last reply). Reviewed and dropped items keep the last 50; unfinished items are never cut, nor your replies. Panes saved before 0.12.0 load with an empty queue. The old "Needs you" section is gone: the queue replaces it, and answer buttons still only fill the prompt box.

## Pane survives restarts (0.11.0)

The pane lives in the host's session state, which is in memory: before 0.11.0 an app update, a restart or a resumed background job brought it back empty. Now every change is also saved, and put back when the plugin starts again.

- **What is saved**: the session record: topics, now, summary, testing, created, awaiting merge (and the closed-PR badges), local changes, agents with their result summaries, the review queue (0.12.0), and the time of the last update. **Not saved** (back to defaults after a restart): which cards or sections are folded, the "copied" flash, and the parked-prompt fold state. Parked prompts are not part of this: they have their own store and always survived.
- **Where**: the plugin's own store (`$.store`, the same JSON file as the parked prompts, under `plugins/store/` in your Claude Code configuration directory), one key per session: `session:<session id>` holding `repo`, `cwd`, `sessionName`, `savedAt` and the data. Nothing outside that file is written.
- **When**: write-through after every `set_topics`, `set_session`, `set_agent_summary`, every agent start / tool count / finish and every merged-PR removal. Writes are coalesced, and the tool calls wait for the write, so a restart right after an update loses nothing.
- **Restore**: when the plugin starts (session start or hot reload) and the pane is empty, the record saved under the current session id is loaded and the pane shows `Restored after a restart (saved <time>)`. A pane that already has content (a hot reload) is never overwritten from the store. `claude --resume` and `--continue` keep the session id (checked on Claude Code 2.1.311: a resumed run wrote to the same `session:<id>` key and found its earlier topics), so they restore exactly.
- **A new session id** (a plain `claude`, `--fork-session`, any process that starts a new conversation): nothing is attached silently. If a record of the same repo **and** the same working directory, saved within the last `paneRestoreHours` hours (default 24), exists, the empty pane shows one button `↺ Restore the last pane of this folder (saved <time>, <n> topic(s))`. Clicking it loads that pane and moves the record under the new session id. Without the click, nothing of another session is shown.
- **`/clear`** starts a new session id with an empty pane, as before, and deletes the saved record of the cleared session, so it is not offered again. Close and reopen is not `/clear`: the pane comes back.
- **Retention and size**: records older than `paneRetentionDays` days (default 14; `0` drops every older record) are deleted when a session starts, and so are unreadable ones; the current session's record is never pruned. One record is capped at 256 KiB of JSON (agent reports are shortened first, then dropped, then the oldest agents, created and testing links); all records together are kept under about 3 MiB (the oldest go first), inside the store's 4 MiB limit shared with the parked prompts. If the store still refuses a write, the pane keeps working and shows `⚠ The pane could not be saved`.

## Install

At the prompt of a Claude Code terminal session (user scope makes it available in every repo):

```
/plugin install task-tracker --marketplace jackywooks/task-tracker
```

Answer `y` to add the marketplace, then pick a scope. From a shell: `claude plugin install task-tracker --marketplace jackywooks/task-tracker`. Requires Claude Code 2.1.275 or later. Try it without installing: `claude --plugin-dir <path to this folder>`.

## Configuration

Set when installing, or later in `/config` (each field is a row there):

| Option | Default | Meaning |
|---|---|---|
| `title` | `Task Tracker` | Title of the pane (also used in the tool descriptions). |
| `language` | empty | Language Claude writes the cards in, e.g. `Simplified Chinese`. Empty follows the language of the conversation. |
| `uiLanguage` | `en` | Language of the fixed pane labels: `en` (English), `zh` / `zh-CN` (Simplified Chinese) or `zh-TW` (Traditional Chinese). Unknown values fall back to `en`. |
| `asksOnTop` | `true` | Show the review queue (open item, waiting items, reviewed items) on top. |
| `enforceQueue` | `true` | Write what the model still owes the review queue into the saved record (`data.stopReasons`) for your own Stop hook to read, see "Review queue (0.12.0)". `false`: always empty, the queue is only recorded. |
| `showSummary` | `true` | Show the session Summary section. |
| `showParked` | `true` | Show the Parked prompts section. |
| `mergeCheckMinutes` | `5` | How often (minutes) to check the PRs under Awaiting merge with the local `gh` login (read-only `gh pr view`) and drop merged ones. `0` turns it off. |
| `paneRetentionDays` | `14` | Saved panes older than this many days are deleted when a session starts. `0` deletes every older one. |
| `paneRestoreHours` | `24` | When the session id changed, the newest saved pane of the same repo and folder within this many hours is offered as a restore button. |
| `copyFormat` | `rich` | Copy format of Created links: `rich` (HTML + text hyperlink via the OS, Markdown fallback), `markdown`, `plain`. |

## Tools Claude uses

| Tool | Purpose |
|---|---|
| `mcp__task-tracker__set_topics` | Merge-update cards by `id`: pass only the topics that changed and only the changed fields (an empty array clears a field). Fields: `title`, `status` (doing, waiting, blocked, todo, done), `line`, `background`, `decided[]`, `outputs[]`, `pending[]`, `asks[]` (each a string, or `{question, options: [{label, reply?}]}` for answer buttons; each also enters the review queue); plus `now` (id of the current topic) and `remove` (delete cards). |
| `mcp__task-tracker__set_agent_summary` | After a subagent finishes and its report is read, record what it delivered (2-5 points, also set as the points of its queue item); can re-file it under another topic with `topic`. |
| `mcp__task-tracker__review_queue` | The review queue: `keep` / `close` / `drop` / `add` / `update` / `ask`, see "Review queue (0.12.0)". |
| `mcp__task-tracker__set_session` | Session-level record: `summary` (text, replaces the old one), `testing[]` (`{label, url, note?}`, URLs under test), `created[]` (`{label, url, kind?, parent?}`, issues / PRs / pages created; `parent` is the epic / parent issue url of a sub-issue), `merges[]` (`{label, url, topic?}`, PRs awaiting your merge), all merged by `url`; `changes[]` (`{label, detail?, path?, cleanup?}`, local changes; `path` is what to clean, and `cleanup: true` shows a `🧹 clean` button) merged by `label`; `untest_urls[]` deletes from testing only, `merged_urls[]` deletes from merges only (the PR stays under Created), `remove_urls[]` deletes from testing, created and merges all at once (generally for entries added by mistake), `remove_labels[]` deletes from changes. Claude is told to add a link right after creating an issue / PR / page, to add a PR to `merges` when it opens it and drop it with `merged_urls` when you merge, to list a preview URL while you test it and drop it with `untest_urls` afterwards, to record local changes (with `cleanup: true` for temporary leftovers) and remove them once cleaned, and to keep the summary current. |

| Tool | Purpose |
|---|---|
| `mcp__task-tracker__park_prompt` | `{text}`: save a prompt to ask later. Claude is told to call it only when you ask it to park or save something. |
| `mcp__task-tracker__list_parked` | `{repo?, status?}` (`status`: `open` or `asked`): read the parked prompts, for example when you say "show my parked prompts". |
| `mcp__task-tracker__update_parked` | `{id, status?, text?, delete?}`: mark asked or reopen, rewrite, or delete one parked prompt. |

Rules baked into the tool descriptions:

- **One open question, one card.** When one thing spawns several questions for you, give each its own card (`background` says what it is and why it needs deciding, `asks` holds the full question with options and a recommendation) and keep one separate overview card for progress. Each ask becomes a queue item that stays until closed; change a question with `review_queue` `update` rather than re-sending `asks`.
- **Codes come with names.** When plan steps use codes (P0, A1, B2), write "code name" everywhere the code appears (e.g. "A2 Board and write scope moved to config"), never the bare code. A plan-type topic (a multi-step project) gets one overview card whose `pending` / `outputs` list all steps, one per line, as "code name: status", so the codes in Claude's replies can be matched to the pane.
- Outputs carry full URLs; the pane shortens GitHub links and keeps them clickable.
- No circled digits (they break terminal width); use (1)(2).

## Development

```
claude plugin validate <path to this folder>
```

Type check: once the engine has loaded the plugin it writes types and a `tsconfig.json` under `.claude-plugin/types/` (git-ignored); then run `tsc -p <path to this folder>`. The line matching the MCP tool name in `tool.call` hooks may report TS2589 (type instantiation too deep); it does not affect runtime.

## License

MIT — see [LICENSE](LICENSE).

---

## 简体中文说明

task-tracker 是 Claude Code 插件：在对话旁边放一个「事项总览」侧栏，记录本会话说过什么、定了什么、产出什么、还差什么，不用往上翻聊天记录。同时做几件事时，每件事一张可折叠卡片；待你过目的东西（subagent 结果、待你回答的问题）汇总在置顶的「审阅队列」，一次只和你过一件。

- 安装：`/plugin install task-tracker --marketplace jackywooks/task-tracker`（用户级，所有 repo 可用）。
- 配置（安装时或 `/config`）：`title` 面板标题（默认 Task Tracker，可填「事项总览」）；`language` 卡片写作语言（留空跟随对话，如填 `Simplified Chinese`）；`uiLanguage` 面板固定文字 `en`（英文）/ `zh` 或 `zh-CN`（简体）/ `zh-TW`（繁体，台湾用语）；`asksOnTop` 是否置顶审阅队列；`enforceQueue` 是否把「还欠队列的事」写进存盘记录供你的 Stop hook 读取（默认开）。
- 一个待定问题一张卡；计划步骤用代号时，凡出现代号都写「代号 名称」，计划类话题要有总览卡列出全部步骤「代号 名称：状态」。
- `/compact` 保留面板并把内容交给摘要；`/clear` 清空；新会话从空开始；只放本会话的事。
- 会话级三块（与「话题」同级、为空不显示）：「总结」（几行，做成了什么、还差什么）、「测试中」（正在测的 URL，可点）、「已创建」（本会话建的 issue / PR / 页面链接，可点）；由工具 `set_session` 写入，`showSummary` 可关总结。另有「等合并」（本会话开出、等你合的 PR，紧贴「等你」下方）与「本机改动」（会话后仍留在本机的定时任务 / 环境变量 / 账号 / 部署 / memory 等，临时 worktree / 分支 / 测试 session / 临时目录标「待清理」）。面板顺序：等你、等合并、总结、测试中、已创建、本机改动、话题。`/compact` 一并交给摘要，`/clear` 清空。
- 会话级区块（等合并、总结、测试中、已创建、本机改动）点标题（`▾` / `▸`）可收起 / 展开，标题后始终显示条数（如「本机改动 (7)」）；「本机改动」默认收起，其余默认展开；状态存在会话 state，`/clear` 重置；「等你」和话题卡片不变。「已创建」每行有「⧉ 复制」按钮，标题处有「⧉ 全部复制」。默认（`copyFormat: rich`）复制的是真正的富链接（类似 Tab Copy）：通过操作系统同时写入 HTML（`<a href="url">label</a>`，全部复制为 `<ul>` 列表）和纯文本（`label url`，每行一条），粘贴到 Lark、Notion、Slack、邮件、Word 都是可点的链接。各平台机制：Windows 调系统自带 `powershell.exe`（5.1，`-STA`）+ `System.Windows.Forms.Clipboard` 写 CF_HTML（UTF-8）；macOS 用 `osascript` 设 `«class HTML»` 与文本；Linux 用 `wl-copy --type text/html`，否则 `xclip -selection clipboard -t text/html`（仅 HTML）。label / url 只作为数据传入（stdin 的 JSON 或十六进制字面量），不拼进命令行。运行时不允许起子进程、平台不支持或工具失败时，退回 Markdown 链接 `[label](url)`（走宿主 `$.ui.copy`）。按钮短暂显示「✓ 已复制（富链接）」/「✓ 已复制（Markdown）」/「✗ 复制失败」。目前只在 Windows 验证过，macOS / Linux 未验证。配置项 `copyFormat`：`rich`（默认）/ `markdown`（始终 `[label](url)` 文本）/ `plain`（`label url` 文本）。
- 「已创建」按类型分组，顺序为 **Issue**（编号列表）→ **PR**（普通项目符号列表）→ **其他**（页面等，普通项目符号列表），空组不显示。带 `parent`（所属 epic / 父 issue 的 url）的条目缩进挂在父项下面，用子编号（`1.1`、`1.2`…）；父项不在列表里、或父项本身也是子 issue 时，按顶层显示。`kind` 取 `issue`、`pr` 或其他（page 等）；没给 `kind` 时按 url 推断（`/pull/N` 为 PR，`/issues/N` 为 issue，其余归「其他」）。每组标题旁有「⧉ 复制本组」，「⧉ 全部复制」按分组输出；单行「⧉ 复制」不变。三种 `copyFormat` 都带结构：`rich` 写 HTML `<p><b>Issue</b></p><ol><li><a>…</a><ol><li><a>…</a></li></ol></li></ol><p><b>PR</b></p><ul>…</ul>` 加纯文本（`Issue` / `1. label url` / `   1.1 label url` / `PR` / `- label url`）；`markdown` 写 `**Issue**`、`1. [label](url)`、缩进三空格的 `   1. [label](url)` 子项、`**PR**`、`- [label](url)`；`plain` 写纯文本形式。组名随 `uiLanguage`（zh 与 zh-TW：Issue / PR / 其他）。

- **待问（Parked prompts）**：想问但当下不问的问题，存起来稍后再问。`/park <内容>` 存一条（只存储，**不会发给 Claude**，也不触发回合），或对 Claude 说「存起来」由它调用 `park_prompt`。存储是整台机器共用的一个库：所有 repo、所有会话共享，`/clear`、`/compact`、重开都不清；放在插件自己的 store（`$.store`，Claude Code 配置目录下 `plugins/store/` 里的一个 JSON 文件）。每条含 `id`、`text`、`created_at`、`repo`（git 顶层目录名，worktree 取主工作树；不在 git 里取工作目录末段）、`session`（`id` 与 `name`；API 没有会话标题，`name` 为会话开始的日期时间）、`status`（`open` / `asked`）、`asked_at`。面板新增「待问」区块（紧跟「总结」，为空不显示，`showParked` 可关）：按 repo → 会话 → 条目分组；当前 repo 置顶并展开，其他 repo 收起并显示条数；repo 内当前会话展开，其他会话收起（显示日期和条数）。每条一行（截断）加时间，按钮：`↵ 填入`（把文字放进输入框，追加在已有草稿后，不发送）、`⧉ 复制`（纯文本）、`✓ 已问`（标记并隐藏）、`✗ 删除`；已问默认隐藏，repo 标题处可「显示已问 (n)」，已问条目有「↺ 恢复」。对 Claude 说「把待问拿出来」，它会调用 `list_parked`；`update_parked` 用于改状态 / 改文字 / 删除。注意：store 文件按插件安装区分，同一插件装了两份（如两个 marketplace，或用 `--plugin-dir` 加载）会各有一份列表。
- **清理按钮 / 自动识别已合并 PR / 问题选项按钮（0.10.0）**：`set_session.changes[]` 新增可选 `path`（要清理的目录、worktree 或分支）；`cleanup: true` 的条目带 `🧹 清理` 按钮，点击只把「请清理：<label>（<path 或 detail>）」填进输入框（追加，**不发送**），插件本身不删任何东西、也不为此起进程，清理由 Claude 在你发送后按正常权限执行；没有输入框时改为复制。「等合并」里 url 形如 `https://github.com/<owner>/<repo>/pull/<n>` 的 PR，插件用只读的 `gh pr view <url> --json state,mergedAt`（argv 数组、无 shell、单次 15 秒超时、逐个检查）判断状态：新增时、会话启动时有待合并 PR 时检查一次，之后每 `mergeCheckMinutes` 分钟（默认 5，`0` 关闭）检查，列表为空时不跑。已合并的从「等合并」移除（仍留在「已创建」）并弹出提示「PR 已合并：<label>」；已关闭未合并的保留并标 `[已关闭]`；`gh` 缺失、未登录或出错时静默跳过。使用的是你本机的 `gh` 登录，插件不切换账号、不设置 `GH_TOKEN`，只执行 `gh pr view`。`set_topics` 的 `asks[]` 每项可以是字符串（和以前一样），也可以是 `{question, options: [{label, reply?}]}`：「等你」里每个选项是一个按钮，点击把 `reply`（默认取 label）填进输入框（输入框为空时替换，否则追加），不发送；没有输入框时改为复制。Claude 会被告知给 2–4 个选项、推荐项排第一并在 label 里写「(recommended)」、`reply` 写你会输入的原话。
- **重启后面板保留（0.11.0）**：面板数据原本只在宿主的会话 state（内存）里，应用更新 / 重启 / 后台任务被新进程接管后会回到空白。现在每次变动都会同时存盘，插件再次启动时放回。保存的是会话记录：话题、now、总结、测试中、已创建、等合并（含已关闭标记）、本机改动、agent 及其结果摘要、更新时间；折叠状态、「已复制」提示不保存。待问另有自己的存储，一直不受影响。位置：插件自己的 store（与待问同一个 JSON 文件），每个会话一个键 `session:<会话 id>`（含 `repo`、`cwd`、`sessionName`、`savedAt` 与数据）。每次 `set_topics` / `set_session` / `set_agent_summary`、每次 agent 启动 / 计数 / 结束、每次自动移除已合并 PR 都写入（合并写入；工具调用会等写完才返回）。恢复：插件启动（会话开始或热重载）且面板为空时，读取当前会话 id 的记录，面板显示「已在重启后恢复（保存于 …）」；面板已有内容（热重载）绝不会被存盘数据覆盖。`claude --resume` / `--continue` 沿用同一个会话 id（在 Claude Code 2.1.311 上实测：续接后写入同一个 `session:<id>` 键，并找回了之前的话题），所以能精确恢复。会话 id 变了（新开的 `claude`、`--fork-session` 等）：不会悄悄挂上别的会话的数据；若存在同 repo 且同工作目录、`paneRestoreHours` 小时（默认 24）内保存的记录，空面板会出现一个按钮「恢复此目录上次的面板」，点击才载入并把记录改挂到新会话 id 下。`/clear` 照旧得到新会话 id 和空面板，并删除被清空会话的存档，不会再被提供恢复。保留与容量：`paneRetentionDays`（默认 14，`0` 即删除所有更早的）天前的记录与损坏记录在会话启动时删除，当前会话的记录不会被清；单条记录上限 256 KiB（先缩短 agent 报告，再丢弃报告，再丢最旧的 agent / 已创建 / 测试中链接），全部记录合计控制在约 3 MiB（先删最旧的），不超过与待问共用的 4 MiB store 上限；若 store 仍拒绝写入，面板照常使用并显示「⚠ 面板无法保存」。配置项：`paneRetentionDays`、`paneRestoreHours`。
- **复制按钮、已完成区块、多行背景（0.13.0）**：每张话题卡（收起、展开都有）和每个审阅队列项（正在过 / 未过 / 已过）都有「⧉ 复制」，反馈沿用「已创建」的 ✓ / ✗；复制出来是纯文本，拿去别的 session 或贴给人就能接着做。卡片：`id. 标题（状态）`、现在、背景（原文，保留换行）、已定、还差、待答问题（带选项）、产出（完整 url），空的段不写；队列项：`R# 标题`、要点、问题和选项、你的回复、决定（或不用过的原因）、最后是 agent 的完整报告（已存的全文）。段落标签随 `uiLanguage`。已完成（done）的话题集中到列表末尾一个默认收起的「已完成 (n)」区块，点标题展开，里面每张仍可单独展开、复制；没有就不显示，未完成的顺序和统计不变。背景有多行时按原换行显示，``` 围栏行在面板和复制里都去掉。
- **审阅队列（0.12.0）**：原来 subagent 的结果一股脑堆进对话、有的没出现在面板、问过的问题会掉。现在有一条队列，规则只有一条：Claude 一次只和你过**一件**。结果自动入队：主对话的 subagent 回报后，自动记为 `R1`、`R2`……（编号只增不复用）、标「未过」；报告原文照常送达（宿主的 review / warning 保留），末尾多一段给 Claude 的短说明：已入队 R#、用 `review_queue` 补要点和要你定的事、不需要你看的用 drop 写明原因、有别的项正在过时不要在对话里转述。失败 / 停止的也入队并标明；同一个 agent 续跑再回报，若它之前那项还没过就更新同一项；续跑的 agent 在面板上重新变为「进行中」，第二次回复也会被记录（0.12.0 前收不到，已修）；subagent 内部嵌套的 agent 不入队。工具 `review_queue`：`add`（Claude 自己的问题）、`update`（标题 / 要点 / 问题 / 选项 / topic / urgent）、`ask`（开始过某一件）、`keep`（你这句不是回答，仍在等）、`close`（必须写你的决定）、`drop`（必须写原因）；没有删除。一次调用按 keep / close / drop → add → update → ask 处理，「关掉这件、开下一件」一步完成；已有正在过的项时再 ask 别的会被拒绝并指出哪项开着；返回值写明当前在过哪件、剩几件未过、下一件是哪个（急的在前，再按先后）。给你过一件时按「背景 → 结果 → 一个问题」。`set_topics` 的 `asks[]` 每条也进队列（同 topic + 同问题文字去重），之后换掉或清空 asks 不影响队列项，返回里列出该话题还没关的项；`set_agent_summary` 同时写进对应项的要点。你的回复自动记录：有项正在过时，你本人打的内容（不含系统通知、定时任务、其他 session 的消息、斜杠命令）追加到该项（截到 1500 字），面板显示「你回过「…」HH:MM 待确认」，直到 Claude 处理；文本原样发给 Claude，不改不拦。Stop hook 督促（`enforceQueue`，默认开；只管主对话，已被 Stop hook 续过一次的不再拦，任何异常放行）：agent 来的项还没有要点、正在过的项有你的回复但这一轮没 close / drop / keep、关掉了正在过的项而还有未过的却没 ask 下一件，命中任一条就把这一轮退回一次，一次列全该调什么。面板顶部三块：正在过（标题、要点、问题、选项按钮、状态「等你回」/「你回过…待确认」）、未过（急的在前，点开看要点和问题，每件有「过 R3」按钮把请求填进输入框，不发送）、已过（默认收起，显示你的决定或不用过的原因）；agent 行显示对应 R# 和状态。队列随面板存盘、重启恢复、`/clear` 清空、`/compact` 带进摘要（未完成的项含你最后一条回复）；已过 / 不用过的保留最近 50 条，未完成的与你的回复绝不裁掉；旧存档没有队列时按空队列读取。原来的「等你」区块由队列取代。
- License：MIT。

## 繁體中文說明

task-tracker 是 Claude Code 外掛：在對話旁放一個「事項總覽」側欄，記錄本工作階段談了什麼、決定了什麼、產出什麼、還差什麼。介面語言設定 `uiLanguage` 可選 `en`、`zh`（簡體，同 `zh-CN`）、`zh-TW`（繁體）；填 `zh-TW` 即可讓面板固定文字顯示繁體。卡片內容的語言由 `language` 控制（例如填 `Traditional Chinese`）。

「已建立」每行有「⧉ 複製」按鈕，標題處有「⧉ 全部複製」。預設（`copyFormat: rich`）複製的是真正的富連結（類似 Tab Copy）：透過作業系統同時寫入 HTML（`<a href="url">label</a>`，全部複製為 `<ul>` 清單）與純文字（`label url`，每行一筆），貼到 Lark、Notion、Slack、郵件、Word 都是可點的連結。各平台機制：Windows 呼叫系統內建 `powershell.exe`（5.1，`-STA`）＋ `System.Windows.Forms.Clipboard` 寫入 CF_HTML（UTF-8）；macOS 以 `osascript` 設定 `«class HTML»` 與文字；Linux 用 `wl-copy --type text/html`，否則 `xclip -selection clipboard -t text/html`（僅 HTML）。label / url 僅作為資料傳入（stdin 的 JSON 或十六進位字面量），不拼進命令列。執行環境不允許啟動子行程、平台不支援或工具失敗時，退回 Markdown 連結 `[label](url)`（走宿主 `$.ui.copy`）。按鈕短暫顯示「✓ 已複製（富連結）」/「✓ 已複製（Markdown）」/「✗ 複製失敗」。目前僅在 Windows 驗證過，macOS / Linux 未驗證。設定 `copyFormat`：`rich`（預設）/ `markdown`（一律 `[label](url)` 文字）/ `plain`（`label url` 文字）。

「已建立」依類型分組，順序為 **Issue**（編號清單）→ **PR**（一般項目符號清單）→ **其他**（頁面等，一般項目符號清單），空組不顯示。帶 `parent`（所屬 epic / 父 issue 的 url）的條目縮排掛在父項下面，使用子編號（`1.1`、`1.2`…）；父項不在清單裡、或父項本身也是子 issue 時，視為頂層。`kind` 為 `issue`、`pr` 或其他（page 等）；沒給 `kind` 時依 url 推斷（`/pull/N` 為 PR，`/issues/N` 為 issue，其餘歸「其他」）。每組標題旁有「⧉ 複製本組」，「⧉ 全部複製」依分組輸出；單行「⧉ 複製」不變。三種 `copyFormat` 都帶結構：`rich` 寫 HTML `<p><b>Issue</b></p><ol><li><a>…</a><ol><li><a>…</a></li></ol></li></ol><p><b>PR</b></p><ul>…</ul>` 加純文字（`Issue` / `1. label url` / `   1.1 label url` / `PR` / `- label url`）；`markdown` 寫 `**Issue**`、`1. [label](url)`、縮排三個空格的 `   1. [label](url)` 子項、`**PR**`、`- [label](url)`；`plain` 寫純文字形式。組名隨 `uiLanguage`（zh 與 zh-TW：Issue / PR / 其他）。

**待問（Parked prompts）**：想問但當下不問的問題，存起來稍後再問。`/park <內容>` 存一條（只儲存，**不會送給 Claude**，也不觸發回合），或對 Claude 說「存起來」由它呼叫 `park_prompt`。儲存是整台機器共用的一個庫：所有 repo、所有工作階段共享，`/clear`、`/compact`、重新開啟都不會清掉；放在外掛自己的 store（`$.store`，Claude Code 設定目錄下 `plugins/store/` 裡的一個 JSON 檔）。每條含 `id`、`text`、`created_at`、`repo`（git 頂層目錄名，worktree 取主工作樹；不在 git 裡取工作目錄最後一段）、`session`（`id` 與 `name`；API 沒有工作階段標題，`name` 為工作階段開始的日期時間）、`status`（`open` / `asked`）、`asked_at`。面板新增「待問」區塊（緊接「總結」，為空不顯示，`showParked` 可關）：依 repo → 工作階段 → 條目分組；目前的 repo 置頂並展開，其他 repo 收起並顯示條數；repo 內目前的工作階段展開，其他收起（顯示日期與條數）。每條一行（截斷）加時間，按鈕：`↵ 填入`（把文字放進輸入框，附加在已有草稿後，不送出）、`⧉ 複製`（純文字）、`✓ 已問`（標記並隱藏）、`✗ 刪除`；已問預設隱藏，repo 標題處可「顯示已問 (n)」，已問條目有「↺ 恢復」。對 Claude 說「把待問拿出來」，它會呼叫 `list_parked`；`update_parked` 用於改狀態 / 改文字 / 刪除。注意：store 檔依外掛安裝區分，同一外掛裝了兩份（如兩個 marketplace，或用 `--plugin-dir` 載入）會各有一份清單。

**清理按鈕 / 自動辨識已合併 PR / 問題選項按鈕（0.10.0）**：`set_session.changes[]` 新增可選 `path`（要清理的目錄、worktree 或分支）；`cleanup: true` 的條目帶 `🧹 清理` 按鈕，點擊只把「請清理：<label>（<path 或 detail>）」填進輸入框（附加，**不送出**），外掛本身不刪任何東西、也不為此啟動行程，清理由 Claude 在你送出後依正常權限執行；沒有輸入框時改為複製。「等合併」裡 url 形如 `https://github.com/<owner>/<repo>/pull/<n>` 的 PR，外掛用唯讀的 `gh pr view <url> --json state,mergedAt`（argv 陣列、無 shell、單次 15 秒逾時、逐個檢查）判斷狀態：新增時、工作階段啟動時有待合併 PR 時檢查一次，之後每 `mergeCheckMinutes` 分鐘（預設 5，`0` 關閉）檢查，清單為空時不執行。已合併的從「等合併」移除（仍留在「已建立」）並跳出提示「PR 已合併：<label>」；已關閉未合併的保留並標 `[已關閉]`；`gh` 缺少、未登入或出錯時靜默略過。使用的是你本機的 `gh` 登入，外掛不切換帳號、不設定 `GH_TOKEN`，只執行 `gh pr view`。`set_topics` 的 `asks[]` 每項可以是字串（和以前一樣），也可以是 `{question, options: [{label, reply?}]}`：「等你」裡每個選項是一個按鈕，點擊把 `reply`（預設取 label）填進輸入框（輸入框為空時取代，否則附加），不送出；沒有輸入框時改為複製。Claude 會被告知給 2–4 個選項、推薦項排第一並在 label 裡寫「(recommended)」、`reply` 寫你會輸入的原話。

**複製按鈕、已完成區塊、多行背景（0.13.0）**：每張話題卡（收起、展開都有）和每個審閱佇列項（正在過 / 未過 / 已過）都有「⧉ 複製」，回饋沿用「已建立」的 ✓ / ✗；複製出來是純文字，拿去別的 session 或貼給人就能接著做。卡片：`id. 標題（狀態）`、現在、背景（原文，保留換行）、已定、還差、待答問題（附選項）、產出（完整 url），空的段不寫；佇列項：`R# 標題`、要點、問題與選項、你的回覆、決定（或不用過的原因）、最後是 agent 的完整報告（已儲存的全文）。段落標籤隨 `uiLanguage`。已完成（done）的話題集中到清單末尾一個預設收起的「已完成 (n)」區塊，點標題展開，裡面每張仍可單獨展開、複製；沒有就不顯示，未完成的順序與統計不變。背景有多行時照原換行顯示，``` 圍欄行在面板與複製裡都去掉。

**審閱佇列（0.12.0）**：原本 subagent 的結果一股腦堆進對話、有的沒出現在面板、問過的問題會掉。現在有一條佇列，規則只有一條：Claude 一次只和你過**一件**。結果自動入列：主對話的 subagent 回報後，自動記為 `R1`、`R2`……（編號只增不重用）、標「未過」；報告原文照常送達（宿主的 review / warning 保留），結尾多一段給 Claude 的短說明：已入列 R#、用 `review_queue` 補要點與要你決定的事、不需要你看的用 drop 寫明原因、有別的項正在過時不要在對話裡轉述。失敗 / 停止的也入列並標明；同一個 agent 續跑再回報，若它之前那項還沒過就更新同一項；續跑的 agent 在面板上重新變為「進行中」，第二次回覆也會被記錄（0.12.0 前收不到，已修）；subagent 內部巢狀的 agent 不入列。工具 `review_queue`：`add`（Claude 自己的問題）、`update`（標題 / 要點 / 問題 / 選項 / topic / urgent）、`ask`（開始過某一件）、`keep`（你這句不是回答，仍在等）、`close`（必須寫你的決定）、`drop`（必須寫原因）；沒有刪除。一次呼叫依 keep / close / drop → add → update → ask 處理，「關掉這件、開下一件」一步完成；已有正在過的項時再 ask 別的會被拒絕並指出哪項開著；回傳值寫明目前在過哪件、剩幾件未過、下一件是哪個（急的在前，再依先後）。給你過一件時依「背景 → 結果 → 一個問題」。`set_topics` 的 `asks[]` 每條也進佇列（同 topic + 同問題文字去重），之後換掉或清空 asks 不影響佇列項，回傳裡列出該話題還沒關的項；`set_agent_summary` 同時寫進對應項的要點。你的回覆自動記錄：有項正在過時，你本人打的內容（不含系統通知、排程任務、其他 session 的訊息、斜線指令）附加到該項（截到 1500 字），面板顯示「你回過「…」HH:MM 待確認」，直到 Claude 處理；文字原樣送給 Claude，不改不攔。Stop hook 督促（`enforceQueue`，預設開；只管主對話，已被 Stop hook 續過一次的不再攔，任何例外放行）：agent 來的項還沒有要點、正在過的項有你的回覆但這一輪沒 close / drop / keep、關掉了正在過的項而還有未過的卻沒 ask 下一件，命中任一條就把這一輪退回一次，一次列全該呼叫什麼。面板頂部三塊：正在過（標題、要點、問題、選項按鈕、狀態「等你回」/「你回過…待確認」）、未過（急的在前，點開看要點與問題，每件有「過 R3」按鈕把請求填進輸入框，不送出）、已過（預設收起，顯示你的決定或不用過的原因）；agent 列顯示對應 R# 與狀態。佇列隨面板存檔、重新啟動還原、`/clear` 清空、`/compact` 帶進摘要（未完成的項含你最後一則回覆）；已過 / 不用過的保留最近 50 筆，未完成的與你的回覆絕不裁掉；舊存檔沒有佇列時按空佇列讀取。原來的「等你」區塊由佇列取代。設定 `enforceQueue`（預設開）可關閉督促。

**重新啟動後面板保留（0.11.0）**：面板資料原本只在宿主的工作階段 state（記憶體）裡，應用程式更新 / 重新啟動 / 背景工作被新行程接手後會回到空白。現在每次變動都會同時存檔，外掛再次啟動時放回。儲存的是工作階段記錄：話題、now、總結、測試中、已建立、等合併（含已關閉標記）、本機改動、agent 及其結果摘要、更新時間；摺疊狀態、「已複製」提示不儲存。待問另有自己的儲存，一直不受影響。位置：外掛自己的 store（與待問同一個 JSON 檔），每個工作階段一個鍵 `session:<工作階段 id>`（含 `repo`、`cwd`、`sessionName`、`savedAt` 與資料）。每次 `set_topics` / `set_session` / `set_agent_summary`、每次 agent 啟動 / 計數 / 結束、每次自動移除已合併 PR 都寫入（合併寫入；工具呼叫會等寫完才返回）。還原：外掛啟動（工作階段開始或熱重載）且面板為空時，讀取目前工作階段 id 的記錄，面板顯示「已在重新啟動後還原（儲存於 …）」；面板已有內容（熱重載）絕不會被存檔資料覆蓋。`claude --resume` / `--continue` 沿用同一個工作階段 id（在 Claude Code 2.1.311 上實測：接續後寫入同一個 `session:<id>` 鍵，並找回先前的話題），所以能精確還原。工作階段 id 變了（新開的 `claude`、`--fork-session` 等）：不會悄悄掛上別的工作階段的資料；若存在同 repo 且同工作目錄、`paneRestoreHours` 小時（預設 24）內儲存的記錄，空面板會出現一個按鈕「還原此資料夾上次的面板」，點擊才載入並把記錄改掛到新工作階段 id 下。`/clear` 照舊得到新工作階段 id 與空面板，並刪除被清空工作階段的存檔，不會再被提供還原。保留與容量：`paneRetentionDays`（預設 14，`0` 即刪除所有更早的）天前的記錄與損毀記錄在工作階段啟動時刪除，目前工作階段的記錄不會被清；單筆記錄上限 256 KiB（先縮短 agent 報告，再捨棄報告，再捨棄最舊的 agent / 已建立 / 測試中連結），全部記錄合計控制在約 3 MiB（先刪最舊的），不超過與待問共用的 4 MiB store 上限；若 store 仍拒絕寫入，面板照常使用並顯示「⚠ 面板無法儲存」。設定：`paneRetentionDays`、`paneRestoreHours`。
