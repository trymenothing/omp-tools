import { execFile, spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { help } from "./help";

export const engine = fileURLToPath(new URL("../target/debug/omp-tools", import.meta.url));

type Message = { role: string; content: string | any[]; toolCallId?: string; isError?: boolean; details?: {askReplies?: unknown} };
type Exchange = { dialogue: string[]; batches: any[][] };

function content(message: Message) {
    if (typeof message.content === "string") return message.content;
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

function transcript(path: string, ctx: ExtensionContext) {
    const exchanges: Exchange[] = [];
    const results = new Map<string, Message>();
    let current: Exchange | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "message") continue;
        const message = entry.message as Message;
        if (message.role === "user") {
            if (current && isAnswer(content(message))) {
                current.dialogue.push(content(message).replace(/^\[Tryhar answers\]\n/, "Answer: "));
                continue;
            }
            current = { dialogue: [`User: ${content(message)}`], batches: [] };
            exchanges.push(current);
        } else if (current && message.role === "assistant") {
            const text = content(message);
            if (text) current.dialogue.push(`Assistant: ${text}`);
            if (!Array.isArray(message.content)) continue;
            const calls = message.content.filter(c => c.type === "toolCall");
            if (!calls.length) continue;
            current.batches.push(calls);
            for (const call of calls) {
                if (call.name !== "ask") continue;
                const {text} = askCommand(call.arguments.c ?? call.arguments.text ?? "");
                if (text) current.dialogue.push(`Question: ${text}`);
            }
        } else if (current && message.role === "toolResult" && message.toolCallId) {
            results.set(message.toolCallId, message);
            if (message.details?.askReplies) current.dialogue.push(`Answer: ${content(message)}`);
        }
    }
    if (path.startsWith("chat://:?")) {
        const query = path.slice(9).toLowerCase();
        if (!query) throw Error("Provide a search term");
        return exchanges.flatMap(({dialogue}, i) => dialogue.join("\n").split("\n")
            .filter(line => line.toLowerCase().includes(query)).map(line => `chat://${i + 1}  ${line}`)).join("\n");
    }
    const match = /^chat:\/\/(\d+)(?:\/(\d+))?$/.exec(path);
    const exchange = match && exchanges[Number(match[1]) - 1];
    if (!match || !exchange) throw Error("Unknown exchange. Use chat://42 or chat://:?term");
    if (!match[2]) return [...exchange.dialogue, ...exchange.batches.map((calls, i) =>
        `${path}/${i + 1}  ${calls.map(c => c.name).join(", ")}`)].join("\n");
    const calls = exchange.batches[Number(match[2]) - 1];
    if (!calls) throw Error("Unknown tool batch");
    return calls.map(call => {
        const result = results.get(call.id);
        const output = result ? `${result.isError ? "Error" : "Result"}: ${content(result)}` : "Result unknown";
        return `${call.name} ${JSON.stringify(call.arguments)}\n${output}`;
    }).join("\n");
}

type Output = {text: string; error?: string; notice?: string; paths?: string[]; edit?: number; diff?: string; native: boolean; document?: string};

function run(database: string, cwd: string, request: object, signal?: AbortSignal): Promise<Output> {
    return new Promise((resolve, reject) => {
        const child = spawn(engine, [database], {cwd, signal, stdio: "pipe"});
        const chunks: Buffer[] = [];
        let error = "";
        child.on("error", reject);
        child.stdin.on("error", reject);
        child.stdout.on("data", data => chunks.push(data));
        child.stderr.on("data", data => error += data);
        child.on("close", code => {
            if (code !== 0) return reject(Error(error || `omp-tools exited (${code})`));
            try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
            catch (e) { reject(e); }
        });
        child.stdin.end(JSON.stringify(request));
    });
}

const media = /\.(?:png|jpe?g|gif|webp|bmp|heic|avif|svgz?|mov|mkv|mp4|webm|pdf|docx?|pptx?|xls|odt|epub|ipynb|so|elf)(?:$|:|\?)/i;

function previousCall(ctx: ExtensionContext) {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "message" &&
        e.message.role === "toolResult" && ["read", "edit", "eval", "web"].includes(e.message.toolName));
    if (entry?.type === "message" && entry.message.role === "toolResult") return entry.message.toolCallId;
}

export async function inOrder(ctx: ExtensionContext, signal?: AbortSignal) {
    await ctx.toolContext?.toolCall?.earlierSettled?.(() => true);
    signal?.throwIfAborted();
}

export function database(id: string) {
    if (!/^[\w-]+$/.test(id)) throw Error("Invalid OMP session ID");
    const root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "tryhar", "tools");
    mkdirSync(root, {recursive: true, mode: 0o700});
    return join(root, `${id}.db`);
}

// Freeze caches at the tool call, not when OMP eventually schedules the child.
// A different session's first checkpoint invalidates inherited views and undo.
export function forkStore(id: string) {
    const source = database(id);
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
    return {discard, install: (target: string) => linkSync(path, database(target))};
}

export async function start(callId: string, ctx: ExtensionContext, signal?: AbortSignal) {
    await inOrder(ctx, signal);
    const id = ctx.sessionManager.getSessionId();
    const path = database(id);
    const batch = ctx.toolContext?.toolCall?.batchId ?? crypto.randomUUID();
    const checkpoint = {previous: previousCall(ctx), call: callId};
    async function request(operation: object, caller: "model" | "python" = "model") {
        signal?.throwIfAborted();
        let payload = operation;
        if ("read" in operation && typeof operation.read === "string") {
            if (operation.read.startsWith("help://")) {
                payload = {transcript: help(operation.read.slice(7))};
            } else if (operation.read.startsWith("chat://")) {
                try { payload = {transcript: transcript(operation.read, ctx)}; }
                catch { payload = {read: "chat://"}; }
            }
        }
        const result = await run(path, ctx.cwd, {
            batch, caller, checkpoint: caller === "model" ? checkpoint : undefined, ...payload,
        }, signal);
        if (result.error) throw Error(result.error);
        return result;
    }
    return {request, ctx, id, signal};
}

export function outsideCode(lines: string[]) {
    let fence = "";
    return lines.map(line => {
        if (fence) {
            if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = "";
            return false;
        }
        fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
        return !fence && !/^(?: {4}|\t)/.test(line);
    });
}

export type Invocation = Awaited<ReturnType<typeof start>>;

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

async function nativeRead(path: string, ctx: ExtensionContext, signal?: AbortSignal) {
    const local = path.includes("://") ? undefined : path;
    const page = local?.match(/^(.*\.pdf):(?:page[-_]?|p)(\d+)\.png$/i);
    if (page) return pdfPage(page[1], page[2], ctx.cwd, signal);
    if (!ctx.invokeTool) throw Error("Native read unavailable");
    const reply = await ctx.invokeTool({path});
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

async function documentRead(path: string, data: string, ctx: ExtensionContext, signal?: AbortSignal) {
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

export async function execute(callId: string, args: {path?: string; patch?: string}, ctx: ExtensionContext, signal?: AbortSignal) {
    const {request} = await start(callId, ctx, signal);
    const range = args.path?.match(/^([^:]+):[\d,-]+(:changes)?$/);
    const delta = !!range?.[2];
    const path = delta ? args.path?.slice(0, -":changes".length) : args.path;
    let read = path;
    if (path && !path.split("?", 1)[0].includes("://")) {
        if (path.includes("!/")) {
            read = path.replace(/(\.pdf):(?:page[-_]?|p)\d+\.png$/i, "$1");
          } else if (media.test(path.split("?", 1)[0]) && !/:@\d/.test(path)) {
            read = "native://";
        }
        if (read?.startsWith("~/")) read = homedir() + read.slice(1);
    }
    const result = await request(read !== undefined ? {read} : {edit: args.patch});
    if (result.native && path) {
        return result.document === undefined ? nativeRead(path, ctx, signal) : documentRead(path, result.document, ctx, signal);
    }
    const content = result.notice && !result.text ? [] : [{type: "text" as const, text: result.text}];
    if (result.notice) content.push({type: "text", text: result.notice});
    const details = range ? {file: range[1], delta} : {edit: result.edit, diff: result.diff};
    return {content, details};
}

export function display(text: string) {
    const lines = text.replaceAll("\t", "    ").replace(/[^\P{Cc}\n]/gu, "").split("\n");
    return {render: (width: number) => lines.map(line => {
        let out = "", used = 0;
        for (const char of line) {
            used += Bun.stringWidth(char);
            if (used > width) break;
            out += char;
        }
        return out;
    })};
}
