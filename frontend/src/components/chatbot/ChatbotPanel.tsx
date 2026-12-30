import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatbotContext } from "../../services/types";
import { ApplyResult } from "../pipeline/planning/pipelineApplier";
import { ValidatedSuggestion } from "../pipeline/planning/pipelineValidator";
import { irRevision } from "./IrTransport";
import { workflowEvidenceVersion } from "../pipeline/workflowEvidence";
import { useChatbotState } from "./useChatbotState";
import ChatComposer from "./ChatComposer";
import ChatMessage from "./ChatMessage";
import RuntimeStatus from "./RuntimeStatus";
import { usePipelinePlanner } from "./usePipelinePlanner";
import {
    PipelineSuggestionList,
    appliedStatusText,
    suggestionSetFromOutcome,
    withApplyResult,
    withoutRecoverableFailure,
} from "./PipelineSuggestionList";
import { PipelineSuggestionItem } from "./PipelineSuggestionCard";
import { getPipelineFailurePresentation } from "./pipelineFailurePresentation";
import { PlanFailure } from "../pipeline/planning/pipelinePlanner";
import type { GuidedQuestionChoice, GuidedQuestionSuggestion } from "../pipeline/workflowQuestionSuggestions";

type ChatbotMode = "ask" | "build";
type PinnedConversationScope = {
    branchKey: string;
    scope: Partial<ChatbotContext>;
};

const PLANNING_PROGRESS = "Designing three pipeline options… local models can take up to a minute";

interface ChatbotPanelProps {
    activeContext?: ChatbotContext;
    workflowQuestionSuggestions?: GuidedQuestionSuggestion[];
    /**
     * Issue #60 Build mode (P60-M1-008), shown only when this is provided. Applies a selected
     * suggestion. The two flags below are read-only projections of PipelinePage's canonical
     * `nodes` and `isRunning` state; they are never stored locally. They only drive button state,
     * while the handler re-checks the live canvas before making any change.
     */
    onApplyPipelineSuggestion?: (suggestion: ValidatedSuggestion) => ApplyResult;
    canvasIsEmpty?: boolean;
    isPipelineRunning?: boolean;
    /** Opens the existing Template Library: the non-AI fallback offered after a failed plan. */
    onOpenTemplateLibrary?: () => void;
}

const getContextEntries = (context?: ChatbotContext): Array<{ label: string; value: string }> => {
    if (!context) return [];
    const entries: Array<{ label: string; value: string | undefined }> = [
        { label: "System", value: context.systemName },
        { label: "IR", value: context.irId },
        { label: "Index", value: context.indexId },
        { label: "Run", value: context.runId },
        { label: "Commit", value: context.commitId },
        { label: "Service", value: context.selectedService },
        { label: "Endpoint", value: context.selectedEndpoint }
    ];
    return entries
        .filter((entry): entry is { label: string; value: string } => Boolean(entry.value && entry.value.trim()))
        .map((entry) => ({ label: entry.label, value: entry.value }));
};

const guidedBranchContextKey = (scope?: Partial<ChatbotContext>): string => {
    let hash = 2166136261;
    const values = [
        scope?.systemName,
        scope?.irId,
        scope?.indexId,
        scope?.runId,
        scope?.commitId,
        scope?.selectedService,
        scope?.selectedEndpoint,
    ];
    values.push(String(irRevision(scope?.irPayload)), workflowEvidenceVersion(scope?.workflowEvidence));
    values.forEach((value) => {
        if (!value) return;
        for (let index = 0; index < value.length; index++) {
            hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
        }
    });
    return `${scope?.irId ?? ""}:${(hash >>> 0).toString(16)}`;
};

const ChatbotPanel: React.FC<ChatbotPanelProps> = ({
    activeContext,
    workflowQuestionSuggestions = [],
    onApplyPipelineSuggestion,
    canvasIsEmpty = false,
    isPipelineRunning = false,
    onOpenTemplateLibrary,
}) => {
    const [input, setInput] = useState("");
    const [hasGuidedDraft, setHasGuidedDraft] = useState(false);
    const [activeGuidedSuggestion, setActiveGuidedSuggestion] = useState<GuidedQuestionSuggestion | null>(null);
    const [guidedScope, setGuidedScope] = useState<Partial<ChatbotContext>>({});
    // Keep the chosen branch after the guided draft is submitted for branch-scoped follow-ups.
    const [pinnedConversation, setPinnedConversation] = useState<PinnedConversationScope | null>(null);
    // Explicit mode (D2): Ask is Q&A only; only "Build a pipeline" plans pipelines. No keyword inference.
    const [mode, setMode] = useState<ChatbotMode>("ask");
    const buildAvailable = Boolean(onApplyPipelineSuggestion);
    const isBuildMode = buildAvailable && mode === "build";
    const [isOpen, setIsOpen] = useState(false);
    const [minSpin, setMinSpin] = useState(false);
    // const [isContextExpanded, setIsContextExpanded] = useState(false);
    
    const contextEntries = useMemo(() => {
        const draftHasScope = Object.values(guidedScope).some((value) => Boolean(value));
        const visibleScope = draftHasScope ? guidedScope : (pinnedConversation?.scope ?? {});
        const hasVisibleScope = Object.values(visibleScope).some((value) => Boolean(value));
        const effectiveContext = (activeContext !== undefined || hasVisibleScope)
            ? { ...(activeContext ?? {}), ...visibleScope }
            : undefined;
        return getContextEntries(effectiveContext);
    }, [activeContext, guidedScope, pinnedConversation]);
    const conversationContext = useMemo(() => {
        const pinnedScope = pinnedConversation?.scope;
        const hasPinnedScope = Boolean(pinnedScope && Object.values(pinnedScope).some((value) => Boolean(value)));
        return activeContext !== undefined || hasPinnedScope
            ? { ...(activeContext ?? {}), ...(pinnedScope ?? {}) }
            : undefined;
    }, [activeContext, pinnedConversation]);
    const guidedSuggestionKey = useMemo(
        () => [
            `active:${guidedBranchContextKey(activeContext)}`,
            ...workflowQuestionSuggestions.map((suggestion) => {
                const branchKey = [suggestion.contextKey, guidedBranchContextKey(suggestion.choices[0]?.scope)].join("|");
                return `${suggestion.intentId}:${branchKey}:${suggestion.choices.map((choice) => choice.id).join(",")}`;
            }),
        ].join("|"),
        [activeContext, workflowQuestionSuggestions]
    );
    const previousGuidedSuggestionKeyRef = useRef(guidedSuggestionKey);
    const guidedDraftContextKeyRef = useRef<string | null>(null);
    const {
        messages, loading, error, health, healthLoading, healthError,
        refreshLoading, refreshResult, refreshError, localStaleContext,
        sendQuestion, retryLastFailed, clearConversation, refreshHealth, refreshContext, canRetry,
        appendPipelineMessage, updatePipelineSuggestions
    } = useChatbotState(
        contextEntries.length > 0 || Boolean(conversationContext?.workflowEvidence?.length || conversationContext?.irPayload)
            ? conversationContext
            : undefined,
        pinnedConversation?.branchKey
    );

    // Build mode: planning needs only the goal and the capability catalog, not an analysis context.
    const planner = usePipelinePlanner();
    const lastGoalRef = useRef("");
    const shownSetIdsRef = useRef(new Set<string>());

    // Build mode needs the local model; Ask mode keeps its existing behaviour regardless of health.
    const planningUnavailable = health?.status === "unavailable" || Boolean(healthError);

    const startPlan = (goal: string) => {
        lastGoalRef.current = goal;
        void planner.plan(goal);
    };

    // After a "model unreachable" failure, re-check health so the Build gate reflects it.
    useEffect(() => {
        if (planner.state.status === "failure" && planner.state.outcome.reason === "model_unavailable") refreshHealth();
    }, [planner.state, refreshHealth]);

    // Each successful plan becomes exactly one suggestions message (keyed by suggestionSetId).
    useEffect(() => {
        if (planner.state.status !== "success") return;
        const { outcome } = planner.state;
        if (shownSetIdsRef.current.has(outcome.suggestionSetId)) return;
        shownSetIdsRef.current.add(outcome.suggestionSetId);
        const goal = lastGoalRef.current;
        appendPipelineMessage({ role: "assistant", content: "", kind: "pipeline_suggestions", pipeline: suggestionSetFromOutcome(outcome, goal) });
        setInput((current) => (current.trim() === goal ? "" : current));
    }, [planner.state, appendPipelineMessage]);

    // When the canvas becomes usable again, recoverable apply failures no longer apply.
    const canApplyNow = canvasIsEmpty && !isPipelineRunning;
    const couldApplyRef = useRef(canApplyNow);
    useEffect(() => {
        const becameUsable = canApplyNow && !couldApplyRef.current;
        couldApplyRef.current = canApplyNow;
        if (becameUsable) updatePipelineSuggestions(null, withoutRecoverableFailure);
    }, [canApplyNow, updatePipelineSuggestions]);

    const selectSuggestion = (suggestionSetId: string, item: PipelineSuggestionItem) => {
        if (!onApplyPipelineSuggestion) return;
        const result = onApplyPipelineSuggestion(item.suggestion);
        updatePipelineSuggestions(suggestionSetId, (state) => withApplyResult(state, item.suggestion.candidateId, result));
        if (result.ok) {
            appendPipelineMessage({ role: "assistant", content: appliedStatusText(result.pendingConfiguration), kind: "pipeline_status" });
        }
    };

    useEffect(() => { refreshHealth(); }, [refreshHealth]);
    useEffect(() => { if (isOpen) refreshHealth(); }, [isOpen, refreshHealth]);

    const onSubmit = async () => {
        const text = input.trim();
        if (isBuildMode) {
            if (!text || planner.isPlanning || planningUnavailable) return;
            startPlan(text);
            return;
        }
        if (!text || loading) return;
        await sendQuestion(text, guidedScope);
        setInput("");
        setHasGuidedDraft(false);
        setGuidedScope({});
        guidedDraftContextKeyRef.current = null;
        setActiveGuidedSuggestion(null);
    };

    const chooseGuidedFocus = (suggestion: GuidedQuestionSuggestion, choice: GuidedQuestionChoice) => {
        const scope = choice.scope ?? {};
        // Only the snapshot and workflow branch stay pinned. The first question carries
        // the guided choice, and subsequent questions can change their own focus.
        const branch = { ...scope, selectedService: undefined, selectedEndpoint: undefined };
        const branchKey = suggestion.contextKey || guidedBranchContextKey(branch);
        setPinnedConversation({ branchKey, scope: branch });
        setInput(suggestion.buildQuestion(choice));
        setHasGuidedDraft(true);
        setGuidedScope(scope);
        guidedDraftContextKeyRef.current = guidedSuggestionKey;
        setActiveGuidedSuggestion(null);
    };

    const handleComposerChange = (value: string) => {
        // Editing a guided draft drops its focus while retaining the chosen IR branch.
        setInput(value);
        setHasGuidedDraft(false);
        setGuidedScope({});
        guidedDraftContextKeyRef.current = null;
    };

    const planningFailure =
        planner.state.status === "failure" && planner.state.outcome.reason !== "cancelled" ? planner.state.outcome : null;
    const failurePresentation = planningFailure ? getPipelineFailurePresentation(planningFailure) : null;

    // Retry is a new, user-started planning operation for the same goal (new suggestionSetId,
    // its own budget and at most two attempts), never a third attempt of the failed one.
    const retriedFailureRef = useRef<PlanFailure | null>(null);
    const retryPlan = () => {
        if (!planningFailure || retriedFailureRef.current === planningFailure || planner.isPlanning || planningUnavailable) return;
        retriedFailureRef.current = planningFailure;
        startPlan(lastGoalRef.current);
    };

    const togglePanel = () => {
        // Closing the panel cancels a running plan, so no result can arrive while it is hidden.
        if (isOpen && planner.isPlanning) planner.cancel();
        setIsOpen((prev) => !prev);
    };

    const selectMode = (next: ChatbotMode) => {
        // Leaving Build mode cancels a running plan; a Build result never appears in Ask mode.
        if (next !== "build" && planner.isPlanning) planner.cancel();
        if (next === "build") {
            setActiveGuidedSuggestion(null);
            setGuidedScope({});
            if (hasGuidedDraft) {
                setInput("");
                setPinnedConversation(null);
            }
            setHasGuidedDraft(false);
            guidedDraftContextKeyRef.current = null;
        }
        setMode(next);
    };

    useLayoutEffect(() => {
        if (previousGuidedSuggestionKeyRef.current === guidedSuggestionKey) return;
        previousGuidedSuggestionKeyRef.current = guidedSuggestionKey;
        setPinnedConversation(null);
        setActiveGuidedSuggestion(null);
        setGuidedScope({});
        if (guidedDraftContextKeyRef.current !== null && guidedDraftContextKeyRef.current !== guidedSuggestionKey) {
            guidedDraftContextKeyRef.current = null;
            setInput("");
            setHasGuidedDraft(false);
        }
    }, [guidedSuggestionKey]);

    const clearChatConversation = () => {
        clearConversation();
        setPinnedConversation(null);
        setActiveGuidedSuggestion(null);
        setGuidedScope({});
        setHasGuidedDraft(false);
        setInput("");
        guidedDraftContextKeyRef.current = null;
    };

    return (
        <>
            {/* Floating Action Button (FAB) */}
            <div className="fixed bottom-16 right-8 z-[130] group flex items-center justify-center">

                {/* Tooltip */}
                {!isOpen && (
                    <div className="absolute right-full mr-4 pointer-events-none opacity-0 group-hover:opacity-100 group-hover:-translate-x-1 translate-x-1 transition-all duration-300 ease-out w-max max-w-[220px]">
                        <div className="bg-slate-800/90 backdrop-blur-md text-slate-200 text-[11.5px] leading-relaxed font-medium px-4 py-2.5 rounded-xl border border-white/10 shadow-xl shadow-black/20">
                            Ask the live AI assistant anything about the system architecture!
                            
                            <div className="absolute top-1/2 -right-1 -translate-y-1/2 border-[5px] border-transparent border-l-white/10" />
                            <div className="absolute top-1/2 -right-[3px] -translate-y-1/2 border-[5px] border-transparent border-l-slate-800/90" />
                        </div>
                    </div>
                )}

                {/* FAB */}
                <button
                    data-testid="chatbot-toggle"
                    onClick={togglePanel}
                    className={`w-14 h-14 rounded-full shadow-[0_8px_32px_rgba(0,0,0,0.4)] border transition-all duration-300 hover:scale-105 flex items-center justify-center relative ${
                        isOpen 
                            ? "bg-slate-800 text-slate-300 border-white/10 hover:bg-slate-700 rotate-90" 
                            : "bg-gradient-to-r from-cyan-600 to-blue-600 text-white border-cyan-400/30 rotate-0"
                    }`}
                >
                    {isOpen ? (
                        <svg className="w-5 h-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                    ) : (
                        <svg className="w-6 h-6 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                        </svg>
                    )}
                </button>
            </div>

            {/* Main Chatbot Panel */}
            {isOpen && (
                <div 
                    data-testid="chatbot-panel" 
                    className={`fixed bottom-36 right-8 z-[120] w-[420px] max-w-[90vw] h-[640px] max-h-[75vh] bg-slate-950/50 backdrop-blur-xl border border-white/10 rounded-2xl shadow-[0_16px_60px_rgba(0,0,0,0.4)] flex flex-col overflow-hidden transition-all duration-300 ease-out origin-bottom-right ${
                        isOpen
                            ? "opacity-100 scale-100 translate-y-0 pointer-events-auto"
                            : "opacity-0 scale-90 translate-y-8 pointer-events-none"
                    }`}
                    >
                    {/* Header */}
                    <div className="px-5 py-4 border-b border-white/5 bg-transparent shrink-0 w-full flex items-center justify-between">

                        {/* Left Side: Icon, Title, and Status */}
                        <div className="flex items-center gap-3.5 min-w-0">
                            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-cyan-500/10 to-blue-500/10 border border-cyan-500/20 flex items-center justify-center shrink-0 shadow-sm">
                                <svg className="w-5 h-5 text-cyan-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
                                </svg>
                            </div>
                            
                            {/* Title & Info Stack */}
                            <div className="flex flex-col justify-center min-w-0 gap-0.5">
                                <div className="flex items-center gap-2">
                                    <h2 className="text-[14px] font-semibold text-slate-100 tracking-wide truncate leading-none">
                                        AI Assistant
                                    </h2>
                                    {/* Status pill now sits cleanly next to the title */}
                                    <RuntimeStatus health={health} loading={healthLoading} error={healthError} />
                                </div>
                                
                                {/* Clean Subtitle for Provider/Model */}
                                <div className="text-[11px] text-slate-400 flex items-center gap-1.5 truncate mt-0.5">
                                    {health ? (
                                        <>
                                            <span>{health.provider}</span>
                                            <span className="text-slate-600 text-[8px]">●</span>
                                            <span className="font-mono text-slate-300">{health.model}</span>
                                        </>
                                    ) : (
                                        <span>Ready to assist</span>
                                    )}
                                </div>
                            </div>
                        </div>
                        
                        {/* Right Side: Scope information since it is auto-refreshing */}
                        {/* {activeContext?.runId ? (
                            <div 
                                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/40 border border-slate-700/50 shrink-0 max-w-[140px] transition-colors hover:bg-slate-800/60"
                                title={`Active Context: ${activeContext.runId}`}
                            >
                                <svg className="w-3.5 h-3.5 text-cyan-500/70 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                                </svg>
                                <span className="text-[11px] font-mono text-slate-300 truncate tracking-wide">
                                    {activeContext.runId}
                                </span>
                            </div>
                        ) : (
                            <div className="flex items-center px-3 py-1.5 shrink-0">
                                <span className="text-[11px] text-slate-500 tracking-wide italic">
                                    No active run
                                </span>
                            </div>
                        )} */}

                        {/* Right Side: Scope Toggle */}
                        {/* <button
                            onClick={() => setIsContextExpanded(!isContextExpanded)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[9px] font-bold uppercase tracking-widest transition-all border shrink-0 ${
                                isContextExpanded || contextEntries.length > 0 
                                    ? "bg-cyan-950/40 text-cyan-400 border-cyan-800/40 hover:bg-cyan-900/40" 
                                    : "bg-slate-800/30 text-slate-400 border-white/5 hover:bg-slate-800/50"
                            }`}
                        >
                            <span>Scope</span>
                            <span className={`flex items-center justify-center min-w-[18px] h-[18px] rounded-full text-[9px] ${
                                contextEntries.length > 0 ? "bg-cyan-500/20 text-cyan-200" : "bg-white/10 text-slate-300"
                            }`}>
                                {contextEntries.length}
                            </span>
                            <svg className={`w-3.5 h-3.5 transition-transform duration-300 ml-0.5 ${isContextExpanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
                            </svg>
                        </button> */}
                    </div>

                    {/* Animated Context Drawer */}
                    {/* <div className={`grid transition-[grid-template-rows,opacity] duration-300 ease-in-out border-b border-white/5 ${
                        isContextExpanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0 border-transparent'
                    }`}>
                        <div className="overflow-hidden bg-black/15 w-full shadow-inner">
                            <div className="p-5 max-h-[180px] overflow-y-auto custom-scrollbar space-y-4">
                                <div data-testid="chatbot-active-context" className="w-full">
                                    {contextEntries.length === 0 ? (
                                        <div className="flex items-center gap-2 text-slate-500 italic text-xs">
                                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                            </svg>
                                            No active analysis context.
                                        </div>
                                    ) : (
                                        <div className="flex flex-col gap-2 w-full">
                                            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">Active Scope</span>
                                            <div className="flex flex-wrap gap-2 w-full">
                                                {contextEntries.map((entry) => (
                                                    <div key={entry.label} className="flex items-center gap-2 bg-slate-900/40 border border-slate-800/30 rounded-md px-2.5 py-1.5 max-w-full shadow-sm">
                                                        <span className="text-[9px] text-slate-500 font-bold uppercase tracking-wider shrink-0">{entry.label}</span>
                                                        <span className="text-[11px] text-slate-200 font-mono truncate min-w-0">{entry.value}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                                
                                {localStaleContext && (
                                    <div data-testid="chatbot-local-stale" className="flex items-start gap-2 text-[11px] text-amber-400 bg-amber-500/10 p-3 rounded-lg border border-amber-500/20 w-full leading-relaxed">
                                        <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                                        </svg>
                                        <span>Context may be stale. Refresh retrieval context before asking architecture/dependency questions.</span>
                                    </div>
                                )}
                                {refreshError && (
                                    <div data-testid="chatbot-refresh-error" className="flex items-start gap-2 text-[11px] text-rose-400 bg-rose-500/10 p-3 rounded-lg border border-rose-500/20 w-full break-words">
                                        <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                        </svg>
                                        <span>{refreshError}</span>
                                    </div>
                                )}
                                {refreshResult && (
                                    <div data-testid="chatbot-refresh-result" className="text-[11px] text-slate-400 bg-slate-800/50 p-3 rounded-lg border border-white/5 leading-relaxed w-full">
                                        Refresh {refreshResult.success ? "succeeded" : "completed with issues"}.
                                        {" "}Counts: {Object.entries(refreshResult.refreshedArtifactCountsByType || {})
                                            .map(([type, count]) => `${type}:${count}`)
                                            .join(", ") || "none"}.
                                        {refreshResult.unavailableProviders?.length > 0 && (
                                            <div className="mt-1.5 text-amber-500/80">Unavailable providers: {refreshResult.unavailableProviders.join("; ")}.</div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div> */}

                    {/* Chat Messages Area */}
                    <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-2 custom-scrollbar bg-slate-900/50 shadow-inner">
                        {messages.length === 0 && isBuildMode ? (
                            <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-3">
                                <div className="text-lg font-bold text-slate-200">Build a pipeline</div>
                                <div className="text-[13px] text-slate-400 leading-relaxed max-w-[260px]">
                                    Describe what you want to analyze. The assistant chooses the analyses; AridNova builds and checks
                                    three pipelines for you to choose from.
                                </div>
                            </div>
                        ) : messages.length === 0 ? (
                            <div className="flex-1 flex flex-col items-center justify-center text-center p-6 space-y-4">
                                <div className="w-14 h-14 rounded-full bg-gradient-to-br from-slate-800 to-slate-900 border border-slate-700/50 shadow-[0_0_20px_rgba(34,211,238,0.05)] flex items-center justify-center text-cyan-500/70 mb-1">
                                    <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                                    </svg>
                                </div>
                                
                                <div className="text-2xl font-extrabold tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-cyan-600 to-blue-400">
                                    Hi there!
                                </div>
                                
                                <div className="text-[13px] text-slate-400 leading-relaxed max-w-[240px]">
                                    Ask me any question about your system. <br/>
                                    <span className="text-slate-500">Responses are grounded in your latest analysis results.</span>
                                </div>
                            </div>
                        ) : (
                            messages.map((message, idx) =>
                                message.kind === "pipeline_suggestions" && message.pipeline ? (
                                    <PipelineSuggestionList
                                        key={`pipeline-${message.pipeline.suggestionSetId}`}
                                        state={message.pipeline}
                                        canvasIsEmpty={canvasIsEmpty}
                                        isPipelineRunning={isPipelineRunning}
                                        onSelect={(item) => selectSuggestion(message.pipeline?.suggestionSetId ?? "", item)}
                                        onDismiss={() =>
                                            updatePipelineSuggestions(message.pipeline?.suggestionSetId ?? "", (state) => ({ ...state, dismissed: true }))
                                        }
                                    />
                                ) : (
                                    <ChatMessage key={`${message.role}-${idx}`} message={message} />
                                )
                            )
                        )}

                        {!isBuildMode && !loading && !input.trim() && workflowQuestionSuggestions.length > 0 && (
                            <section data-testid="workflow-question-suggestions" className="mt-3 rounded-xl border border-cyan-800/30 bg-slate-950/50 p-3 shrink-0">
                                <div className="mb-2 text-[10px] font-bold uppercase tracking-wider text-cyan-300/80">
                                    Questions for this workflow
                                </div>

                                {activeGuidedSuggestion ? (
                                    <div className="space-y-2">
                                        <p className="text-xs text-slate-200 leading-relaxed">
                                            {activeGuidedSuggestion.clarifier}
                                        </p>
                                        <div className="flex flex-wrap gap-1.5">
                                            {activeGuidedSuggestion.choices.map((choice) => (
                                                <button
                                                    key={choice.id}
                                                    type="button"
                                                    data-testid="workflow-question-choice"
                                                    onClick={() => chooseGuidedFocus(activeGuidedSuggestion, choice)}
                                                    className="rounded-lg border border-white/10 bg-slate-800/60 px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-200 hover:border-cyan-500/40 hover:bg-cyan-950/40 hover:text-cyan-200 transition-all duration-200"
                                                >
                                                    {choice.label}
                                                </button>
                                            ))}
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => setActiveGuidedSuggestion(null)}
                                            className="text-[10px] text-slate-500 hover:text-slate-300"
                                        >
                                            Cancel
                                        </button>
                                    </div>
                                ) : (
                                    <div className="flex flex-wrap gap-1.5">
                                        {workflowQuestionSuggestions.map((suggestion) => (
                                            <button
                                                key={suggestion.contextKey || suggestion.intentId}
                                                type="button"
                                                data-testid="workflow-question-suggestion"
                                                onClick={() => setActiveGuidedSuggestion(suggestion)}
                                                className="rounded-lg border border-white/10 bg-slate-800/60 px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-200 hover:border-cyan-500/40 hover:bg-cyan-950/40 hover:text-cyan-200 transition-all duration-200"
                                            >
                                                {suggestion.title}
                                            </button>
                                        ))}
                                    </div>
                                )}

                                <p className="mt-2.5 text-[10px] leading-relaxed text-slate-500">
                                    Choose a focus to prepare a question. The assistant runs only after you send it.
                                </p>
                            </section>
                        )}

                        {planner.isPlanning && (
                            <div data-testid="pipeline-planning-progress" role="status" aria-live="polite" className="flex items-center justify-between gap-3 text-[12px] text-slate-300 bg-slate-800/40 border border-white/5 rounded-lg px-3 py-2 shrink-0">
                                <span>{PLANNING_PROGRESS}</span>
                                <button
                                    type="button"
                                    data-testid="pipeline-planning-cancel"
                                    onClick={planner.cancel}
                                    className="shrink-0 text-[11px] font-semibold text-slate-300 hover:text-white px-2 py-1 rounded-md border border-white/10 hover:bg-white/5"
                                >
                                    Cancel
                                </button>
                            </div>
                        )}

                        {isBuildMode && failurePresentation && (
                            <div data-testid="pipeline-planning-failure" role="alert" className="text-xs text-rose-200 border border-rose-700/40 rounded-lg p-3 bg-rose-950/60 shrink-0 flex flex-col gap-2">
                                {failurePresentation.unsupportedReason && (
                                    <p data-testid="pipeline-unsupported-reason" className="break-words">{failurePresentation.unsupportedReason}</p>
                                )}
                                <p>{failurePresentation.message}</p>
                                {failurePresentation.capabilityAreas && (
                                    <ul data-testid="pipeline-capability-areas" className="list-disc pl-4 space-y-0.5 text-slate-300">
                                        {failurePresentation.capabilityAreas.map((area) => (
                                            <li key={area.name}>
                                                <span className="font-semibold text-slate-200">{area.name}</span>: {area.cards.join(", ")}
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                {(failurePresentation.showRetry || (failurePresentation.showBrowseTemplates && onOpenTemplateLibrary)) && (
                                    <div className="flex gap-2">
                                        {failurePresentation.showRetry && (
                                            <button
                                                type="button"
                                                data-testid="pipeline-planning-retry"
                                                onClick={retryPlan}
                                                disabled={planningUnavailable || planner.isPlanning}
                                                className="text-[11px] font-semibold px-2.5 py-1 rounded-md border border-white/15 text-slate-100 hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed"
                                            >
                                                Retry
                                            </button>
                                        )}
                                        {failurePresentation.showBrowseTemplates && onOpenTemplateLibrary && (
                                            <button
                                                type="button"
                                                data-testid="pipeline-planning-browse-templates"
                                                onClick={onOpenTemplateLibrary}
                                                className="text-[11px] font-semibold px-2.5 py-1 rounded-md border border-white/15 text-slate-100 hover:bg-white/5"
                                            >
                                                Browse templates
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {isBuildMode && planningUnavailable && !planner.isPlanning && (
                            <div id="pipeline-planning-unavailable" data-testid="pipeline-planning-unavailable" role="status" className="text-xs text-amber-300 border border-amber-600/30 rounded-lg p-3 bg-amber-950/40 shrink-0 flex items-center justify-between gap-2">
                                <span>Pipeline planning is unavailable because the local assistant isn't reachable.</span>
                                <button
                                    type="button"
                                    onClick={refreshHealth}
                                    className="shrink-0 text-[11px] font-semibold px-2 py-1 rounded-md border border-white/15 hover:bg-white/5"
                                >
                                    Check again
                                </button>
                            </div>
                        )}

                        {error && (
                            <div data-testid="chatbot-error" className="flex items-center gap-2 text-xs text-rose-300 border border-rose-700/40 rounded-lg p-3 bg-rose-950/80 shrink-0 mt-2">
                                <svg className="w-4 h-4 shrink-0 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                </svg>
                                <span>{error}</span>
                            </div>
                        )}
                        
                        {loading && (
                            <div className="flex items-center py-2 shrink-0 pl-2 animate-in fade-in duration-200">
                                <div className="flex items-center gap-1.5 bg-slate-800/30 border border-white/5 rounded-full px-3 py-1 text-slate-400 text-[11px] font-medium shadow-sm">
                                    <span>Assistant is typing</span>
                                    
                                    {/* Bouncing Dots */}
                                    <div className="flex items-center gap-0.5 ml-0.5 mt-0.5">
                                        <span 
                                            className="w-1 h-1 rounded-full bg-cyan-400/80 animate-bounce" 
                                            style={{ animationDelay: '0ms', animationDuration: '1s' }} 
                                        />
                                        <span 
                                            className="w-1 h-1 rounded-full bg-cyan-400/80 animate-bounce" 
                                            style={{ animationDelay: '150ms', animationDuration: '1s' }} 
                                        />
                                        <span 
                                            className="w-1 h-1 rounded-full bg-cyan-400/80 animate-bounce" 
                                            style={{ animationDelay: '300ms', animationDuration: '1s' }} 
                                        />
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Toolbar / Utilities Bar */}
                    <div className="px-5 py-2.5 flex justify-between items-center bg-slate-900/20 border-t border-white/5 shrink-0 w-full backdrop-blur-sm">
                        <div className="flex items-center gap-1">
                            <button
                                data-testid="chatbot-clear"
                                onClick={clearChatConversation}
                                className="group flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 px-2.5 py-1.5 rounded-lg transition-all duration-200"
                            >
                                <svg className="w-3.5 h-3.5 group-hover:rotate-12 transition-transform" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-4v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                </svg>
                                Clear
                            </button>
                            
                            {/* Manual refresh only when there was an error or the context is stale */}
                            {(refreshError || localStaleContext) && (
                                <button
                                    data-testid="chatbot-refresh-context"
                                    onClick={() => {
                                        setMinSpin(true);
                                        setTimeout(() => setMinSpin(false), 1000);
                                        refreshContext();
                                    }}
                                    disabled={refreshLoading || minSpin}
                                    className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-amber-500/80 hover:text-amber-300 hover:bg-amber-500/10 px-2.5 py-1.5 rounded-lg disabled:opacity-50 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-all duration-200"
                                >
                                    {(refreshLoading || minSpin) ? (
                                        <svg className="w-3.5 h-3.5 animate-spin text-amber-400" fill="none" viewBox="0 0 24 24">
                                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3"></circle>
                                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                        </svg>
                                    ) : (
                                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h5M20 20v-5h-5M4.64 9.36a9 9 0 0114.72 0M19.36 14.64a9 9 0 01-14.72 0" />
                                        </svg>
                                    )}
                                    
                                    {(refreshLoading || minSpin) ? "Retrying..." : "Retry Sync"}
                                </button>
                            )}
                        </div>
                        
                        <button
                            data-testid="chatbot-retry"
                            onClick={retryLastFailed}
                            disabled={!canRetry}
                            className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-cyan-500/80 hover:text-cyan-300 hover:bg-cyan-500/10 px-2.5 py-1.5 rounded-lg disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-all duration-200"
                        >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                            </svg>
                            Retry Last
                        </button>
                    </div>

                    {buildAvailable && (
                        <div className="px-4 py-3 flex bg-slate-900/95 shrink-0">
                            <div
                                data-testid="chatbot-mode-toggle"
                                role="radiogroup"
                                aria-label="Assistant mode"
                                className="flex p-1 bg-slate-800/50 rounded-lg w-fit"
                            >
                                {([["ask", "Ask"], ["build", "Build a pipeline"]] as const).map(([value, label]) => (
                                    <button
                                        key={value}
                                        type="button"
                                        role="radio"
                                        aria-checked={mode === value}
                                        onClick={() => selectMode(value)}
                                        className={`text-xs font-medium px-4 py-1.5 rounded-md transition-all duration-200 ${
                                            mode === value
                                                ? "bg-cyan-500/20 text-cyan-300 shadow-sm"
                                                : "text-slate-400 hover:text-slate-200 hover:bg-slate-700/30"
                                        }`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Message Composer */}
                    <ChatComposer
                        value={input}
                        onChange={handleComposerChange}
                        onSubmit={onSubmit}
                        disabled={isBuildMode ? false : loading}
                        submitDisabled={isBuildMode && (planner.isPlanning || planningUnavailable)}
                        busy={isBuildMode ? planner.isPlanning : loading}
                        submitDescribedBy={isBuildMode && planningUnavailable ? "pipeline-planning-unavailable" : undefined}
                        placeholder={isBuildMode ? "Describe what you want to analyze…" : undefined}
                    />
                </div>
            )}
        </>
    );
};

export default ChatbotPanel;
