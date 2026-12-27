import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { editPreview } from "./render";
import { project } from "./context";
import { display, execute } from "./engine";
import { registerEval } from "./eval";
import { registerWeb } from "./web";
import { registerAsk } from "./ask";
import { registerTodo } from "./todo";
import { registerTeam } from "./team";

const readHelp = `Read a path, URL or URI. Bare code shows declarations. :8-14,19 or :8- for bodies, :8-14:changes to fold unchanged lines, :?text to search, :raw exact text, :@0-64 bytes (end exclusive). More: help://read.`;
const editHelp = `Use this tool directly for ordinary file changes, including multi-file patches. @ path then :8-14 or :8 to replace, :8+ to insert after, :8/old to replace a unique literal on line 8. Put new text below (empty deletes). @+ path creates with body, @- path deletes. Line numbers stay fixed until reread or conflict, never shift within a batch.`;

export default function tools(pi: ExtensionAPI) {
    // OMP adds extension tools even when their names are absent from --tools.
    let selection: Set<string> | undefined;
    for (const [i, arg] of process.argv.entries()) {
        if (arg === "--") break;
        if (arg === "--no-tools") selection = new Set();
        if (arg === "--tools" || arg.startsWith("--tools=")) {
            const names = arg === "--tools" ? process.argv[i+1] : arg.slice(8);
            selection = new Set(names?.split(",").map(n => n.trim()));
        }
    }
    const enabled = (name: string) => !selection || selection.has(name);
    const team = registerTeam(pi, enabled);
    if (enabled("eval")) registerEval(pi, team);
    if (enabled("web")) registerWeb(pi);
    if (enabled("ask")) registerAsk(pi);
    if (enabled("todo")) registerTodo(pi, team);
    pi.on("context", ({messages}) => {
        // Fork from complete messages so either branch can compact independently.
        if (enabled("task")) {
            team.last = messages;
            team.afterCompact?.(messages);
            team.afterCompact = undefined;
        }
        return {messages: project(messages, pi.getActiveTools().includes("read"))};
    });
    const z = pi.zod;
    if (enabled("read")) pi.registerTool({
        name: "read", label: "Read", description: readHelp, loadMode: "essential", approval: "read",
        parameters: z.object({path: z.string().min(1)}).strict(),
        execute: (id, args, signal, _update, ctx) => execute(id, args, ctx, signal),
    });
    if (enabled("edit")) pi.registerTool({
        name: "edit", label: "Edit", description: editHelp, loadMode: "essential", approval: "write",
        parameters: z.object({patch: z.string().min(1)}).strict(),
        execute: (id, args, signal, _update, ctx) => execute(id, args, ctx, signal),
        mergeCallAndResult: true,
        renderCall(args) {
            const header = (args.patch ?? "").split("\n", 1)[0];
            return display(header.startsWith("@~") ? "Undo" : `Edit ${header.replace(/^@[+-]? /, "")}`);
        },
        renderResult(result, options) {
            const details = result.details as {edit?: number; diff?: string} | undefined;
            if (!details?.edit) return display(result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n"));
            return details.diff ? editPreview(details.diff, options.expanded) : display(`✓ edit://${details.edit}`);
        },
    });
}
