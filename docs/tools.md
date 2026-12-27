# Tools in `tryomp`

This extension supplies `read`, `edit`, `eval`, `web`, `ask`, `todo`,
`task` and `ipc`. Delegate through native OMP tasks and use native `wait`.
OMP still owns the model, agent loop, session, compaction and UI. See
[setup](../README.md#start) for prerequisites and launcher defaults.

Avoid other extensions that redefine these tools. The extension resolves
its binary relative to itself and files relative to the OMP working
directory. The config disables automatic intent arguments and
superseding earlier reads, and turns off OMP's browser, selective commit
and disassembler integrations that advertise JavaScript eval namespaces.

Tool descriptions cover common calls. Read `help://<tool>` for full syntax
and examples, or `help://` for the index.

## Evaluation

`eval` takes one string `c`. A leading `$` runs the rest
as a shell script and returns its output, e.g. `$git status`. Otherwise
`c` is Python source in a persistent namespace. Python stdout, stderr
and the last expression reach the model. Strings are returned verbatim,
`None` is silent and other values use `repr`. An exception preserves
assignments and side effects. Example across two calls:

```python
log = run("git log --oneline -20")
log.splitlines()[0]
```

```python
print(len(log))
read("README.md:1-4")
```

`whos()` lists user names and types. `head`, `tail`, `grep` and `diff`
operate on saved data. `In[n]` holds Python source, `Out[n]` the non-`None`
last expression, `_` the most recent such result and `Cmd[n]` the raw
command output. `Cmd[-1]` selects the newest stored command. See `help://eval`
for background jobs. History is local to the live interpreter.
Each mapping retains at most 64 entries with a 32 MiB text budget. `Out`
holds live objects, not snapshots. The budget counts their rendered text,
not the entire object graph. For nonstandard objects supporting weak
references (e.g. open files), `Out` uses weak references. Name objects
you need to keep. Named variables are not evicted. Shell captures are
buffered until Python runs, without starting it.

`cwd` is the initial project `Path`. `help://eval` lists preloaded names
and the `run`, `runner`, `tmpdir` and `parallel` interfaces. `run` starts
a fresh shell for strings and spawns argv lists directly. Nested `read`,
`edit` and `web` check current tool availability. Python file reads through
`read` use raw text and a separate, immediately updated line view. A local
`read` also restores a lost direct edit mapping for the next batch without
replacing a valid mapping. Shell commands and ordinary Python file access
do neither. Use direct `read` for native OMP sources and media.

The extension starts `python3 -I -B` with a private protocol on duplicated
file descriptors. Python's standard library runs with the user's privileges,
independently of tool selection. There is no interpreter heap cap.
Foreground command output must be UTF-8. Individual command captures
and saved results are limited to 32 MiB. Successful previews use up to
4 KiB, errors up to 16 KiB. `cmd://N` preserves command captures over
4 KiB and originals of filtered summaries. `eval://N` preserves results
above their preview limit and successful results eligible for repeat
folding (at least 256 UTF-16 code units with `read` enabled). Both accept
read selectors. `… eval://13:26-84 …` addresses just the missing lines.
The cache is separate from live Python history. Matching blocks of successful
`eval` output can be abbreviated only when the earlier text remains in the
current request. Read the indicated `eval://N` for the full result. The
session log, terminal output and Python objects are not folded.
A short excerpt can surface a diagnostic in an omitted part of a log.
The third occurrence of a long Python line can trigger a model-only
reminder to reuse a value or define a helper. No code is generated or
executed in response to repetition.

Background jobs stop at 32 MiB of output. Invalid UTF-8 is replaced in
these logs. Job handles expose `status` and `code` (`None` without an exit
code). `wait()` and job `until()` default to 60 seconds. Keep named handles
for later inspection. `jobs` drops old completions to bound retained logs.

For an unchanged successful `run` result of at least 1 KiB, the adapter
can pass captured output through an optional local `rtk pipe` filter.
This covers selected test runners, Git views and searches. It never rewrites
or reruns the command. Python receives the original output. A summary replaces
the normal preview only if it saves at least 20% including the `Full:`
link. Read that link for exact text. Missing or failing filters fall back
to the normal preview.

Cancellation stops foreground command groups and interrupts Python. If the
worker cannot respond within 500 ms it is terminated. External effects and
detached children may survive. After a reset, the first new Python call
reports the loss instead of running the code. History is never replayed.
Shell calls do not start Python or consume the reset notice.

Saved sessions checkpoint Python after each completed Python call, including
exceptions. Resume restores the same subset as a [task fork](#delegation)
without replaying code. Inspect `whos()` and the notice about omitted names.
Live jobs are disconnected, not relaunched. Shell captures enter the next
Python checkpoint; `$` alone does not write one. `--no-session` disables
Python checkpoints. Only the latest snapshot is kept. A missing, oversized
(above 32 MiB), incompatible or mismatched snapshot cannot restore state.

### Workspace previews

Inside a Git worktree the extension starts a Linux inotify observer on the
first `eval`. It compares local text immediately before and after each
call, not against HEAD. It includes new untracked files but excludes ignored
untracked paths. Only changes during that interval appear. Concurrent edits
by other writers can also appear. The adapter shows the diff in the UI,
not model context. Only explicit `edit` operations enter undo history.

The observer keeps its baseline in memory. It refreshes changed paths from
Git and disk and rebuilds on directory changes, `.gitignore` changes or
queue overflow. This is a best-effort preview, not an audit log. Only
regular UTF-8 text files up to 1 MiB are considered. The baseline is bounded
at 64 MiB of text and 100,000 paths; previews stop at 256 KiB. An observer
failure does not prevent command execution. OMP may persist preview text in
tool details, including uncommitted content.

## Search

`web` uses OMP's configured web role and fallback chain, including SearXNG.
With `focus`, both `query` and the question go to that same chain in one
search call. If the provider supplies an answer it is labelled as synthesis;
otherwise only hits and a notice are returned. There is no separate research
agent, verified quotation or second model pass. Direct output shows up to
five hits. Python `web(query[, focus])` returns the full list and, with focus,
a second string. Cite actual URLs.

`read("web://8")` lists a stored result set. `read("web://8/1:12-18")`
fetches the first page once, saves readable text before selection and never
silently refetches an expired snapshot. A direct URL is a live request.

## Questions and tasks

`ask` takes Markdown in `c`, not HTML. The extension
escapes the text and builds a native OMP form locally. Arrows move between
options, Space selects, Tab moves between fields, and Enter on Submit sends.
Press `n` on an option to add a note. Paste images in text boxes or notes.
Every option list supports multiple selections and a separate **Other**
text area. Typing there never changes the selection.
Submit a blank field to confirm a skip or fill it in separately.

Adjacent questions share a form. OMP cannot append controls to an open
dialog without losing drafts, so later questions open in the next form.
Esc returns focus to the composer. `/questions` reopens outstanding
questions after a dismissal. Labels, comments, notes, explicit skips and
images arrive in one OMP user message, not in the tool receipt.
`!question` waits, `!` alone waits on outstanding questions and
`-N` withdraws a pending question. `^question` or `!^question` requests restoration of
the accepted text pair if missing from context. This uses OMP context hooks,
not reserved tokens. It does not reattach images after compaction.
Pending questions persist in a saved branch, not drafts.

`todo` takes one task per line in `c`. Optional
`[group]` headings label tasks. Use `1+ finding`, `2> progress`, `3x`,
`4-`, `5~ new text` and `+ task` to complete, start, cancel, reopen,
rename and append. `?` reads the shared board. `1@Peer` transfers an item
and notifies its owner. The root branch stores updates in tool results
and native todo edits. OMP draws the cards and HUD. No auto-continuation.

## Delegation

Work solo by default. Each additional peer must be expected to save
substantially more time than it costs to launch, coordinate and review.
Separate files or independent tasks alone do not qualify. Subagents must
not delegate further unless essential to complete their assignment.

These are model instructions, not a runtime limit on peer count.
`task` launches one local OMP job per call, for example
`{"name":"Review","task":"#2","effort":"high"}`. An exact `#N` assigns
that board item. Otherwise give a self-contained assignment. Independent
agents share the workspace, not a file lock. Coordinate edits first.
Results arrive automatically. Use `wait` when blocked on OMP jobs and
`j.wait()` in `eval` for Python jobs. Native `wait` on owned jobs and
services wakes on completion or a message instead of returning periodic
idle reports. Reply waits retain OMP's timeout behavior. `ipc` accepts `?`
(roster), `@Name text`, `@* text` or `#2 text` to the current owner. Direct
messages can wake idle peers. Use full nested names such as `Review.Tests`.
A single successful task delivery through `wait` can omit the native
wrapper from the model request. The peer name, result and history address
remain available. Native display and storage are unchanged.

Fresh context is the default. Choose `model` from `astra` (GPT-6.3 Astra,
default), `terra` (GPT-6.1 Terra) or `luna` (GPT-6 Luna) on OpenAI Codex.
`effort` is `low`, `medium` (default), `high` or `xhigh`. The default
`persona` is `self` (`~/.omp/agent/SYSTEM.md`). A short name selects
`~/.omp/subagents/<name>.md` instead. OMP's `~/.omp/agent/APPEND_SYSTEM.md` stays in effect across
persona changes. Set up the files before starting OMP.

Send `fork: true` alone in its tool batch. It inherits the parent's model,
persona, tools and projected messages through the call. The result differs
by branch. Prefix reuse does not guarantee a provider cache hit. Above 40%
occupancy OMP must compact the shared prefix once and leave at least 60%
free or the fork fails. The child gets a private copy of cached results,
not the parent's edit permissions. Reread existing files before editing.

Forks copy Python data, history, simple closure-free functions, runners,
paths and standard library module bindings without replaying commands.
Unsupported globals are reported; helpers can still depend on missing names.
Live jobs are observable, but only the original agent can stop them. No
open files, database connections or subprocess handles are duplicated.
A serialized snapshot larger than 32 MiB fails rather than silently truncating.

Use `share("schema", push=["Review"])` only for requested data. This
publishes a plain-data snapshot to **all** current and future teammates
under `schema` at their next Python call. Only `push` recipients are
notified. Omit `push` for silent publication. Names are single-use and
must not be bound by another peer. Busy peers can prevent verification.
Never share secrets. Workers, shares and peer routing are live process
state, not restored from the transcript.

## Addressing

Use `edit` directly for ordinary changes, including patches spanning several
files. Reserve scripted writes for generation and repetitive transformations.
This is guidance for the model, not a restriction on Python or shell access.

`read` takes only `path`, and `edit` only `patch`. For example, after
reading `src/main.rs:8-14`, this patch replaces lines 8–9 and inserts
one line after the original line 14:

```text
@ src/main.rs
:8-9
let path = root.join(name);
:14+
return Ok(());
```

Read `help://read` and `help://edit` for selectors and patch syntax. An edit
can target several files. An empty success is intentional. Expand the
result in OMP or use `edit://` and `edit://N` to inspect changes. `@~ N`
reverses a recorded change, not a command.

The adapter waits for earlier calls in the same assistant message before
accessing files. A read or conflict publishes its new line numbers to the
model **on the next message**. Other calls in the same message still use
the previous numbering. External changes use conservative line alignment.
Repeated or moved lines can require a reread even for unrelated changes.
Ordinary rereads always include the text. A direct `path:8-14:changes`
folds numbered lines that match earlier direct ranges of the same path
in the current request, retaining shifts and continuation notices. Moved
lines, unobserved lines and lines lost to compaction are shown in full.

`chat://` uses OMP's stored branch, including questions and submitted answers.
It cannot reconstruct content already removed from that branch. Native
OMP URIs and common media and documents other than XLSX use OMP's
reader and its own limits. Those reads do not establish text coordinates.
ELF metadata ranges include up to one preceding and three following lines.
On these files `:raw` reads binary data, not metadata. A video preview
counts samples in the grid, not distinct frames in the source.
Local `file.pdf:page1.png` uses `pdftoppm` from `poppler-utils` on PATH
instead of Chrome. Page numbers start at one. Rendering has a 20-second
timeout and scales the long edge to 1600 pixels.

## Formats and limits

- Local and archive text must be UTF-8 without NUL and at most 16 MiB.
  Escape ambiguous filenames with `%25` for `%`, `%3A` for `:`, `%3F`
  for `?` and `%21` for `!`. URLs are always literal.
- Tree-sitter and the Rust, Python, JavaScript and TypeScript grammars
  provide declaration spans without an LSP. Unsupported languages,
  parse errors, bare CR separators and sources over 2 MiB fall back to
  numbered text.
- `ignore` handles project rules. Traversals stop at 100,000 entries.
  `zip` supports stored and deflated members, `tar` and `flate2` handle
  tar and gzip. Bare `.zip`, `.tar`, `.tar.gz` and `.tgz` paths show the
  tree. Repeat `!/path` for up to four archive levels, including Office
  XML (`book.xlsx!/xl/workbook.xml`). The input archive and each tar stream
  are limited to 256 MiB, selected members to 16 MiB. Only a selected
  PDF, PPTX or DOCX is staged in a private temporary directory for the
  native reader. The adapter passes its bytes as base64, not a member path.
- XLSX uses `roxmltree` to follow workbook relationships and read cell
  addresses, not visual layout. `2 A="Fox" C=90` leaves B2 blank. Empty
  rows and cells take no space. Strings use JSON escaping. Numbers are
  stored values, including date serials. Each sheet header identifies
  the workbook's 1900 or 1904 date system. Cell styles label common dates,
  times and percentages or show a custom format code or built-in ID.
  `formula("15/100")=>0.15[percent]` shows a cached result, not a
  recalculation. `sharedFormula(7,ref="B1:B2","A1+1")` defines the group
  referenced by `sharedFormula(7)` on that sheet. Hidden sheets and rows
  retain their data and carry `[hidden]` or `[veryHidden]` markers.
  XML parts are limited to 16 MiB each and 64 MiB total.
- SQLite (`.db`, `.db3`, `.sqlite`, `.sqlite3`) opens read-only. Use
  `file.db:table` for schema and five sample rows, `:table:key` for a
  single primary key or rowid, `:table?where=...&order=id:desc&limit=20&offset=0`
  or `file.db?q=SELECT...`. Table names, keys and query parameters are
  percent-decoded once after splitting. `+` is literal, including in SQL.
  Use spaces or `%20` for spaces and `%26` for `&` in parameter values.
  In SQL (`q` and `where`), encode literal `%` as `%25` even inside
  quoted strings. `?q=SELECT 27%2510` runs `SELECT 27%10` and returns 7.
  `:a%3Ab` selects `a:b`, `:a%253Ab` selects `a%3Ab`.
  `:kv:a%3Fb` looks up `a?b`, `:kv:a%253Fb`
  looks up `a%3Fb`. The same selectors work inside archives. Archived
  databases are standalone snapshots opened in memory without sidecars.
  Column names and rows are JSON arrays.
  SQL NULL is `null`, text is quoted, blobs show byte counts. Queries
  have a ten-second SQLite progress guard and return at most 1,000 rows
  (500 per explicit page). Table counts stop at 10,000.
- `jq` and `timeout` on PATH give native jq expressions a 10-second
  deadline. The query runs as a filter, not a shell command. A missing
  key and a JSON null both yield `null` in jq. Use `:. | has("key")`
  to distinguish them. `curl` fetches HTTP(S) with a 20-second deadline
  and up to five redirects.
  `htmd` converts HTML including tables and code. Use only in a trusted
  environment. Like local reads, these operations have the user's access,
  including to the local network.
- The engine budgets 16 KiB per model read. Follow the supplied address.
  Long single lines can continue at a UTF-8 byte boundary as
  `read://N/offset`. A saved rendering is limited to 32 MiB. Snapshot
  bodies share a 64 MiB FIFO per chat, independent of edit history.

## State and recovery

The adapter starts `omp-tools SESSION.db` per storage operation with a
single JSON request on stdin. The optional `omp-tools --watch` process
observes changes separately from the Python worker.
The library uses `serde`/`serde_json` for the protocol
and saved mappings, `anyhow` for contextual errors, `similar` for line
alignment and diffs, and `rusqlite` for transactions across invocations.
SQLite and the parsers build from bundled C sources.

State is private to the OS user, **not encrypted**. It lives under
`$XDG_STATE_HOME/tryhar/tools` (default `~/.local/state/tryhar/tools`).
The legacy directory name, question records and Python checkpoint format
are retained so existing OMP sessions can resume without a migration.
The database contains source text, command logs, search results and complete
before/after versions of edits, even with OMP `--no-session`. History is
not automatically pruned. OMP may also retain diffs in tool details.
`<session-id>.db.python` contains data, command history and executable
function code in a private file (0600). Never import someone else's state.
The saved tool result identifies the snapshot by digest. Restore requires
the same project directory and compatible Python bytecode. `/clear` removes
the snapshot.
To discard state, close the session and remove its database, sidecars
and lock. This loses the mappings, cached views and undo history.

Resume with the same OMP session ID and branch. A missing store on
resume, a fork with inherited tool results or a mismatch with the last
recorded tool call requires fresh reads of existing files. Old edits
are not undoable across that boundary. Do not drive the same session
from multiple clients.

Writes require regular single-link files without special permission bits.
New files use mode `0600` and LF. Edits preserve ordinary mode bits and
the UTF-8 BOM. LF, CRLF and CR delimit lines. Replacements reuse local
terminators and insertions default to the first line's convention.
Staging with `tempfile` beside the destination allows per-file replacement.
It does not preserve inode
identity, ownership, ACLs or extended attributes. There is no cross-file
atomic visibility or exclusion of unrelated writers. The engine rechecks
each path and attempts rollback on failure only where the written version
still matches. If an edit is interrupted, the next call reports possibly
affected paths instead of replaying writes. Inspect them before continuing.
