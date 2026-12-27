import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

export const repeatThreshold = 256;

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

// Rebuild from the current projection only. Neither worker state nor archived
// messages prove that the model still has an original after compaction.
export function project(messages: AgentSession["messages"], canRead: boolean) {
    const files = new Map<string, Map<number, string>>();
    const seen = new Map<string, Block>();
    const counts = new Map<string, number>();
    const hints = new Set<string>();
    return messages.map(message => {
        if (message.role === "assistant") {
            for (const call of message.content) {
                if (call.type !== "toolCall" || call.name !== "eval" || typeof call.arguments.c !== "string") continue;
                const code = call.arguments.c;
                if (code.startsWith("$") || code.includes("def ")) continue;
                for (const key of new Set(code.split("\n").map(line => line.trim()))) {
                    if (key.length < 80 || key.startsWith("#")) continue;
                    const count = (counts.get(key) ?? 0) + 1;
                    counts.set(key, count);
                    if (count === 3) hints.add(call.id);
                }
            }
        }
        if (message.role !== "toolResult" || message.isError) return message;
        const first = message.content[0];
        if (first?.type !== "text") return message;
        const details = message.details as {file?: string; delta?: boolean; evaluation?: string} | undefined;
        let text = first.text;
        if (message.toolName === "wait") {
            text = completed(text);
        } else if (message.toolName === "read" && details?.file) {
            const visible = files.get(details.file) ?? new Map<number, string>();
            files.set(details.file, visible);
            text = changes(text, visible, !!details.delta);
        } else if (canRead && message.toolName === "eval" && details?.evaluation) {
            text = repeats(text, details.evaluation, seen);
        }
        if (message.toolName === "eval" && hints.has(message.toolCallId)) {
            text += "\n[Repeated Python: reuse a saved value or define a helper if this continues.]";
        }
        if (text === first.text) return message;
        return {...message, content: [{...first, text}, ...message.content.slice(1)]};
    });
}
