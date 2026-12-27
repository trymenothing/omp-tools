import { jsx } from "@oh-my-pi/pi-tui";
import { relative } from "node:path";

export function clean(text: string) {
    return text.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]/gu, "");
}

export function previewLines(text: string, count: number) {
    const lines = text.split("\n", count + 1);
    return lines.length > count ? lines.slice(0, count).join("\n") + "\n…" : text;
}

export function display(text: string, tone?: "error") {
    return jsx("text", {text: clean(text), tone});
}

function pathLabel(path: string) {
    const local = relative(process.cwd(), path);
    return local && !local.startsWith("../") ? local : path;
}

export function editPreview(diff: string, expanded: boolean) {
    const lines = clean(diff).split("\n");
    const nodes = [];
    let budget = expanded ? Infinity : 16;
    let files = 0, hidden = 0;
    for (let i = 0; i < lines.length - 1;) {
        const old = lines[i++].slice(4), path = lines[i++].slice(4);
        const created = old === "/dev/null", removed = path === "/dev/null";
        const title = created ? "Create" : removed ? "Delete" : old !== path ? "Move" : "Edit";
        const label = title === "Move" ? `${pathLabel(old)} → ${pathLabel(path)}` : pathLabel(removed ? old : path);
        const start = i;
        let added = 0, deleted = 0, remaining = 0;
        // A removed line beginning with "-- " looks just like a file header.
        while (i < lines.length && (remaining > 0 || !lines[i].startsWith("--- "))) {
            const line = lines[i++];
            const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
            if (hunk) remaining = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1);
            else if (line.startsWith("+")) { added++; remaining--; }
            else if (line.startsWith("-")) { deleted++; remaining--; }
            else if (line.startsWith(" ")) remaining -= 2;
        }
        if (!expanded && ++files > 10) {
            hidden++;
            continue;
        }
        nodes.push(jsx("text", {spans: [
            {t: `${title} `, s: "muted"}, {t: label, s: "accent"},
            {t: added ? `  +${added}` : "", s: "success"}, {t: deleted ? `  -${deleted}` : "", s: "error"},
        ]}));
        if (budget <= 0) continue;
        const end = Math.min(i, start + budget);
        const text = lines.slice(start, end).join("\n").replace(/\n$/, "");
        if (text) nodes.push(jsx("diff", {path: removed ? old : path, text}));
        if (end < i) nodes.push(jsx("text", {text: "…", tone: "muted"}));
        budget -= end - start + 1;
    }
    if (hidden) nodes.push(jsx("text", {text: `… ${hidden} more files`, tone: "muted"}));
    return nodes;
}
