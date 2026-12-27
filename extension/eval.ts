import { jsx } from "@oh-my-pi/pi-tui";
import { clean, editPreview, previewLines } from "./render";
import { isUtf8 } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JsonProcess, terminate } from "./process";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { content, conversation, database, enabled, engine, ephemeral, type Engine, type Invocation } from "./engine";
import { search } from "./web";
import type { Member } from "./team";
import { repeatThreshold } from "./context";

const previewBytes = 4 * 1024;
const errorBytes = 16 * 1024;
const maxBytes = 32 * 1024 * 1024;
type Step = {name: string; status: "running" | "ok" | "error"; ref?: string; diff?: string};
type Command = {
    op: "run"; arg: string | string[]; cwd: string;
    check?: boolean; env?: Record<string, string>; timeout?: number;
};
type Job = {op: "start"; job: number; arg: string | string[]; cwd: string; env?: Record<string, string>};
type Request = Command | Job | {op: "share"; arg: string; data: string; push: string[]} | {op: "stop"; job: number; arg: null} | {op: "read" | "edit" | "web"; arg: string};
type Capture = {cmd: number; value: string; error?: string};
type Reply = ({result: string} | {error: string}) & {snapshot?: string; warning?: string};
const python = fileURLToPath(new URL("./worker.py", import.meta.url));

function checkpointPath(ctx: ExtensionContext) {
    if (ephemeral || !ctx.sessionManager.getSessionFile()) return;
    return `${database(ctx.sessionManager.getSessionId())}.python`;
}

function command({arg, cwd, check, env, timeout}: Command, signal?: AbortSignal, stream?: (data: Buffer) => void) {
    signal?.throwIfAborted();
    return new Promise<{data: Buffer; code: number | null; failure?: string}>((accept, reject) => {
        const [program, ...args] = typeof arg === "string" ? ["/bin/sh", "-c", `exec 2>&1\n${arg}`] : arg;
        const child = spawn(program, args, {
            cwd, env: env ? {...process.env, ...env} : undefined,
            detached: true, stdio: ["ignore", "pipe", "pipe"],
        });
        const stop = () => terminate(child);
        signal?.addEventListener("abort", stop, {once: true});
        let timedOut = false;
        const timer = timeout ? setTimeout(() => { timedOut = true; stop(); }, timeout * 1000) : undefined;
        const chunks: Buffer[] = [];
        let size = 0;
        function collect(data: Buffer) {
            size += data.length;
            if (size > maxBytes) { stop(); return; }
            if (!stream) chunks.push(data);
            else {
                try { stream(data); }
                catch (error) { stop(); reject(error); }
            }
        }
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        child.on("error", err => reject(Error(`Cannot run command in ${cwd}: ${err.message}`)));
        child.on("close", (code, killed) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", stop);
            if (signal?.aborted) return reject(signal.reason);
            if (size > maxBytes) return reject(Error("Command output exceeded 32 MiB; narrow it with a pipeline"));
            const failure = timedOut ? `Timeout after ${timeout}s` : killed ? `Signal ${killed}` : code && check !== false ? `Exit ${code}` : undefined;
            accept({data: Buffer.concat(chunks), code, failure});
        });
    });
}

class Worker extends JsonProcess {
    private jobs = new Map<number, AbortController>();
    private notices = new Map<string, string>();
    private mirrors = new Set<(frame: JobFrame) => void>();
    private observed = new Set<number>();
    names = new Set<string>();
    busy = false;
    shared = new Set<string>();

    constructor(cwd: string) {
        super(cwd, "python3", ["-I", "-B", python]);
        this.child.on("exit", () => this.cancelJobs());
    }

    private cancelJobs() {
        for (const controller of this.jobs.values()) controller.abort();
        for (const id of [...this.jobs.keys(), ...this.observed]) this.forward({job: id, code: null, status: "owner disconnected"});
        this.jobs.clear();
        this.observed.clear();
    }

    takeNotices() {
        const messages = [...this.notices.values()];
        this.notices.clear();
        return messages;
    }

    async resume(path: string, digest: string) {
        this.send({resume: path, digest});
        const state = await this.next();
        if (!state.restored) throw Error(state.error ?? "Python restore failed");
        this.names = new Set(state.names);
        const omitted = state.omitted.length ? ` Not restored: ${state.omitted.join(", ")}.` : "";
        this.notices.set("resume", `Python restored through the last Python call, not later $ captures. Jobs did not resume. Use whos().${omitted}`);
    }

    override close() {
        this.cancelJobs();
        super.close();
    }

    private forward(frame: JobFrame) {
        for (const receive of this.mirrors) receive(frame);
    }

    private stream(frame: JobFrame) {
        this.send(frame);
        this.forward(frame);
        if (frame.status) this.observed.delete(frame.job);
    }

    async copy(cwd: string) {
        if (this.busy) throw Error("Python is running");
        // Subscribe at the same stream boundary as the snapshot. No job is restarted.
        const live = new Set([...this.jobs.keys(), ...this.observed]);
        const queue: JobFrame[] = [];
        let mirror: Worker | undefined;
        const receive = (frame: JobFrame) => {
            if (!live.has(frame.job)) return;
            if (mirror) {
                try { mirror.stream(frame); } catch { mirror.close(); }
            } else queue.push(frame);
            if (frame.status) live.delete(frame.job);
            if (!live.size) this.mirrors.delete(receive);
        };
        if (live.size) this.mirrors.add(receive);
        try {
            this.send({snapshot: true});
            const state = await this.next();
            if (state.error) throw Error(state.error);
            mirror = new Worker(cwd);
            mirror.child.once("exit", () => this.mirrors.delete(receive));
            mirror.observed = live;
            mirror.names = new Set(state.names);
            mirror.shared = new Set(this.shared);
            mirror.send({restore: state.data});
            for (const frame of queue) mirror.send(frame);
            queue.length = 0;
            const reply = await mirror.next();
            if (!reply.restored) throw Error(reply.error ?? "Python restore failed");
            return {mirror, omitted: state.omitted as string[]};
        } catch (error) {
            this.mirrors.delete(receive);
            mirror?.close();
            throw error;
        }
    }

    job(input: Job | {op: "stop"; job: number}) {
        const {job} = input;
        if (input.op === "stop") {
            this.jobs.get(job)?.abort();
            return;
        }
        if (this.jobs.has(job)) throw Error(`Job ${job} already running`);
        const controller = new AbortController();
        this.jobs.set(job, controller);
        const started = Date.now();
        const finish = (code: number | null, failure?: string) => {
            if (!this.jobs.delete(job)) return;
            const status = controller.signal.aborted ? "stopped" : failure ?? `exit ${code}`;
            this.stream({job, status, code});
            const summary = failure && !controller.signal.aborted ? "failed" : status;
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            this.notices.set(`Job ${job}: ${status}`, `Job ${job}: ${summary} (${seconds}s)`);
        };
        const stream = (data: Buffer) => {
            if (this.jobs.has(job)) this.stream({job, chunk: data.toString("base64")});
        };
        void command({...input, op: "run", check: false}, controller.signal, stream)
            .then(({code, failure}) => finish(code, failure), error => finish(null, String(error)))
            .catch(() => this.close());
    }

    async evaluate(code: string, index: number, execution: Evaluation, checkpoint?: string, signal?: AbortSignal): Promise<Reply> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const interrupt = () => {
            this.child.kill("SIGINT");
            timer = setTimeout(() => this.close(), 500);
        };
        signal?.throwIfAborted();
        signal?.addEventListener("abort", interrupt, {once: true});
        try {
            this.busy = true;
            const shares = Object.fromEntries([...execution.member.team.shares].filter(([key]) => !this.shared.has(key)));
            this.send({code, index, team: true, shares, checkpoint});
            for (const name of Object.keys(shares)) this.shared.add(name);
            for (;;) {
                const frame: (Reply & {names?: string[]}) | (Request & {id: number}) = await this.next();
                if (!("op" in frame)) {
                    this.names = new Set(frame.names);
                    if ("result" in frame) this.notices.delete(frame.result);
                    if (frame.warning) this.notices.set("checkpoint", frame.warning);
                    return frame;
                }
                // A parallel Python map can have multiple commands in flight.
                execution.invoke(frame, this).then(reply => this.send({id: frame.id, ...reply})).catch(() => this.close());
            }
        } finally {
            this.busy = false;
            clearTimeout(timer);
            signal?.removeEventListener("abort", interrupt);
        }
    }
}

async function save(call: Invocation, kind: "cmd" | "eval", number: number, text: string) {
    if (Buffer.byteLength(text) > maxBytes) throw Error("Output exceeds 32 MiB");
    const result = await call.request({record: {kind, number, text}}, "python");
    return result.text;
}

function filterFor(script: string) {
    if (/[;&|<>`$()\\\n\r]/.test(script)) return;
    if (/--(?:json|format|pretty|porcelain|oneline|stat|name-only|name-status|nocapture|message-format|raw|null|print0|numstat|show-output)\b/.test(script)) return;
    const match = /^(cargo test|go test|git (?:log|diff|status)|pytest|ctest|vitest|rg|grep|find|fd)(?:\s|$)/.exec(script.trim());
    return match?.[1].replace(" ", "-");
}

// Filter only a final, unchanged command result. Never rerun the command or
// feed a lossy preview back into Python, where callers may parse it.
function preview(filter: string, data: Buffer, signal?: AbortSignal) {
    return new Promise<string | undefined>(resolve => {
        const child = execFile("rtk", ["pipe", "-f", filter], {
            timeout: 2000, maxBuffer: previewBytes, signal, encoding: "utf8",
        }, (err, stdout, stderr) => {
            if (err || stderr || !stdout.trim() || /\brtk\b/i.test(stdout)) return resolve(undefined);
            resolve(stdout.trimEnd());
        });
        child.stdin?.on("error", () => resolve(undefined)).end(data);
    });
}

class Evaluation {
    readonly steps: Step[] = [];
    private filters = new Map<string, string>();
    private failure?: {message: string; reference: string};

    constructor(private pi: ExtensionAPI, private call: Invocation, readonly member: Member, private update: () => void) {}

    async invoke(input: Command): Promise<Capture | {error: string}>;
    async invoke(input: Request, worker: Worker): Promise<{value: unknown; cmd?: number} | {error: string}>;
    async invoke(input: Request, worker?: Worker) {
        const {op, arg} = input;
        const {request, signal} = this.call;
        const launches = op === "run" || op === "start";
        const name = launches ? `$ ${typeof arg === "string" ? arg : JSON.stringify(arg)}` : op;
        const step: Step = {name: "job" in input ? `Job ${input.job}: ${name}` : name, status: "running"};
        this.steps.push(step);
        this.update();
        try {
            const allowed = this.pi.getActiveTools();
            if (!allowed.includes("eval") || (!launches && op !== "share" && op !== "stop" && !allowed.includes(op))) {
                throw Error(`Unavailable tool: ${op}`);
            }
            if (op === "share") {
                signal?.throwIfAborted();
                await this.member.publish(arg, input.data, input.push);
                worker?.shared.add(arg);
                return {value: null};
            }
            if (op === "start" || op === "stop") {
                if (!worker) throw Error("No Python worker");
                signal?.throwIfAborted();
                worker.job(input);
                return {value: input.job};
            }
            if (op === "run") {
                const cmd = Number((await request({begin: "cmd"}, "python")).text);
                const {data, failure} = await command(input, signal);
                const text = isUtf8(data) ? data.toString()
                    : (await request({escape: data.toString("base64")}, "python")).text;
                const size = Buffer.byteLength(text);
                const filter = !failure && typeof arg === "string" && size >= 1024 ? filterFor(arg) : undefined;
                if (filter) this.filters.set(Bun.hash(text).toString(), filter);
                if (size > previewBytes) {
                    step.ref = await save(this.call, "cmd", cmd, text);
                    // Python strips trailing whitespace from the formatted traceback, not from Cmd.
                    if (failure) this.failure = {message: `${failure}\n${text}`.trimEnd(), reference: step.ref};
                }
                if (failure) {
                    step.status = "error";
                    return {error: failure, cmd, value: text};
                }
                return {value: text, cmd};
            }
            if (op === "web") {
                const {value, address} = await search(this.call, arg);
                step.ref = address;
                return {value};
            }
            const result = await request({[op]: arg}, "python");
            if (result.native) throw Error("This native OMP source needs a direct read");
            if (result.edit) {
                step.ref = `:/edit/${result.edit}`;
                step.diff = result.diff;
            }
            return {value: result.paths ?? result.text};
        } catch (error) {
            step.status = "error";
            return {error: error instanceof Error ? error.message : String(error)};
        } finally {
            if (step.status === "running") step.status = "ok";
            this.update();
        }
    }

    evaluation?: string;
    async finish(reply: Reply, number: number) {
        const failed = "error" in reply;
        const limit = failed ? errorBytes : previewBytes;
        const text = failed ? reply.error : reply.result;
        const data = Buffer.from(text);
        const fold = !failed && text.length >= repeatThreshold && this.pi.getActiveTools().includes("read");
        const filter = !failed && this.filters.size && this.filters.get(Bun.hash(text).toString());
        if (data.length <= limit && !fold && !filter) return text;
        const reference = await save(this.call, "eval", number, text);
        if (fold) this.evaluation = reference;
        if (filter) {
            const summary = await preview(filter, data, this.call.signal);
            this.call.signal?.throwIfAborted();
            const compact = `${summary}\nFull: ${reference}`;
            if (summary && Buffer.byteLength(compact) < Math.min(limit, data.length) * 0.8) return compact;
        }
        if (data.length <= limit) return text;
        const command = failed && this.failure && text.includes(this.failure.message)
            ? `\nCommand output: ${this.failure.reference}` : "";
        const footer = `\nFull: ${reference}${command}`;
        // Bound the gap marker by the largest line number a cached result can contain.
        const marker = `… ${reference}:${maxBytes}-${maxBytes} …\n`;
        const half = Math.floor((limit - Buffer.byteLength(marker + footer)) / 2);
        const prefixEnd = data.lastIndexOf(10, half - 1) + 1;
        const suffixStart = data.indexOf(10, data.length - half - 1) + 1;
        // Don't drop most of either preview just to align a long line. Bare CR also counts as a line in read.
        const minimum = half * 0.75;
        if (prefixEnd >= minimum && suffixStart && data.length - suffixStart >= minimum && !/\r(?!\n)/.test(text)) {
            // Reserve space only if the gap actually hides a diagnostic.
            const diagnostic = /^[ \t]*(?:fatal|error|failed|panic|traceback|warning)\b[^\n]{0,100}/imu;
            const prefix = data.toString("utf8", 0, prefixEnd);
            const suffix = data.toString("utf8", suffixStart);
            const gap = text.slice(prefix.length, text.length - suffix.length);
            const match = diagnostic.exec(gap);
            let start = prefixEnd, hint = "";
            if (match) {
                let line = 1;
                for (let i = 0; i < prefix.length + match.index; i++) if (text[i] === "\n") line++;
                const excerpt = `${reference}:${line}  ${match[0].trim()}\n`;
                const shorter = data.lastIndexOf(10, prefixEnd - Buffer.byteLength(excerpt) - 1) + 1;
                if (shorter >= minimum) {
                    start = shorter;
                    hint = excerpt;
                }
            }
            const head = start === prefixEnd ? prefix : data.toString("utf8", 0, start);
            const first = head.split("\n").length;
            let end = first - 1;
            for (let i = start; i < suffixStart; i++) if (data[i] === 10) end++;
            return head + `… ${reference}:${first}-${end} …\n` + hint + suffix + footer;
        }
        let head = half, tail = data.length - half;
        while ((data[head] & 192) === 128) head--;
        while ((data[tail] & 192) === 128) tail++;
        return data.toString("utf8", 0, head) + "\n…\n" + data.toString("utf8", tail) + footer;
    }
}

type Changes = {diff: string; limited: boolean} | {warning: string};

type JobFrame = {job: number; chunk?: string; status?: string; code?: number | null};
export type Snapshot = {session: Session; omitted: string[]};

export class Session {
    private python?: Worker;
    private observer?: JsonProcess | null;
    private shells: Capture[] = [];
    private bytes = 0;

    constructor(readonly cwd: string) {}

    async resume(path: string, digest: string) {
        const worker = new Worker(this.cwd);
        try {
            await worker.resume(path, digest);
            this.python = worker;
        } catch (error) {
            worker.close();
            throw error;
        }
    }

    conflict(name: string) {
        if (this.python?.busy) return "Python is running";
        if (this.python?.names.has(name)) return "name already bound";
    }

    async snapshot(): Promise<Snapshot> {
        const session = new Session(this.cwd);
        session.shells = [...this.shells];
        session.bytes = this.bytes;
        if (!this.python) return {session, omitted: []};
        const {mirror, omitted} = await this.python.copy(this.cwd);
        session.python = mirror;
        return {session, omitted};
    }

    close() {
        this.python?.close();
        this.observer?.close();
    }

    takeNotices() { return this.python?.takeNotices(); }

    private async boundary(phase: "before" | "after"): Promise<Changes | undefined> {
        if (this.observer === null) return;
        const observer = this.observer ??= new JsonProcess(this.cwd, engine, ["--watch"]);
        const timeout = setTimeout(() => observer.close(), 10_000);
        try {
            const result = await observer.request(phase);
            if (!result?.disabled) return result ?? undefined;
            this.observer = null;
        } catch {
            this.observer = null;
            return {warning: "Workspace preview unavailable for this session"};
        } finally {
            clearTimeout(timeout);
            if (!this.observer) observer.close();
        }
    }

    async evaluate(code: string, execution: Evaluation, call: Invocation) {
        const shell = code.startsWith("$");
        const start = await call.request({begin: shell || this.python ? "eval" : "fresh"});
        const number = Number(start.text);
        const warning = await this.boundary("before");
        let reply: Reply;
        if (shell) {
            const output = await execution.invoke({op: "run", arg: code.slice(1), cwd: this.cwd});
            if ("cmd" in output) {
                reply = output.error ? {error: `${output.error}\n${output.value}`} : {result: output.value};
                this.shells.push(output);
                this.bytes += Buffer.byteLength(output.value);
                while (this.shells.length > 64 || this.bytes > maxBytes) {
                    this.bytes -= Buffer.byteLength(this.shells.shift()!.value);
                }
            } else {
                reply = output;
            }
        } else {
            this.python ??= new Worker(this.cwd);
            if (start.notice) throw Error(start.notice);
            try {
                for (const capture of this.shells) this.python.send(capture);
                this.shells = [];
                this.bytes = 0;
                reply = await this.python.evaluate(code, number, execution, checkpointPath(call.ctx), call.signal);
            } catch (error) {
                this.python.close();
                this.python = undefined;
                reply = {error: `Python state lost; effects may remain. ${error}`};
            }
        }
        call.signal?.throwIfAborted();
        const changes = warning ?? await this.boundary("after");
        const text = await execution.finish(reply, number);
        const details = {steps: execution.steps, changes, shell, snapshot: reply.snapshot, evaluation: execution.evaluation};
        return {content: [{type: "text" as const, text}], details, isError: "error" in reply};
    }
}

export function registerEval(pi: ExtensionAPI, member: Member, store: Engine) {
    const workers = new Map<string, Session>();
    function discard(id: string) {
        workers.get(id)?.close();
        workers.delete(id);
    }
    pi.on("session_shutdown", () => { for (const id of workers.keys()) discard(id); });
    async function attach(_: unknown, ctx: ExtensionContext) {
        const {id, key, entries} = conversation(ctx);
        const live = member.peer?.python ?? workers.get(id);
        if (live) {
            workers.set(id, live);
            if (member.peer) member.peer.python = live;
            return;
        }
        const path = checkpointPath(ctx);
        if (!path || !existsSync(database(key))) return;
        for (const entry of entries.reverse()) {
            if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "eval") continue;
            const details = entry.message.details as {shell?: boolean; snapshot?: string} | undefined;
            if (details?.shell) continue;
            if (!details?.snapshot) return;
            const session = new Session(ctx.cwd);
            try {
                await session.resume(path, details.snapshot);
            } catch (error) {
                ctx.ui.notify(`Python not restored: ${error}`, "warning");
                return;
            }
            workers.set(id, session);
            if (member.peer) member.peer.python = session;
            return;
        }
    }
    pi.on("session_start", attach);
    pi.on("session_switch", attach);
    function reset(event: {type: string}, ctx: ExtensionContext) {
        discard(ctx.sessionManager.getSessionId());
        if (member.peer) member.peer.python = undefined;
        if (event.type !== "session_clear") return;
        const path = checkpointPath(ctx);
        if (path) rmSync(path, {force: true});
    }
    pi.on("session_branch", reset);
    pi.on("session_tree", reset);
    pi.on("session_clear", reset);
    pi.on("context", ({messages}, ctx) => {
        const worker = workers.get(ctx.sessionManager.getSessionId());
        if (!worker) return;
        // OMP's JavaScript kernel notice knows nothing about this persistent Python worker.
        const projected = messages.filter(m => m.role !== "custom" || m.customType !== "eval-state-context");
        const notices = worker.takeNotices();
        if (notices?.length) projected.push({role: "developer", content: notices.join("\n"), timestamp: Date.now()});
        if (notices?.length || projected.length !== messages.length) return {messages: projected};
    });
    const helpers = ["runner", "parallel", "head", "tail", "grep", "diff", ...["read", "edit", "web"].filter(enabled)];
    pi.registerTool({
        name: "eval", label: "Python", approval: "exec", loadMode: "essential",
        description: `Persistent Python 3 or $command for fresh shell. Reuse state. Print and last expression (4 KiB). ` +
            `Path, os, sys, re, json, time, subprocess preloaded. run(str|argv, cwd=None, env=None, check=True, timeout=None) returns text. ` +
            `${helpers.join(", ")}. whos(), In, Out, _, Cmd[-1]. j=start(cmd); j.wait(60), j.until(predicate), j.tail(), jobs.`,
        parameters: pi.zod.object({c: pi.zod.string()}).strict(),
        async execute(id, {c: code}, signal, update, ctx) {
            const call = await store.start(id, ctx, signal);
            let session = workers.get(call.id);
            if (!session || session.cwd !== ctx.cwd) {
                discard(call.id);
                session = new Session(ctx.cwd);
                workers.set(call.id, session);
            }
            if (member.peer) member.peer.python = session;
            const execution = new Evaluation(pi, call, member, () => {
                if (!signal?.aborted) update?.({content: [], details: {steps: [...execution.steps]}});
            });
            return session.evaluate(code, execution, call);
        },
        renderCall(args, options) {
            const code = clean(args.c ?? "");
            const shell = code.startsWith("$");
            const source = shell ? code.slice(1).trimStart() : code;
            const text = options.expanded ? source : previewLines(source, 3);
            return jsx("code", {text: shell ? `$ ${text}` : text, lang: shell ? "bash" : "python"});
        },
        renderResult(result, options, _theme, args) {
            const details = result.details as {steps?: Step[]; changes?: Changes} | undefined;
            const changes = details?.changes;
            const steps = args?.c?.startsWith("$") ? [] : details?.steps ?? [];
            const nodes = [];
            if (changes && "warning" in changes) {
                nodes.push(jsx("text", {text: changes.warning, tone: "muted"}));
            } else if (changes) {
                if (changes.diff) nodes.push(...editPreview(changes.diff, options.expanded));
                if (changes.limited) nodes.push(jsx("text", {text: "Workspace preview truncated", tone: "muted"}));
            }
            for (const step of steps) {
                if (!options.expanded && step.status === "ok" && !step.ref) continue;
                if (!options.expanded && nodes.length >= 4) {
                    nodes.push(jsx("text", {text: "…", tone: "muted"}));
                    break;
                }
                if (step.diff && !(changes && "diff" in changes && changes.diff)) {
                    nodes.push(...editPreview(step.diff, options.expanded));
                    continue;
                }
                nodes.push(jsx("text", {spans: [
                    {t: clean(step.name), s: step.status === "error" ? "error" : "muted"},
                    {t: step.ref ? `  ${step.ref}` : "", s: "accent"},
                ]}));
            }
            const output = clean(content(result)).trimEnd();
            if (output) {
                const text = options.expanded ? output : previewLines(output, 4);
                nodes.push(jsx("code", {text, tone: result.isError ? "error" : "muted"}));
            }
            return nodes;
        },
    });
}
