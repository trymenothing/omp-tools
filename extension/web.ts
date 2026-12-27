import { runSearchQuery, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { start, type Invocation } from "./engine";

type Hit = { url: string; title: string; snippet?: string };

export async function search(call: Invocation, query: string, focus?: string) {
    if (!query.trim() || (focus !== undefined && !focus.trim())) throw Error("Empty query or focus");
    const {ctx, id, signal} = call;
    const {details} = await runSearchQuery({
        query: focus ? `${query}\n${focus}` : query,
        limit: 20,
    }, {modelRegistry: ctx.modelRegistry, sessionModel: ctx.model, sessionId: id, signal});
    signal?.throwIfAborted();
    if (details.error) throw Error("OMP search failed. Check the configured web role and connections.");
    const {sources, citations, answer, provider} = details.response;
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
    const summary = focus ? (answer?.trim()
        ? `OMP ${provider} synthesis (not a quotation):\n${answer.trim()}`
        : "This search backend returned no synthesis.") : undefined;
    return {value, summary, address};
}

export function registerWeb(pi: ExtensionAPI) {
    const z = pi.zod;
    pi.registerTool({
        name: "web", label: "Web", loadMode: "essential", approval: "read",
        description: "Search the web. Optional focus asks for synthesis. Read web://N/K for page text. Cite actual URLs.",
        parameters: z.object({query: z.string().min(1), focus: z.string().min(1).optional()}).strict(),
        async execute(id, args, signal, _update, ctx) {
            const call = await start(id, ctx, signal);
            // Advance the branch before transport; a failed search is still a tool result.
            await call.request({begin: "web"});
            const {value, summary, address} = await search(call, args.query, args.focus);
            const lines = value.slice(0, 5).map(hit =>
                `${hit.ref}  ${hit.title.slice(0, 240)}  ${hit.url}\n${hit.snippet?.slice(0, 500) ?? ""}`.trimEnd());
            if (!lines.length) lines.push("No matches.");
            if (value.length > 5) lines.push(`All ${value.length}: ${address}`);
            if (summary) lines.push(summary);
            const text = lines.join("\n");
            const body = Buffer.byteLength(text) <= 16384 ? text
                : `${Buffer.from(text).subarray(0, 16200).toString()}\n… All hits: ${address}`;
            return {content: [{type: "text", text: body}], details: {address}};
        },
    });
}
