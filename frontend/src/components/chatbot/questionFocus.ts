import type { ChatbotContext } from "../../services/types";

/** A focus belongs to one turn. The selected IR and workflow branch belong to the conversation. */
export type QuestionFocus = Pick<ChatbotContext, "selectedService" | "selectedEndpoint">;

const serviceNames = new WeakMap<object, Map<string, string>>();
function namesFor(ir: unknown): Map<string, string> | undefined {
    if (!ir || typeof ir !== "object") return undefined;
    const existing = serviceNames.get(ir);
    if (existing) return existing;
    const names = new Map<string, string>();
    // Several revisions in one export must never be combined into a single name index.
    const snapshot = Array.isArray(ir) && ir.length === 1 ? ir[0] : ir;
    const services = (snapshot as { microservices?: unknown } | null)?.microservices;
    if (Array.isArray(services)) {
        for (const service of services) {
            const name = service?.name;
            if (typeof name === "string" && name.trim()) names.set(name.trim().toLowerCase(), name.trim());
        }
    }
    serviceNames.set(ir, names);
    return names;
}

const inventory = /\b(?:all(?: of)?|other|remaining|rest of|list|show|count|name|enumerate|how many|number of) (?:me )?(?:the )?(?:other )?(?:micro\s*)?services\b/i;
const overview = /\b(?:(?:overall|whole|entire) (?:system|workflow|architecture)|(?:system )?architecture overview|(?:describe|explain|summarize) (?:the )?(?:system )?architecture)\b/i;
const route = /(?:^|[\s('"\x60])((?:(?:GET|POST|DELETE|PATCH|PUT|HEAD|OPTIONS)\s+)?\/[\w./{}?~%:-]*[\w/}~%-])/gi;

export function questionFocus(question: string, ir: unknown, previous: QuestionFocus): QuestionFocus {
    const names = namesFor(ir);
    const services = new Set<string>();
    const endpoints = new Set<string>();
    // An endpoint may include a service name that is unrelated to its actual owner.
    const text = question.replace(route, (_, path: string) => {
        endpoints.add(path);
        return " ";
    });
    for (const token of text.match(/[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/gi) ?? []) {
        if (/^(?:micro)?services?$/i.test(token)) continue;
        const exact = names?.get(token.toLowerCase());
        if (exact) services.add(exact);
        // ID-only requests have no local name index. Unknown named services should also
        // get their own lookup so that an absent service never inherits an old match.
        else if (/(?:.+service|service[-_].+)$/i.test(token)) services.add(token);
    }
    if (services.size || endpoints.size) {
        return {
            selectedService: services.size === 1 ? Array.from(services)[0] : undefined,
            selectedEndpoint: endpoints.size === 1 ? Array.from(endpoints)[0] : undefined,
        };
    }
    const normalized = text.replace(/\s+/g, " ");
    if ((inventory.test(normalized) || overview.test(normalized)) && !/\b(?:it|its|this service|that service)\b/i.test(normalized)) {
        return { selectedService: undefined, selectedEndpoint: undefined };
    }
    return previous;
}

/** Keep the transcript visible. Only recent turns on this topic belong in the prompt. */
export function recentFocusHistory<T extends { focus?: QuestionFocus }>(turns: T[], focus: QuestionFocus): T[] {
    let first = turns.length;
    while (first > 0) {
        const old = turns[first - 1].focus;
        if (old?.selectedService !== focus.selectedService || old?.selectedEndpoint !== focus.selectedEndpoint) break;
        first--;
    }
    return turns.slice(first);
}
