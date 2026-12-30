import type { ChatbotResponse, CitationItem } from "../../services/types";

const sourceKinds: Record<string, string> = {
    IR: "Architecture snapshot",
    SERVICE: "Service",
    ENDPOINT: "API route",
    GRAPH: "Dependency map",
    DEPENDENCY: "Service connection",
    CONTEXT_METADATA: "Canvas result",
    WORKFLOW_CARD: "Canvas result",
};

export function sourceKind(item: CitationItem): string {
    return sourceKinds[item.artifactType] || "Source";
}

export function sourceTitle(item: CitationItem): string {
    const title = [item.serviceName, item.entityName, item.endpointPath, item.artifactName].find(value =>
        value?.trim() && value !== item.artifactId && !/^(?:ir:|workflow:|EvidenceRecord\s*\{)/i.test(value));
    return title || sourceKind(item);
}

// The model may cite E7 before E1 or cite a single source. Never use array position as a label.
export function sourceMarker(item: CitationItem): string {
    const label = item.evidenceLabel || item.artifactId;
    return /^E[1-9]\d*$/.test(label) ? "[" + label + "]" : "";
}

// Legacy replies could rate themselves in a Qualification line. Keep any actual
// explanation or caveat and let the server's confidence panel report the rating.
const legacyRating = /^[ \t]*Qualification:[ \t]*(?:the )?(?:certainty|confidence)(?: level)?(?: (?:of|in) (?:this|the|my) (?:answer|response))?(?: is|:)? (?:very )?(?:high|medium|moderate|low)\b([^\r\n]*)/gim;

// Earlier models sometimes echoed the prompt's record wrappers. Never change the
// stored answer, history or citation data.
export function displayAnswer(text: string, citations: CitationItem[] = []): string {
    return text.trim().replace(/^Answer:\s*/i, "")
        .replace(legacyRating, (_rating, rest: string) => {
            const detail = rest.trim().replace(/^[.,;:]\s*/, "").replace(/^(?:but|as|because)\s+/i, "");
            return detail ? detail.charAt(0).toUpperCase() + detail.slice(1) : "";
        })
        .replace(/\bEvidenceRecord[ \t]*\{[ \t]*id[ \t]*=[ \t]*([^;\s]+?)[ \t]*(?:;(?:[^{}\n]|\{[^{}\n]*\})*)?\}([ \t]*:[ \t]*)?/gi,
            (_match, id: string, hasDescription: string | undefined) => {
                const source = citations.find(item => item.artifactId === id || item.evidenceLabel === id);
                if (hasDescription) {
                    const marker = source && sourceMarker(source);
                    return marker ? marker + " " : "";
                }
                return source ? sourceMarker(source) || sourceTitle(source) : "[unverified source]";
            })
        .replace(/This evidence record indicates that the ([\w.-]+) microservice is defined in the IR with (\d+) controller\(s\) exposing (\d+) HTTP endpoint\(s\)/gi,
            (_match, name: string, controllers: string, endpoints: string) =>
                name + " exposes " + endpoints + " HTTP endpoint" + (endpoints === "1" ? "" : "s")
                + " through " + controllers + " controller" + (controllers === "1" ? "" : "s"))
        .replace(/\[citation_removed\]/g, "[unverified source]")
        .replace(/^(\s*)\* /gm, "$1• ").trim();
}

// Only parse the direct inventory response. A numbered list in generated text
// can contain instructions, findings or any other type of data.
export function serviceList(response: ChatbotResponse) {
    if (response.traceMetadata?.answerMode !== "SERVICE_LIST") return undefined;
    const lines = response.answer.trim().split(/\r?\n/);
    const start = lines.findIndex(line => /^1\.\s+\S/.test(line));
    if (start < 0) return undefined;
    const names: string[] = [];
    for (let i = start; i < lines.length; i++) {
        const match = /^(\d+)\.\s+(\S.*)$/.exec(lines[i]);
        // Fall back to the entire original text if the wire format ever changes.
        if (!match || Number(match[1]) !== names.length + 1) return undefined;
        names.push(match[2]);
    }
    const count = (response.traceMetadata.inventory as Record<string, unknown> | undefined)?.serviceCount;
    const mismatch = typeof count === "number" && Number.isSafeInteger(count) && count !== names.length
        ? "Received " + names.length + " names for " + count + " indexed services." : "";
    return { heading: lines.slice(0, start).join("\n").trim(), names, mismatch };
}

const factors: Record<string, string> = {
    exact_match: "The requested name or route matched exactly.",
    has_ir_evidence: "A system snapshot was available.",
    has_graph_evidence: "The dependency map provides supporting evidence.",
    direct_ir_lookup: "The system snapshot identifies this service or route directly.",
    full_ir_inventory: "The overview covers all services in the snapshot.",
    incomplete_ir_inventory: "The snapshot could only be read in part.",
    complete_service_inventory: "All service entries in the selected snapshot were checked.",
    incomplete_service_inventory: "Some service entries could not be verified.",
    inventory_rechecked: "The service list was checked again against the snapshot.",
    static_links: "Connections come from the recorded structure. Live traffic was not measured.",
    partial_sources: "Only part of the requested evidence was available.",
    truncated_context: "Some relevant results could not fit into the model’s input.",
    missing_required_evidence: "Required results are missing.",
    provider_unavailable: "A required service was unavailable.",
    stale_context: "The results may be out of date.",
    citation_validation_failed: "At least one source reference could not be verified.",
    selected_excerpts: "This answer uses selected excerpts.",
    prompt_exceeds_context_budget: "The question exceeded the model’s input limit.",
};

const flagReason: Record<string, string> = {
    partial: "partial_sources",
    insufficient_evidence: "missing_required_evidence",
    model_unavailable: "provider_unavailable",
};

// Show a specific reason once. Warnings already explained by the qualification notices
// need no second listing under confidence. Leave raw codes to the diagnostic response.
export function confidenceSummary(response: ChatbotResponse): string {
    const reasons = response.confidenceReasons ?? [];
    const notices = (response.flags ?? []).map(flag => flagReason[flag] || flag);
    const rationale = response.confidenceRationale?.trim();
    const generic = rationale === "Evidence quality or citation validation concerns reduce confidence."
        || rationale === "Relevant evidence exists but support is partial or not fully cross-validated.";
    if (rationale && !generic) return rationale;
    const specific = reasons.filter(reason => !notices.includes(reason) && factors[reason])
        .filter(reason => reason !== "has_ir_evidence" || !reasons.some(value =>
            ["full_ir_inventory", "incomplete_ir_inventory", "direct_ir_lookup",
                "complete_service_inventory", "incomplete_service_inventory"].includes(value)));
    return specific.map(reason => factors[reason]).join(" ") || (notices.length ? "" : rationale || "");
}

export function elapsed(ms: unknown): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return Math.round(ms) + " ms";
    return (ms / 1000).toFixed(1) + " s";
}

const modes: Record<string, string> = {
    IR_OVERVIEW: "System overview",
    ROUTE_OWNER: "Route lookup",
    SERVICE_COUNT: "Service count",
    SERVICE_LIST: "Service list",
    GENERATED: "Model response",
    ABSTAINED: "No supported answer",
};

export function serverDetails(response: ChatbotResponse) {
    const trace = response.traceMetadata ?? {};
    const timings = trace.timingsMs as Record<string, unknown> | undefined;
    const mode = typeof trace.answerMode === "string" ? modes[trace.answerMode] : "";
    const inventory = trace.answerMode === "SERVICE_LIST" || trace.answerMode === "SERVICE_COUNT"
        ? trace.inventory as Record<string, unknown> | undefined : undefined;
    const entries = trace.answerMode === "IR_OVERVIEW"
        ? (trace.overview as Record<string, unknown> | undefined)?.entriesExamined : inventory?.entriesExamined;
    const coverage = typeof entries === "number" && Number.isSafeInteger(entries) && entries > 0
        ? entries + (entries === 1 ? " component checked" : " components checked") : "";
    const status = trace.modelInvoked === false ? "Model skipped" : trace.modelInvoked === true ? "Model used" : "";
    const time = elapsed(response.processingTimeMs);
    const wait = elapsed(response.roundTripMs);
    const summary = [mode, wait ? "Total wait " + wait : time && "Server time " + time].filter(Boolean).join(" · ");
    const fields = [
        ["Server time", wait ? time : ""],
        ["Generation", status],
        ["Model time", trace.modelInvoked === true ? elapsed(timings?.provider) : ""],
        ["Evidence collection", elapsed(timings?.collection)],
        ["Entries checked", coverage ? String(entries) : ""],
        ["Services found", typeof inventory?.serviceCount === "number" ? String(inventory.serviceCount) : ""],
        ["Inventory", typeof inventory?.complete === "boolean" ? inventory.complete ? "Complete" : "Partial" : ""],
        ["Index reused", typeof trace.irCacheHit === "boolean" ? trace.irCacheHit ? "Yes" : "No" : ""],
        ["Backend revision", typeof trace.qaRevision === "string" ? trace.qaRevision : "Not reported"],
        ["Request ID", response.requestId],
    ].filter(([, value]) => Boolean(value) && value !== "n/a");
    return { summary, fields, coverage };
}
