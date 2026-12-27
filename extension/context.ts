import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { enabled } from "./engine";
import { taskModels } from "./task";

export const repeatThreshold = 256;

// Match the complete OMP wrapper. Preserve project rules and any appended prompt.
function trimProject(block: string) {
    const header = /^<project-context>\n<workstation>\n(?:- [^\n]*\n)+<\/workstation>\n+/;
    const footer = /\n?<\/project-context>\n\n<critical>\n- Each response MUST advance the task;[^<]*<\/critical>/;
    if (!header.test(block) || !footer.test(block)) return block;
    return block.replace(header, "").replace(footer, "").trim();
}

export function mainPrompt(blocks: string[], session: AgentSession, tools: string[]) {
    const prompt = blocks.map(trimProject).filter(Boolean);
    const hints = [];
    if (tools.includes("read")) hints.push("Batch source reads in read.");
    if (tools.includes("edit")) hints.push("Use edit for ordinary patches, scripts for generation or repetitive changes.");
    if (tools.includes("task")) {
        hints.push("Work solo unless delegation clearly saves time including coordination and review. Peers delegate only if essential.", taskModels(session));
    }
    if (hints.length) prompt.push(hints.join(" "));
    return prompt;
}

const waitHelp = "Only when blocked on an OMP job or reply. Answer peers first. Never poll." +
    (enabled("eval") ? " For Python jobs use j.wait() in eval." : "");

// Use native cards for phases and task progress, and keep wait's native scheduling.
export function configureTools(session: AgentSession) {
    for (const name of ["todo", "task"]) if (enabled(name)) session.setToolBuiltIn(name, true);
    const wait = session.getToolByName("wait");
    if (!wait || !session.hasBuiltInTool("wait")) return;
    // /tools reads the live getter. OMP caches the model's schema separately.
    Object.defineProperty(wait, "description", {value: waitHelp, configurable: true, enumerable: true});
}

export function configureWait(session: AgentSession) {
    if (!session.hasBuiltInTool("wait")) return;
    const wire = session.agent.wireTools;
    if (wire?.tools.some(t => t.name === "wait" && t.description !== waitHelp)) {
        session.adoptWireTools({...wire, tools: wire.tools.map(t => t.name === "wait" ? {...t, description: waitHelp} : t)});
    }
}

type Block = {lines: string[]; start: number; reference: string};

function repeats(text: string, reference: string, seen: Map<string, Block>) {
    const lines = text.split(/(?<=\n)/);
    const result: string[] = [];
    let folded = false;
    for (let i = 0; i < lines.length;) {
        const old = seen.get(lines[i]);
        if (old) {
            let end = i, size = 0;
            while (end < lines.length && lines[end] === old.lines[old.start + end - i]) {
                size += lines[end++].length;
            }
            if (size >= repeatThreshold) {
                result.push(`… ${end - i} lines repeated from ${old.reference}; full: ${reference} …\n`);
                folded = true;
                i = end;
                continue;
            }
        }
        result.push(lines[i++]);
    }
    if (!folded) {
        for (const [start, line] of lines.entries()) {
            if (line.trim() && seen.get(line)?.lines !== lines) seen.set(line, {lines, start, reference});
        }
    }
    return folded ? result.join("") : text;
}

function changes(text: string, visible: Map<number, string>, delta: boolean) {
    const result: string[] = [];
    let start = 0, end = 0;
    function flush() {
        if (start) result.push(`${start === end ? start : `${start}–${end}`} unchanged\n`);
        start = 0;
    }
    for (const line of text.split(/(?<=\n)/)) {
        const n = Number(/^(\d+)  /.exec(line)?.[1]);
        if (delta && n && visible.get(n) === line) {
            if (n !== end + 1) flush();
            start ||= n;
            end = n;
            continue;
        }
        flush();
        if (n) visible.set(n, line);
        result.push(line);
    }
    flush();
    return result.join("");
}

// Replace only native reply hints. Keep the escaped message and wait interruption intact.
function peerNotice(type: string, text: string, tools: string[]) {
    if (tools.includes("write")) return text;
    if (type === "async-result") {
        const footer = /\n([\w.-]+) is now idle — message it via `write agent:\/\/\1` to follow up; transcript at history:\/\/\1\n<\/system-notice>$/;
        return text.replace(footer, (_, name) => {
            const followUp = tools.includes("ipc") ? `ipc @${name} text; ` : "";
            return `\n${name} is now idle — ${followUp}transcript at history://${name}\n</system-notice>`;
        });
    }
    if (type !== "irc:incoming" || !tools.includes("ipc")) return text;
    const reply = /\nIf response expected, reply via `write` \(`path: "agent:\/\/([\w.-]+)"`, `content: "…"`\)([^\n]+)\n<\/irc>$/;
    return text.replace(reply, (original, name, hint) => {
        if (hint.includes("delivered to")) return `\nYour final answer goes to ${name}.\n</irc>`;
        if (hint.includes("No one replies on your behalf")) return `\nIf a reply is needed, use ipc @${name} text.\n</irc>`;
        return original;
    });
}

// Only unwrap a single successful native delivery. Leave failures, mixed
// batches and unfamiliar OMP formats intact, including their instructions.
function completed(text: string) {
    const heading = /^## Completed \(1\)\n\n### ([\w.-]+) \[task\] — completed\n/.exec(text);
    if (!heading) return text;
    const name = heading[1];
    const header = `Label: ${name}\nDelivery: delivered by this wait — it finished while you were waiting.\n`;
    const footer = `\n</output>\n</task-result>\n\n${name} is now idle — message it via \`write agent://${name}\` to follow up; transcript at history://${name}\n\`\`\``;
    const body = text.slice(heading[0].length);
    if (!body.startsWith(header) || !body.endsWith(footer)) return text;
    const result = body.slice(header.length, -footer.length);
    const tag = /^```\n<task-result id="([\w.-]+)" agent="task" status="completed" model="[^"\n]+" duration="[^"\n]+">\n<output>\n/.exec(result);
    if (!tag || tag[1] !== name) return text;
    return `${name} completed (idle; history://${name})\n${result.slice(tag[0].length)}`;
}

type RangeRead = {file: string; delta?: boolean; index?: number};

function ranges(details: unknown): RangeRead[] {
    const data = details as RangeRead & {ranges?: RangeRead[]} | undefined;
    return data?.file ? [data] : data?.ranges ?? [];
}

// A projection may have lost the originals to compaction. Only fold against
// text the model can still see, never the session log or a worker's cache.
export function project(messages: AgentSession["messages"], tools: string[]) {
    const canRead = tools.includes("read");
    const files = new Map<string, Map<number, string>>();
    for (const message of messages) {
        if (message.role !== "toolResult" || message.toolName !== "read" || message.isError) continue;
        for (const {file, delta} of ranges(message.details)) {
            if (delta) files.set(file, new Map());
        }
    }
    const seen = new Map<string, Block>();
    return messages.map(message => {
        if (message.role === "custom" && typeof message.content === "string") {
            const content = peerNotice(message.customType, message.content, tools);
            return content === message.content ? message : {...message, content};
        }
        if (message.role !== "toolResult" || message.isError) return message;
        const original = message.content;
        let content = original;
        function replace(index: number, transform: (text: string) => string) {
            const part = content[index];
            if (part?.type !== "text") return;
            const text = transform(part.text);
            if (text === part.text) return;
            if (content === original) content = content.slice();
            content[index] = {...part, text};
        }
        if (message.toolName === "read" && files.size) {
            for (const {file, delta, index = 0} of ranges(message.details)) {
                const visible = files.get(file);
                if (visible) replace(index, text => changes(text, visible, !!delta));
            }
        } else if (canRead && message.toolName === "eval") {
            const ref = (message.details as {evaluation?: string} | undefined)?.evaluation;
            if (ref) replace(0, text => repeats(text, ref, seen));
        } else if (message.toolName === "wait") {
            replace(0, completed);
        }
        return content === message.content ? message : {...message, content};
    });
}
