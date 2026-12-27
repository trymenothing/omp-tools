import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { display, editPreview } from "./render";
import { configureTools, configureWait, mainPrompt, project } from "./context";
import { Engine, content, edit, enabled, localSession, onConversation, readTool } from "./engine";
import { registerEval } from "./eval";
import { webTool } from "./web";
import { registerAsk } from "./ask";
import { registerTodo } from "./todo";
import { registerTeam } from "./team";

const editHelp = `@ path then :8-14 or :8 replace, :8+ insert after, :8/old replace a unique literal. New text below (empty deletes). @+ path creates, @- path deletes. Numbers fixed until direct reread or conflict, never shift within a batch.`;

export default function tools(pi: ExtensionAPI) {
    const member = registerTeam(pi);
    onConversation(pi, (_, ctx) => configureTools(localSession(ctx.agent.id)));
    const store = new Engine(pi);
    if (enabled("eval")) registerEval(pi, member, store);
    if (enabled("web")) pi.registerTool(webTool(store));
    if (enabled("ask")) registerAsk(pi);
    if (enabled("todo")) registerTodo(pi, member);
    pi.on("before_agent_start", ({systemPrompt}, ctx) => {
        const session = localSession(ctx.agent.id);
        configureWait(session);
        if (ctx.agent.kind === "main") return {systemPrompt: mainPrompt(systemPrompt, session, pi.getActiveTools())};
        const task = member.peer?.task;
        if (task) return {systemPrompt: task.prompt};
    });
    pi.on("context", ({messages}) => {
        // Fork from complete messages so either branch can compact independently.
        if (enabled("task")) {
            member.last = messages;
            member.afterCompact?.(messages);
            member.afterCompact = undefined;
        }
        return {messages: project(messages, pi.getActiveTools())};
    });
    const z = pi.zod;
    if (enabled("read")) pi.registerTool(readTool(store));
    if (enabled("edit")) pi.registerTool({
        name: "edit", label: "Edit", description: editHelp, loadMode: "essential", approval: "write",
        parameters: z.object({patch: z.string().min(1)}).strict(),
        execute: async (id, {patch}, signal, _update, ctx) => edit(await store.start(id, ctx, signal), patch),
        renderCall(args, options) {
            const header = (args.patch ?? "").split("\n", 1)[0];
            if (header.startsWith("@~")) return display("Undo");
            if (header.startsWith("@= ")) return display(`Retry ${header.slice(3)}`);
            if (options.isPartial) return display(`Edit ${header.replace(/^@[+-]? /, "")}`);
        },
        renderResult(result, options) {
            const details = result.details as {edit?: number; diff?: string} | undefined;
            if (!details?.edit) return display(content(result), "error");
            return details.diff ? editPreview(details.diff, options.expanded) : display(`✓ :/edit/${details.edit}`);
        },
    });
}
