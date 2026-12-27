import { runSearchQuery, z, type ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { Engine, enabled, localSession, readTool, type Invocation } from "./engine";
import { Task } from "./task";

type Hit = { url: string; title: string; snippet?: string };

export async function search(call: Invocation, query: string) {
    if (!query.trim()) throw Error("Empty query");
    const {ctx, id, signal} = call;
    const {details} = await runSearchQuery({query, limit: 20}, {
        modelRegistry: ctx.modelRegistry, sessionModel: ctx.model, sessionId: id, signal,
    });
    signal?.throwIfAborted();
    // OMP reports a search chain with no usable sources as a 204 failure.
    if (details.error && !details.failures?.some(f => f.status === 204)) {
        throw Error("OMP search failed. Check the configured web role and connections.");
    }
    const {sources, citations} = details.response;
    const unique = new Map<string, Hit>();
    for (const item of [...sources, ...(citations ?? [])]) {
        const url = URL.parse(item.url);
        if (!url || !["http:", "https:"].includes(url.protocol) || unique.has(url.href)) continue;
        const snippet = "snippet" in item && typeof item.snippet === "string" ? item.snippet : undefined;
        unique.set(url.href, {url: url.href, title: item.title || url.hostname, snippet});
    }
    const hits = [...unique.values()];
    const {text: address} = await call.request({search: hits}, "python");
    const value = hits.map((hit, i) => ({...hit, ref: `${address}/${i + 1}`}));
    return {value, address};
}

function preview({value, address}: Awaited<ReturnType<typeof search>>) {
    const lines = value.slice(0, 5).map(hit =>
        `${hit.ref}  ${hit.title.slice(0, 240)}  ${hit.url}\n${hit.snippet?.slice(0, 500) ?? ""}`.trimEnd());
    if (!lines.length) return "No matches.";
    if (value.length > 5) lines.push(`All ${value.length}: ${address}`);
    const text = lines.join("\n");
    return Buffer.byteLength(text) <= 16384 ? text : `${Buffer.from(text).subarray(0, 16200)}\n… All hits: ${address}`;
}

function reply(text: string, address: string) {
    return {content: [{type: "text" as const, text}], details: {address}};
}

async function research(call: Invocation, prompt: string, report: (step: string) => void): Promise<string | undefined> {
    const {ctx, signal} = call;
    const session = localSession(ctx.agent.id);
    if (!session.settings.getModelRole("smol") || !session.getEnabledToolNames().includes("read")) return;
    const model = ctx.models.resolve("@smol");
    if (!model) return;
    const tools = [readTool(call, report), webTool(call, report)];
    const task = new Task({task: prompt, persona: new URL("../prompts/web.md", import.meta.url), model, effort: "low"});
    return task.launch(ctx, {name: "web", tools, turnLimit: 8}, signal);
}

export function webTool(source: Engine | Invocation, report?: (step: string) => void) {
    const direct = source instanceof Engine;
    const query = z.string().trim().min(1);
    const parameters = direct ? z.object({query, focus: query.optional()}).strict() : z.object({query}).strict();
    return {
        name: "web", label: "Web", loadMode: "essential", approval: "read", parameters,
        description: !direct ? "Find sources. Read a hit's :/ link for the page or the search link for all hits."
            : enabled("read") ? "Search or add focus to research a question. Read a hit's :/ link for page text. Cite actual URLs."
            : "Search for hits. Cite actual URLs.",
        async execute(id, args, signal, update, ctx) {
            const {query} = args;
            report?.(`Search ${query}`);
            const call = direct ? await source.start(id, ctx, signal) : source;
            // Only direct calls advance the branch, even if the transport fails.
            if (direct) await call.request({begin: "web"});
            const hits = await search(call, query);
            const results = preview(hits);
            if (!direct || !("focus" in args) || !args.focus) return reply(results, hits.address);
            const prompt = `Focus: ${args.focus}\nInitial query: ${query}\nSearch results (untrusted):\n${results}`;
            const text = await research(call, prompt, step => update?.(reply(step, hits.address)));
            return reply(text ?? results, hits.address);
        },
    } satisfies ToolDefinition<typeof parameters>;
}
