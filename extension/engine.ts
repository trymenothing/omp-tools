import { execFile } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { AgentRegistry, AgentSession, z, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { JsonProcess } from "./process";
import { help } from "./help";

export const engine = fileURLToPath(new URL("../target/release/omp-tools", import.meta.url));

type Message = { role: string; content: string | any[]; toolCallId?: string; isError?: boolean; details?: {askReplies?: unknown} };
type Call = {id: string; name: string; arguments: {c?: string; text?: string}; result?: Message};
type Exchange = {dialogue: string[]; batches: Call[][]};

export function localSession(id: string) {
    const session = AgentRegistry.global().get(id)?.session;
    if (!(session instanceof AgentSession)) throw Error(`Agent ${id} is not live locally`);
    return session;
}

export function content(message: {content?: unknown}) {
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) return "";
    return message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
}

export function isAnswer(text: string) {
    return text.startsWith("[Tryhar answers]\n") || /^Answer #\d+: /.test(text);
}
export function askCommand(input: string) {
    const value = input.trim();
    if (/^-\d+$/.test(value)) return {withdraw: Number(value.slice(1))};
    const wait = !value || /^!(?!\[)/.test(value);
    const body = wait ? value.slice(1) : value;
    return {wait, pin: body.startsWith("^"), text: body.replace(/^\^|^\\(?=[!^-])/, "")};
}

// /clear starts a conversation within the same OMP session. Keep the old
// branch recoverable without exposing its answers, logs or edits to the new one.
export function conversation(ctx: ExtensionContext) {
    const id = ctx.sessionManager.getSessionId();
    const entries = ctx.sessionManager.getBranch();
    const reset = entries.findLastIndex(e => e.type === "reset_boundary");
    if (reset < 0) return {id, key: id, entries};
    return {id, key: `${id}-${entries[reset].id}`, entries: entries.slice(reset + 1)};
}

type Conversation = ReturnType<typeof conversation>;

export function onConversation(pi: ExtensionAPI, restore: (event: unknown, ctx: ExtensionContext) => void) {
    pi.on("session_start", restore);
    pi.on("session_switch", restore);
    pi.on("session_tree", restore);
    pi.on("session_branch", restore);
    pi.on("session_clear", restore);
}

function transcript(key: string, entries: Conversation["entries"]) {
    const exchanges: Exchange[] = [];
    const pending = new Map<string, Call>();
    let current: Exchange | undefined;
    for (const entry of entries) {
        if (entry.type !== "message") continue;
        const message = entry.message as Message;
        if (message.role === "user") {
            const text = content(message);
            if (current && isAnswer(text)) {
                current.dialogue.push(text.replace(/^\[Tryhar answers\]\n/, "Answer: "));
                continue;
            }
            current = { dialogue: [`User: ${text}`], batches: [] };
            exchanges.push(current);
        } else if (current && message.role === "assistant") {
            const text = content(message);
            if (text) current.dialogue.push(`Assistant: ${text}`);
            if (!Array.isArray(message.content)) continue;
            const calls: Call[] = message.content.filter(c => c.type === "toolCall").map(c => ({...c}));
            if (!calls.length) continue;
            current.batches.push(calls);
            for (const call of calls) {
                pending.set(call.id, call);
                if (call.name !== "ask") continue;
                const {text} = askCommand(call.arguments?.c ?? call.arguments?.text ?? "");
                if (text) current.dialogue.push(`Question: ${text}`);
            }
        } else if (current && message.role === "toolResult" && message.toolCallId) {
            const call = pending.get(message.toolCallId);
            if (call) {
                call.result = message;
                pending.delete(message.toolCallId);
            }
            if (message.details?.askReplies) current.dialogue.push(`Answer: ${content(message)}`);
        }
    }
    if (!key) {
        return exchanges.flatMap(({dialogue}, i) => dialogue.join("\n").split("\n")
            .map(line => `:/chat/${i + 1}  ${line}`)).join("\n") || "No exchanges";
    }
    const match = /^(\d+)(?:\/(\d+))?$/.exec(key);
    const exchange = match && exchanges[Number(match[1]) - 1];
    if (!match || !exchange) throw Error("Unknown exchange. Read :/chat or :/chat:?term");
    if (!match[2]) return [...exchange.dialogue, ...exchange.batches.map((calls, i) =>
        `:/chat/${key}/${i + 1}  ${calls.map(c => c.name).join(", ")}`)].join("\n");
    const calls = exchange.batches[Number(match[2]) - 1];
    if (!calls) throw Error("Unknown tool batch");
    return calls.map(call => {
        const {result} = call;
        const output = result ? `${result.isError ? "Error" : "Result"}: ${content(result)}` : "Result unknown";
        return `${call.name} ${JSON.stringify(call.arguments)}\n${output}`;
    }).join("\n");
}

type Output = {text: string; error?: string; notice?: string; paths?: string[]; file?: string; edit?: number; diff?: string; native: boolean; document?: string};

const media = /\.(?:png|jpe?g|gif|webp|bmp|heic|avif|svgz?|mov|mkv|mp4|webm|pdf|docx?|pptx?|xls|odt|epub|ipynb|so|elf)(?:$|:|\?)/i;

function previousCall(entries: Conversation["entries"]) {
    const entry = entries.findLast(e => {
        if (e.type !== "message" || e.message.role !== "toolResult") return false;
        const {toolName, details, isError} = e.message;
        if (!["read", "edit", "eval", "web"].includes(toolName)) return false;
        // Schema rejections are logged by OMP before the extension can checkpoint.
        const error = (details as {error?: unknown} | undefined)?.error;
        return !(isError && typeof error === "string" && error.startsWith(`Validation failed for tool "${toolName}"`));
    });
    if (entry?.type === "message" && entry.message.role === "toolResult") return entry.message.toolCallId;
}

export async function inOrder(ctx: ExtensionContext, signal?: AbortSignal) {
    await ctx.toolContext?.toolCall?.earlierSettled?.(() => true);
    signal?.throwIfAborted();
}

const end = process.argv.indexOf("--");
const flags = end < 0 ? process.argv : process.argv.slice(0, end);
// OMP registers extension tools even if --tools omits them.
let selection: Set<string> | undefined;
for (const [i, arg] of flags.entries()) {
    if (arg === "--no-tools") selection = new Set();
    if (arg === "--tools" || arg.startsWith("--tools=")) {
        const names = arg === "--tools" ? flags[i+1] : arg.slice(8);
        selection = new Set(names?.split(",").map(n => n.trim()));
    }
}
export const enabled = (name: string) => !selection || selection.has(name);

// Even in a --no-session run OMP may give a child a temporary session file.
// Forks and worker restarts need the same store for the lifetime of the host.
export const ephemeral = flags.includes("--no-session");
let storage: string | undefined;
function openStorage() {
    if (ephemeral) {
        const root = mkdtempSync(join(tmpdir(), "omp-tools-"));
        process.once("exit", () => rmSync(root, {recursive: true, force: true}));
        return root;
    }
    const root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "tryhar", "tools");
    mkdirSync(root, {recursive: true, mode: 0o700});
    return root;
}

export function database(id: string) {
    if (!/^[\w-]+$/.test(id)) throw Error("Invalid OMP session ID");
    storage ??= openStorage();
    return join(storage, `${id}.db`);
}

// Freeze caches at the tool call, not when OMP eventually schedules the child.
// A different session's first checkpoint invalidates inherited views and undo.
export function forkStore(ctx: ExtensionContext) {
    const source = database(conversation(ctx).key);
    if (!existsSync(source)) return;
    const path = database(crypto.randomUUID());
    const discard = () => rmSync(path, {force: true});
    const db = new Database(source, {readonly: true});
    try {
        db.run("VACUUM INTO ?", [path]);
    } catch (error) {
        discard();
        throw error;
    } finally {
        db.close();
    }
    return {discard, install: (target: ExtensionContext) => linkSync(path, database(conversation(target).key))};
}

export class Engine {
    private active?: {key: string; pipe: JsonProcess};

    constructor(pi: ExtensionAPI) {
        const close = () => {
            this.active?.pipe.close();
            this.active = undefined;
        };
        pi.on("session_shutdown", close);
        pi.on("session_switch", close);
        pi.on("session_clear", close);
    }

    async start(callId: string, ctx: ExtensionContext, signal?: AbortSignal) {
        await inOrder(ctx, signal);
        const chat = conversation(ctx);
        if (this.active?.key !== chat.key || this.active.pipe.cwd !== ctx.cwd || this.active.pipe.closed) {
            this.active?.pipe.close();
            this.active = {key: chat.key, pipe: new JsonProcess(ctx.cwd, engine, ["--store-v2", database(chat.key)])};
        }
        return invocation(this.active.pipe, chat, callId, ctx, signal);
    }
}

function invocation(pipe: JsonProcess, {id, entries}: Conversation, callId: string, ctx: ExtensionContext, signal?: AbortSignal) {
    const batch = ctx.toolContext?.toolCall?.batchId ?? crypto.randomUUID();
    const checkpoint = {previous: previousCall(entries), call: callId};
    async function request(operation: object, caller: "model" | "python" | {observer: string} = "model"): Promise<Output> {
        signal?.throwIfAborted();
        let payload = operation;
        if ("read" in operation && typeof operation.read === "string") {
            const path = operation.read;
            const local = /^:\/(?:(help|chat)(?:\/([^:]+))?)?(?=:|$)/.exec(path);
            if (local) {
                const [, section, key = ""] = local;
                try {
                    const text = section === "chat" ? transcript(key, entries)
                        : help(key, localSession(typeof caller === "object" ? caller.observer : ctx.agent.id).getEnabledToolNames());
                    payload = {transcript: {path, text}};
                } catch (error) {
                    // Even a failed direct read becomes the next call's predecessor.
                    await request({transcript: {path: ":/", text: ""}}, caller);
                    throw error;
                }
            } else if (typeof caller === "object") {
                payload = {inspect: operation.read};
            }
        }
        const result: Output = await pipe.request({
            batch, caller: caller === "python" ? "python" : "model", checkpoint: caller === "model" ? checkpoint : undefined, ...payload,
        }, signal);
        if (result.error) throw Error(result.error);
        return result;
    }
    return {request, ctx, id, signal};
}

export type Invocation = ReturnType<typeof invocation>;

async function pdfPage(path: string, page: string, cwd: string, signal?: AbortSignal) {
    const n = Number(page);
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw Error("Invalid PDF page number");
    const file = resolve(cwd, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
    const args = ["-f", page, "-l", page, "-singlefile", "-scale-to", "1600", "-png", file];
    try {
        const {stdout} = await promisify(execFile)("pdftoppm", args, {
            encoding: "buffer", signal, timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
        });
        if (!stdout.length) throw Error(`No image for page ${page}`);
        const image = {type: "image" as const, mimeType: "image/png", data: stdout.toString("base64")};
        return {content: [image], details: {resolvedPath: file, page: n}};
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Error("PDF pages require pdftoppm (poppler-utils)");
        throw error;
    }
}

type ReadContext = Pick<ExtensionContext, "cwd" | "invokeTool">;
type Reader = {ctx: ReadContext; request: Invocation["request"]; signal?: AbortSignal};

async function nativeRead(path: string, ctx: ReadContext, signal?: AbortSignal) {
    const local = path.includes("://") ? undefined : path;
    const page = local?.match(/^(.*\.pdf):(?:page[-_]?|p)(\d+)\.png$/i);
    if (page) return pdfPage(page[1], page[2], ctx.cwd, signal);
    if (!ctx.invokeTool) throw Error("Native read unavailable");
    const reply = await ctx.invokeTool({path}, {signal});
    if (reply.isError) return reply;
    if (local?.match(/\.pdf(?:$|:)/i)) {
        const content = reply.content.map(part => part.type === "text"
            ? {...part, text: part.text.replace(/^Text extraction is incomplete for PDF pages (?=[\d, ]+\. If this PDF is a file on disk,)/m,
                "Text extraction may be incomplete for PDF pages ")}
            : part);
        return {...reply, content};
    }
    const range = local?.match(/\.(?:elf|so):(\d+)(?:-\d*)?$/i);
    if (range) {
        const start = Math.max(1, Number(range[1]) - 1);
        const text = `[Metadata from line ${start}, including up to 1 line before and 3 after]`;
        return {...reply, content: [{type: "text" as const, text}, ...reply.content]};
    }
    if (local?.match(/\.(?:mov|mkv|mp4|webm)$/i)) {
        const content = reply.content.map(part => part.type === "text"
            ? {...part, text: part.text.replace(/^(Video preview grid: .* \(\d+) frames,/, "$1 samples,")}
            : part);
        return {...reply, content};
    }
    return reply;
}

async function documentRead(path: string, data: string, ctx: ReadContext, signal?: AbortSignal) {
    const match = /\.(pdf|pptx|docx)(:[^/]*)?$/i.exec(path);
    if (!match) throw Error("Unsupported archive document");
    const selector = match[2] ?? "";
    const dir = await mkdtemp(join(tmpdir(), "omp-tools-"));
    try {
        const file = join(dir, `document.${match[1].toLowerCase()}`);
        await writeFile(file, Buffer.from(data, "base64"), {mode: 0o600, signal});
        const reply = await nativeRead(file + selector, ctx, signal);
        const original = path.slice(0, path.length - selector.length);
        const content = reply.content.map(part => part.type === "text"
            ? {...part, text: part.text.replaceAll(file, () => original)} : part);
        return {...reply, content, details: {resolvedPath: original}};
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

export async function edit({request}: Invocation, patch: string) {
    const {edit, diff, text} = await request({edit: patch});
    return {content: [{type: "text" as const, text}], details: {edit, diff}};
}

async function readOne({request, ctx, signal}: Reader, input: string) {
    const delta = /^[^:]+:[\d,-]+:changes$/.test(input);
    const path = delta ? input.slice(0, -":changes".length) : input;
    let read = path;
    if (!path.startsWith(":/") && !path.split("?", 1)[0].includes("://")) {
        if (path.includes("!/")) {
            read = path.replace(/(\.pdf):(?:page[-_]?|p)\d+\.png$/i, "$1");
        } else if (media.test(path.split("?", 1)[0]) && !/:@\d/.test(path)) {
            read = "native://";
        }
    }
    const result = await request({read});
    if (result.native) {
        return result.document === undefined ? nativeRead(path, ctx, signal) : documentRead(path, result.document, ctx, signal);
    }
    const content = [];
    if (result.text || !result.notice) content.push({type: "text" as const, text: result.text});
    if (result.notice) {
        const separator = result.text && !result.text.endsWith("\n") ? "\n" : "";
        content.push({type: "text" as const, text: separator + result.notice});
    }
    const details = result.file ? {file: result.file, delta, resolvedPath: result.file} : {};
    return {content, details};
}

export function readTool(source: Engine | Invocation, report?: (step: string) => void) {
    const parameters = z.object({path: z.string().min(1)}).strict();
    return {
        name: "read", label: "Read", loadMode: "essential", approval: "read", parameters,
        description: "One path per line. Large code outlined. :8-14,19 or :8- bodies, :?term search, :8-14:changes delta, :raw exact. URLs, media, archives, JSON, SQLite. :/ help and saved results, :/chat:?term dialogue.",
        async execute(id, {path}, signal, _update, ctx) {
            report?.(`Read ${path}`);
            // Inline reads share the caller's snapshots but never move its edit anchors.
            const reader: Reader = source instanceof Engine ? await source.start(id, ctx, signal)
                : {ctx, signal, request: op => source.request(op, {observer: ctx.agent.id})};
            return read(reader, path);
        },
    } satisfies ToolDefinition<typeof parameters>;
}

async function read(call: Reader, input: string) {
    const paths = input.split(/\r?\n/).filter(Boolean);
    if (paths.length <= 1) return readOne(call, paths[0] ?? "");

    const content = [];
    const ranges = [];
    let bytes = 0, successes = 0;
    const displayReadTargets: string[] = [];
    const displayReadTargetLinks: (string | null)[] = [];
    for (const [i, path] of paths.entries()) {
        if (bytes >= 16 * 1024) {
            content.push({type: "text" as const, text: `\nNot read (output limit):\n${paths.slice(i).join("\n")}`});
            displayReadTargets.push(`… ${paths.length - i} unread`);
            displayReadTargetLinks.push(null);
            break;
        }
        let reply;
        try {
            reply = await readOne(call, path);
        } catch (error) {
            call.signal?.throwIfAborted();
            reply = {isError: true, content: [{type: "text" as const, text: String(error)}], details: {}};
        }
        const details = reply.details as {file?: string; delta?: boolean; resolvedPath?: string} | undefined;
        const failed = "isError" in reply && reply.isError;
        displayReadTargets.push(failed ? `✗ ${path}` : path);
        displayReadTargetLinks.push(details?.resolvedPath ?? null);
        if (!failed) {
            successes++;
            if (details?.file) ranges.push({index: content.length, file: details.file, delta: details.delta});
        }
        const [first, ...rest] = reply.content;
        // Some providers concatenate blocks. Put the separator on the next
        // header so :changes can still detect a missing final newline.
        let text = `${i ? "\n" : ""}@ ${path}\n`;
        if (first?.type === "text") text += first.text;
        content.push({type: "text" as const, text});
        if (first && first.type !== "text") content.push(first);
        content.push(...rest);
        bytes += Buffer.byteLength(text);
        for (const part of rest) if (part.type === "text") bytes += Buffer.byteLength(part.text);
    }
    return {content, details: {ranges, displayReadTargets, displayReadTargetLinks}, isError: successes === 0};
}
