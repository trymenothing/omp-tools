const topics = new Map([
    ["read", `Direct read accepts one path or URL per line. A bare Rust, Python, JS or TS file over 2 KiB shows declarations with full spans when available. Use :1- for numbered code. Directories show trees, :51- pages files. Select :8, :8-14, :8-, :-8, :1-4,9, :?literal (case insensitive ±2 lines), :raw or :8-14:raw. Large JSON shows keys; use data.json:.items[0] or :. | keys. Archives: a.zip!/src/file.rs:1-9, .tar, .tar.gz. URLs are literal. Use %3A for literal selector colons, %21 for archive bangs, %25 for percent.
Direct path:8-14:changes folds identical numbered lines from earlier reads of the same file still in context. Omit :changes for a full reread.
Local files including binaries: :@0-64 reads the first 64 bytes as UTF-8. Zero-based, end exclusive, up to 16 MiB. Invalid bytes and controls except LF and tab appear as \\xNN. No edit anchors.
Repeat !/ for nested archives and Office XML. XLSX shows row numbers and column letters, skips blanks. SQLite: file.db lists tables, :table samples, :table:key looks up a row, ?q=SELECT... or :table?where=...&limit=20&offset=0. Rows are JSON arrays under column names. Escape ? as %3F in filenames, tables and keys. In SQL (q, where) + is literal; use spaces or %20, encode & as %26 and literal % as %25 even inside strings.
Direct reads take old line numbers and return current ones for the next batch. :1- and :-8 include new boundary lines. ~/ expands locally. Follow :/ links and continuations as printed. Append :8-14 or :?term to select text. Native OMP URIs, images, video previews, PDF (:page1.png), Office and ELF metadata use OMP's reader (:raw reads binary bytes instead).`],
    ["edit", `Combine related changes across files in one patch. If a line address conflicts, use the returned coordinates in the next reply or reread the target rather than bypassing the conflict with a script.
Apply one multiline patch, no outer envelope. Headers start in column one:
@ path to edit, @+ path to create with following body, @- path to delete, @> newpath immediately after @ oldpath to move.
:8 or :8-14 or :8- replaces lines with following body (empty deletes); :8+ inserts after line 8, :0+ at start; :8/text replaces a unique literal on line 8. Write only new text. Escape literal headers with a leading backslash. Combine files. Example:
@ src/main.rs
:1+
use std::io;
:3/10
20
Numbers stay anchored across edits until a direct read or conflict supplies new coordinates. All calls in one reply use the same starting numbers. @~ alone undoes the last edit; @~ 17 undoes edit 17. Success is silent. If a failed patch offers @= ID, use that as the first line of your next edit followed by complete corrected sections for just the rejected paths. Nothing is written until the whole batch validates. A new ordinary edit discards the draft.`],
    ["eval", `Persistent Python or $script in a fresh /bin/sh. Print and the last expression reach you (strings verbatim, None silent). Exceptions preserve assignments.
whos() lists user names and types. In[n] holds source, Out[n] the expression object, _ the latest. Cmd[n] is raw run or $ output. Numbers can have gaps and are independent of :/ links. Cmd[-1] is newest, list(Cmd) lists keys. Name values to keep them. Saved sessions checkpoint supported Python state (32 MiB, unencrypted); jobs and live resources do not resume.
Previews: 4 KiB, errors 16 KiB. Read :/13:26-84 for missing lines or filter the saved value. Never replay effects to recover output.
head(x,n=10), tail(x,n=10) slice lines or items. grep(text,regex) returns matching lines, diff(a,b) unified text. until(fn,timeout=60,interval=1) waits for a truthy result or raises TimeoutError.
run(command,cwd=None,*,env=None,check=True,timeout=None) returns combined text. Invalid UTF-8 triggers \\xNN escaping. Use subprocess for bytes. String = shell; argv = direct. env overlays the environment. Nonzero raises unless check=False. Timeouts in seconds. runner(*,cwd=None,env=None,prefix=()) binds defaults; prefix prepends argv (string = one argument). parallel(fn,items,*,workers=8) maps concurrently in input order. tmpdir() creates a private Path; clean it up.
read(path) returns raw text or directory list. edit(patch) uses Python's own line view. web(query) returns hits. For research use the direct web tool. Only enabled tools are available. cwd is the initial project Path. Imports: os sys re json time math shutil tempfile subprocess shlex hashlib base64 itertools collections urllib.parse urllib.request Path Counter defaultdict datetime timedelta timezone ThreadPoolExecutor as_completed pprint.
j=start(command,cwd=None,*,env=None) runs in background; jobs by id. j.wait(60) returns status even on timeout. j.stop() kills the group. j.code is the exit code or None. j.log and j.tail(5) peek; j.new() consumes unread text. j.until(lambda line: 'ready' in line, timeout=60) consumes through the first match, returns that line or exit/timeout status. Timeout leaves the job running. Completions arrive on the next request.
share("name", push=["Peer"]) publishes plain data to ALL peers including future ones. Only push recipients get notified. Omit push to publish silently. No functions, handles or secrets. Busy peers or bound names can block publication.`],
    ["ask", `Ask the user in Markdown. Use text, not HTML. Start lines with [] or [x] for options, ___ for free text. Separate inline options by two spaces. Mark recommendations with [x]. Comments are independent. No controls means free text. Returns pending N so you can work. Prefix with ! to wait, ! alone waits for all, -N withdraws. Answers arrive in field order in the wait result or asynchronously as user input. ^question or !^question keeps the pair through compaction.`],
    ["web", `Use site:, before:, after:. Give focus a self-contained question. With a configured smol model and read, the researcher gets initial hits, not your conversation. It can read local files and history. Otherwise you get ordinary hits. Read the search link for all URLs or a hit's link for a stable page snapshot. Check important claims yourself.`],
    ["todo", `Track work you need to return to. One task per line, optional [group] headings. Numbering starts at 1 across groups. Update only changed items, one per line: 1+ finding (done), 2> progress, + task (append), 3x reason (cancel), 4- (reopen), 5~ replacement text. ? reads the team board; 1@Name assigns and notifies a live peer. Notes are optional. Never claim unobserved results. Use plain tasks for a new list once the current one is closed. No automatic continuation.`],
    ["task", `Example: {"task":"#3","name":"Review","effort":"high"}. Use a brief or an exact #number to assign a todo. Omit model to use the configured task role or the current model. Only configured task aliases are accepted. A named persona uses ~/.omp/subagents/NAME.md as the whole system prompt. self uses Main's prompt. Coordinate edits in the shared workspace. Results arrive automatically.
Call fork:true alone to reuse context through the task call. Model and persona cannot change. Over 40% occupied requires a shared compaction. Python copies plain data, history, simple functions and job observers, not live resources. Check omissions before using helpers. Reread files before editing.`],
    ["ipc", `? lists live peers. @Name text sends a message, @* text broadcasts, #3 text addresses the current todo owner. A direct message can wake an idle peer. Names are case-sensitive; use the full name for nested peers. Main is the root agent.`],
]);

export function help(topic: string, tools: string[]) {
    const entry = topics.get(topic);
    if (entry && tools.includes(topic)) return entry;
    const available = [...topics.keys()].filter(name => tools.includes(name));
    return [
        topic && `No help for ${topic} in this session.`,
        available.map(name => `:/help/${name}`).join("  "),
        ":/chat  dialogue · :/chat/2 exchange · :/chat/2/3 tool batch",
        tools.includes("eval") && ":/logs  command output and evaluation results",
        tools.includes("web") && ":/web   searches and pages",
        tools.includes("edit") && ":/edit  patches",
        "Follow a link or select text, e.g. :/42:8-14 or :/chat:?term.",
    ].filter(Boolean).join("\n");
}
