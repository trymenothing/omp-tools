# OMP tools

This extension supplies `read`, `edit`, `eval`, `web`, `ask`, `todo`,
`task` and `ipc`. Delegate through native OMP tasks and use native `wait`.
OMP still owns the model, agent loop, session, compaction and UI. See
[setup](../README.md#start) for prerequisites and launcher defaults.

The extension resolves its binary relative to itself and files relative to
OMP's working directory. The config disables automatic intent arguments and
superseding earlier reads, and turns off OMP's browser, selective commit
and disassembler integrations that advertise JavaScript eval namespaces.
The extension shortens the generated project preamble and native `wait`
description at runtime. `omp render-system` doesn't run session hooks.
`python3 rounds.py --help` describes the read-only usage report.

Tool descriptions cover common calls. Read `:/` for links to available
help topics and saved results. `:/help/edit` opens one topic directly.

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
command output. `Cmd[-1]` selects the newest stored command. See `:/help/eval`
for background jobs. History is local to the live interpreter.
Each mapping retains at most 64 entries with a 32 MiB text budget. `Out`
holds live objects, not snapshots. The budget counts their rendered text,
not the entire object graph. For nonstandard objects supporting weak
references (e.g. open files), `Out` uses weak references. Name objects
you need to keep. Named variables are not evicted. Shell captures are
buffered until Python runs, without starting it.

`cwd` is the initial project `Path`. `:/help/eval` lists preloaded names
and the `run`, `runner`, `tmpdir` and `parallel` interfaces. `run` starts
a fresh shell for strings and spawns argv lists directly. Nested `read`,
`edit` and `web` check current tool availability. Python file reads through
`read` use raw text and a separate, immediately updated line view. A local
`read` also restores a lost direct edit mapping for the next batch without
replacing a valid mapping. Shell commands and ordinary Python file access
do neither. Use direct `read` for native OMP sources and media.

The extension starts `python3 -I -B` and uses separate file descriptors
for the worker protocol. The output limits below don't cap the Python heap.

Foreground commands return UTF-8. If decoding fails, invalid bytes and control
characters other than LF and tab appear as `\xNN`, as in byte-range reads.
For exact binary data use `subprocess` in Python. Individual command captures
and saved results are limited to 32 MiB. Successful previews use up to
4 KiB, errors up to 16 KiB. Read the supplied `:/N` link for the complete
text. A command and its unchanged result share one link. If an exception
wraps long command output, the error and original output have separate links.
`… :/13:26-84 …` addresses just the missing lines. The numbers in links
identify snapshots, not Python inputs, command numbers or tool calls.
The cache is separate from live Python history. Matching blocks of successful
`eval` output can be abbreviated only when the earlier text remains in the
current request. Read the indicated `:/N` for the full result. The
session log, terminal output and Python objects are not folded.
An excerpt such as `:/13:42  error …` points to a diagnostic in the gap.
Read `:/13:40-45` for context without repeating the command.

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
queue overflow. It tracks regular UTF-8 text files up to 1 MiB each, with
at most 64 MiB of text and 100,000 paths in the baseline. Previews stop
at 256 KiB. Commands still run if the observer fails. OMP may save the
preview in tool details.

## Search

`web(query)` uses OMP's web role and fallback chain, including SearXNG.
It shows up to five hits. Python `web(query)` returns the full list and
accepts no `focus`.

On the direct tool, `web(query, focus)` sends just `query` to the initial
search. With `modelRoles.smol` configured and `read` enabled, `web` runs
an inline task with [the web persona](../prompts/web.md). The question
and search preview are its assignment. The answer comes back in the same
`web` call, without a peer, notification or `wait`. Otherwise the result
is the ordinary hit list. The researcher has up to eight model turns, the
last reserved for answering with source URLs.

The researcher gets `read` and plain `web`. It starts without the parent
conversation and can use `read` to look up files, dialogue and tool results.
Local reads use current line numbers without moving the parent's edit anchors.

`read(":/web/8")` lists a stored result set. `read(":/web/8/1:12-18")`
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
questions after a dismissal. By default, replies arrive together in an OMP
user message. `!question` waits and `!` alone waits for pending questions.
In either case the answers and images arrive in the waiting tool result.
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

`task` launches one local OMP job per call, for example
`{"name":"Review","task":"#2","effort":"high"}`. An exact `#N` assigns
that board item. Otherwise the task text is the assignment. Peers share
the workspace and can edit the same files concurrently.
Results arrive automatically. Use `wait` when blocked on OMP jobs and
`j.wait()` in `eval` for Python jobs. Native `wait` on owned jobs and
services wakes on completion or a message instead of returning periodic
idle reports. Reply waits retain OMP's timeout behavior. `ipc` accepts `?`
(roster), `@Name text`, `@* text` or `#2 text` to the current owner. Direct
messages can wake idle peers. Use full nested names such as `Review.Tests`.

When `write` is disabled, the model sees `ipc` reply instructions in
incoming messages and automatic task deliveries. A single successful
`wait` delivery can omit the native wrapper. The peer name, result and
history address remain available. Native display and storage are unchanged.

Fresh context is the default. Without `model`, a fresh task uses the
configured `task` role or the current session model if the role is unset.
`model: "fast"` selects the `task-fast` role. Only explicitly configured
`task-` aliases are accepted. OMP resolves the roles using its own model
registry; an unknown alias or unavailable model fails before launch.
See [local configuration](../README.md#local-configuration).

`effort` is `low`, `medium` (default), `high` or `xhigh`. The default
`persona` is `self`, the main session's active system prompt. For a fresh
peer, `persona: "reviewer"` reads `~/.omp/subagents/reviewer.md` as the
**entire system prompt**. Neither the parent's prompt nor `APPEND_SYSTEM.md`
is appended. The assignment is a separate user message. A persona changes
instructions, not tool permissions.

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

`share("schema", push=["Review"])` publishes a plain-data snapshot under
`schema` to all current and future teammates on their next Python call.
`push` selects whom to notify. Omit it for silent publication. Names are
single-use and must not be bound by another peer. Busy peers can prevent
verification. Workers, shares and peer routing last for the current process.

## Addressing

`read` takes one `path` string. Separate independent paths with newlines.
Each section starts with `@ path` and keeps its own selectors, errors and
continuation notices. Once text reaches 16 KiB, remaining paths are listed
without being read. Python `read` takes a single path and returns data.
Use `~/` for the home directory in local reads and edits. It is not expanded
inside an archive. Use `./~/` for a directory literally named `~`.

`edit` takes one `patch`. After reading `src/main.rs:8-14`, this patch
replaces lines 8–9 and inserts one line after the original line 14:

```text
@ src/main.rs
:8-9
let path = root.join(name);
:14+
return Ok(());
```

Read `:/help/read` and `:/help/edit` for selectors and patch syntax. An edit
can target several files. An empty success is intentional. Expand the
result in OMP or use `:/edit` and `:/edit/N` to inspect changes. `@~ N`
reverses a recorded change, not a command.

If some sections fail to validate, nothing is written. When the error
includes `@= ID`, start the next direct patch with that line and resend
only the complete sections for the listed paths. The session database
retains one draft in the same working directory, up to 32 MiB of prepared
before/after text. You can read before retrying. The retry checks the
retained files against disk again and records one undo for the whole patch.
An ordinary patch or undo discards the draft. If the ID is unavailable,
recheck the files and submit the full patch.

The adapter waits for earlier calls in the same assistant message before
accessing files. A read or conflict publishes its new line numbers to the
model **on the next message**. Other calls in the same message still use
the previous numbering. External changes use conservative line alignment.
Repeated or moved lines can require a reread even for unrelated changes.
For reads, `:1-` covers the current file, `:-8` the current tail, and `:8-`
includes lines appended since the previous read. Explicit endpoints still
refer to the earlier lines. Ordinary rereads always include the text.
`path:8-14:changes` folds identical numbered lines from earlier direct reads
of the same local file still in context. Shifts and continuations remain
visible. Lines lost to compaction are shown in full.

`:/chat` shows dialogue on the stored branch since the last `/clear`, including
questions and submitted answers. `:/chat:?term` searches it without matching
tool output. `:/chat/2` lists tool batches for the second exchange. `:/chat/2/3`
shows the third batch with arguments and results. `:/logs` and `:/web` list
up to 25 recent retained outputs and searches respectively. Read a literal
local path starting with `:/` as `./:/…`.

Native OMP URIs and common media and documents other than XLSX use OMP's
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
  provide declaration spans without an LSP. Code up to 2 KiB appears in
  full. Unsupported languages, parse errors, bare CR separators and sources
  over 2 MiB fall back to numbered text.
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
  to distinguish them.
- `curl` fetches HTTP(S) with a 20-second deadline and up to five redirects.
  `htmd` converts HTML including tables and code.
- The engine budgets 16 KiB per model read. Follow the supplied address.
  Long single lines can continue at a UTF-8 byte boundary as
  `:/N/offset`. A saved rendering is limited to 32 MiB. Snapshot
  bodies share a 64 MiB FIFO per chat, independent of edit history.

## State and recovery

The first storage call starts `omp-tools --store-v2 SESSION.db`. Direct tools
and Python callbacks share the process and SQLite connection for the active
session and working directory. Each line of JSON on stdin gets one reply on
stdout. Requests run in order, and the database lock is released between
requests. A tool error does not end the stream.

Cancellation during a storage operation or a broken pipe discards the
worker. A later call can open the same database, but the adapter never
replays a request. If an edit lost its reply, inspect the files first.
The optional `omp-tools --watch` process stays separate so a preview
timeout cannot interrupt storage or reset Python.

With `--no-session`, OMP keeps tool databases in a temporary directory
and removes it on normal exit. Workspace edits persist.

Saved sessions store their data under
`$XDG_STATE_HOME/tryhar/tools` (default `~/.local/state/tryhar/tools`).
The legacy directory name, question records and Python checkpoint format
are retained so existing OMP sessions can resume without a migration.
The database contains source text, command logs, search results, a possible
patch draft and complete before/after versions of edits. History is not
automatically pruned. OMP may also retain diffs in tool details.
`<session-id>.db.python` stores data, command history and function bytecode
in a file with mode `0600`. The saved tool result identifies the snapshot by
digest. Restore requires the same project directory and compatible Python
bytecode.

`/clear` removes the Python checkpoint and starts a fresh tool database
named `<session-id>-<boundary-id>.db`. Earlier history and databases remain
on disk. To discard mappings, cached views and undo history, close the
session and remove its databases, sidecars and locks.

Resume with the same OMP session ID and branch in a single client. After a
fork, a missing store or a mismatch with the last recorded tool call, reread
existing files before editing them. Undo only covers edits made since that
point.

Writes require regular single-link files without special permission bits.
New files use mode `0600` and LF. Edits preserve ordinary mode bits and
the UTF-8 BOM. LF, CRLF and CR delimit lines. Replacements reuse local
terminators and insertions default to the first line's convention.
Staging with `tempfile` beside the destination allows per-file replacement.
It does not preserve inode identity, ownership, ACLs or extended attributes.
There is no cross-file atomic visibility or exclusion of unrelated writers.
The engine rechecks each path and attempts rollback only where the written version
still matches. If an edit is interrupted, the next call reports possibly
affected paths instead of replaying writes. Inspect them before continuing.
