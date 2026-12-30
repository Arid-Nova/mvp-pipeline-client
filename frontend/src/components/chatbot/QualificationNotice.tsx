import React from "react";
import type { ChatbotResponse } from "../../services/types";

export const QualificationNotice: React.FC<{ response: ChatbotResponse }> = ({ response }) => {
    const flags = response.flags || [];
    const notices: string[] = [];
    if (flags.includes("model_unavailable")) notices.push("The chat runtime is unavailable. Try again when it reconnects.");
    if (flags.includes("insufficient_evidence")) notices.push("Insufficient evidence for this claim in the current results.");
    if (flags.includes("citation_validation_failed")) notices.push("Check the original results before relying on unverified claims.");
    if (flags.includes("truncated_context")) {
        const limit = response.confidenceRationale?.includes("did not fit") ? "" : "Some relevant results could not fit into this answer. ";
        notices.push(limit + "Ask about a single service or finding for more detail.");
    } else if (flags.includes("partial") && response.traceMetadata?.answerMode !== "IR_OVERVIEW"
        && !response.confidenceReasons?.includes("selected_excerpts")) {
        notices.push("Only part of the requested evidence was available.");
    }
    if (flags.includes("stale_context")) notices.push("The analysis may be out of date. Refresh the results before relying on it.");
    if (!notices.length) return null;

    return (
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/10 text-amber-100 px-3 py-2 text-xs leading-relaxed space-y-1" data-testid="qualification-notice">
            {notices.map(text => <p key={text}>{text}</p>)}
        </div>
    );
};

export default QualificationNotice;
