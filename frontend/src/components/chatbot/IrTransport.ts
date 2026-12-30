import type { ChatbotContext } from "../../services/types";

// React replaces the IR object when a snapshot changes, including local files without an id.
// Never stringify a whole snapshot to decide whether the next request needs to send it.
const revisions = new WeakMap<object, number>();
let nextRevision = 0;

export function irRevision(payload: unknown): number {
    if (!payload || typeof payload !== "object") return 0;
    let revision = revisions.get(payload);
    if (revision === undefined) {
        revision = ++nextRevision;
        revisions.set(payload, revision);
    }
    return revision;
}

export function irScopeKey(context: ChatbotContext): string {
    return JSON.stringify([context.systemName, context.irId, context.indexId, context.runId,
        context.commitId, irRevision(context.irPayload)]);
}

type Scope = { key: string; token?: string; refreshing?: Promise<unknown> };

// The short snapshot suggestion asks exclusively about the selected IR.
// Avoid ranking card rows or uploading transcript data for this self-contained question.
export function isGuidedOverview(question: string, context?: ChatbotContext): boolean {
    return Boolean(context?.irPayload && !context.selectedService && !context.selectedEndpoint
        && /^explain the architecture represented by the active ir and cite the supporting evidence\. focus on the overall system structure\.?$/i
            .test(question.trim().replace(/\s+/g, " ")));
}

/** One handle per mounted chat. No local storage, message history or shared user cache. */
export function createIrTransport() {
    let active: Scope | undefined;

    async function send<T extends { irCacheToken?: string }>(
        context: ChatbotContext | undefined,
        operation: (wire: ChatbotContext | undefined) => Promise<T>,
        refresh = false
    ): Promise<T> {
        if (!context?.irPayload || typeof context.irPayload !== "object") {
            active = undefined;
            const result = { ...await operation(context) };
            delete result.irCacheToken;
            return result;
        }
        const key = irScopeKey(context);
        if (active?.key !== key) active = { key };
        // A late response can only update its original scope, never the new branch.
        const scope = active;
        if (scope.refreshing) {
            // A pending refresh can supply the handle for the next request.
            try { await scope.refreshing; } catch { /* try the inline upload below */ }
        }
        const token = scope.token;
        const inline = { ...context };
        delete inline.irCacheToken;
        const wire = token ? { ...inline, irCacheToken: token } : inline;
        if (token) delete wire.irPayload;
        const perform = async () => {
            let response: T;
            try {
                response = await operation(wire);
            } catch (error) {
                if (!token || (error as { code?: string })?.code !== "IR_CACHE_MISS") throw error;
                if (scope.token === token) delete scope.token;
                // Only this explicit pre-generation rejection is retryable. Never replay a timeout.
                response = await operation(inline);
            }
            if (response.irCacheToken) scope.token = response.irCacheToken;
            const clean = { ...response };
            delete clean.irCacheToken;
            return clean;
        };
        const promise = perform();
        if (refresh) scope.refreshing = promise;
        try { return await promise; }
        finally { if (scope.refreshing === promise) delete scope.refreshing; }
    }
    return { send };
}
