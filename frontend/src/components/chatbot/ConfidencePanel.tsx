import React from "react";
import type { ChatbotResponse } from "../../services/types";
import { confidenceSummary } from "./AnswerPresentation";
import ConfidenceBadge from "./ConfidenceBadge";

const ConfidencePanel: React.FC<{ response: ChatbotResponse }> = ({ response }) => {
    const summary = confidenceSummary(response);
    return (
        <div className="flex flex-col gap-1.5 w-full" data-testid="confidence-panel">
            <div className="flex items-center gap-2.5">
                <span className="text-[11px] font-semibold text-slate-300">Confidence</span>
                <ConfidenceBadge confidence={response.confidence} />
            </div>
            {summary && <p className="text-xs text-slate-300 leading-relaxed">{summary}</p>}
        </div>
    );
};

export default ConfidencePanel;
