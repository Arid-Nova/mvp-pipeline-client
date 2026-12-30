import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getChatbotHealth, refreshChatbotContext, sendChatbotQuery } from "../../services/api";
import { ChatbotContext, ChatbotContextRefreshResponse, ChatbotHealthResponse, ChatbotResponse } from "../../services/types";
import { createIrTransport, irRevision, isGuidedOverview } from "./IrTransport";
import { questionFocus, recentFocusHistory } from "./questionFocus";
import type { QuestionFocus } from "./questionFocus";
import { selectWorkflowEvidence, workflowEvidenceVersion } from "../pipeline/workflowEvidence";
import type { PipelineSuggestionSetState } from "./PipelineSuggestionList";

export type ChatMessageKind = "answer" | "pipeline_suggestions" | "pipeline_status";

export type ChatMessageModel = {
    role: "user" | "assistant";
    content: string;
    response?: ChatbotResponse;
    /** Only the two optional focus fields. Never hold raw IR or cache handles on messages. */
    focus?: QuestionFocus;
    /** Local history boundary for Q&A. Never part of the question or answer sent to the model. */
    historyScope?: string;
    /** Absent for ordinary Q&A turns. Pipeline messages are UI-only (Issue #60, P60-M1-008). */
    kind?: ChatMessageKind;
    pipeline?: PipelineSuggestionSetState;
};

/** Pipeline suggestion and status messages are never sent back as conversational history. */
export const isConversationalMessage = (message: ChatMessageModel): boolean =>
    message.kind === undefined || message.kind === "answer";

/** UI retention only; model history is controlled by the backend runtime configuration. */
const MAX_UI_MESSAGES = 20;

const trimMessages = (messages: ChatMessageModel[]): ChatMessageModel[] => {
    if (messages.length <= MAX_UI_MESSAGES) {
        return messages;
    }
    return messages.slice(messages.length - MAX_UI_MESSAGES);
};

const toRequestContext = (context?: ChatbotContext): ChatbotContext | undefined => {
    if (!context) {
        return undefined;
    }

    const hasValue = Object.values(context).some(value => Array.isArray(value) ? value.length > 0 : typeof value === "string" ? Boolean(value.trim()) : Boolean(value));
    return hasValue ? context : undefined;
};

const toContextId = (context?: ChatbotContext, includeWorkflowEvidence = true): string => {
    if (!context) {
        return "no-context";
    }

    const evidenceFingerprint = includeWorkflowEvidence ? workflowEvidenceVersion(context.workflowEvidence) : "";

    const identifiers = [
        context.systemName,
        context.irId,
        context.indexId,
        context.runId,
        context.commitId,
        context.selectedService,
        context.selectedEndpoint
    ].map((v) => (v || "").trim());

    return JSON.stringify([...identifiers, irRevision(context.irPayload), evidenceFingerprint]);
};

const summarizeAnswer = (response?: ChatbotResponse): string => {
    const text = response?.answer?.replace(/\s+/g, " ").trim() || "";
    if (text.length <= 180) {
        return text;
    }
    return `${text.slice(0, 180)}...`;
};

const citedEntities = (response?: ChatbotResponse): string[] => {
    if (!response?.citations?.length) {
        return [];
    }
    const values = response.citations.flatMap((c) => [
        c.serviceName,
        c.entityName,
        c.endpointPath,
        c.artifactName,
        c.artifactId
    ]);
    return Array.from(new Set(values.filter((v): v is string => Boolean(v && v.trim())).map((v) => v.trim())));
};

const toHistoryMessage = (msg: ChatMessageModel, contextId: string): { role: string; content: string } => {
    if (msg.role === "user") {
        return {
            role: "user",
            content: `PREV_USER_QUESTION: ${msg.content}\nACTIVE_CONTEXT_ID: ${contextId}`
        };
    }

    const summary = summarizeAnswer(msg.response);
    const entities = citedEntities(msg.response);
    
    return {
        role: "assistant",
        content: [
            `PREV_ANSWER_SUMMARY: ${summary || "n/a"}`,
            `CITED_ENTITIES: ${entities.length ? entities.join(", ") : "none"}`,
            `ACTIVE_CONTEXT_ID: ${contextId}`
        ].join("\n")
    };
};

/** The Q&A history sent with a question: the last conversational turns only. */
export const buildHistoryMessages = (
    messages: ChatMessageModel[],
    contextId: string,
    historyMaxMessages: number
): { role: string; content: string }[] => {
    if (historyMaxMessages <= 0) return [];
    return messages
        .filter(isConversationalMessage)
        .slice(-historyMaxMessages)
        .map((msg) => toHistoryMessage(msg, contextId))
        .map(msg => ({ ...msg, content: msg.content.slice(0, 2000) }));
};

/** The active canvas owns the transcript. A guided branch only scopes requests and follow-ups. */
export const useChatbotState = (
    activeContext?: ChatbotContext,
    conversationContextKey?: string,
    pinnedScope?: Partial<ChatbotContext>
) => {
    const [messages, setMessages] = useState<ChatMessageModel[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [health, setHealth] = useState<ChatbotHealthResponse | null>(null);
    const [healthLoading, setHealthLoading] = useState(false);
    const [healthError, setHealthError] = useState<string | null>(null);
    const [lastFailedQuestion, setLastFailedQuestion] = useState<string | null>(null);
    const [lastFailedScope, setLastFailedScope] = useState<Partial<ChatbotContext>>({});
    const [refreshLoading, setRefreshLoading] = useState(false);
    const [refreshResult, setRefreshResult] = useState<ChatbotContextRefreshResponse | null>(null);
    const [refreshError, setRefreshError] = useState<string | null>(null);
    const [localStaleContext, setLocalStaleContext] = useState(false);

    const transport = useMemo(createIrTransport, []);
    const syncGeneration = useRef(0);
    const transcriptId = useMemo(() => toContextId(toRequestContext(activeContext)), [activeContext]);
    const context = useMemo(() => toRequestContext(
        pinnedScope ? { ...activeContext, ...pinnedScope } : activeContext
    ), [activeContext, pinnedScope]);
    const contextId = useMemo(() => {
        const baseContextId = toContextId(context);
        return conversationContextKey ? `${baseContextId}|conversation:${conversationContextKey}` : baseContextId;
    }, [context, conversationContextKey]);
    const refreshContextId = useMemo(() => toContextId(context, false), [context]);
    const lastContextIdRef = useRef(refreshContextId);
    const conversationRequestContextRef = useRef({ contextId, transcriptId });

    useLayoutEffect(() => {
        const current = conversationRequestContextRef.current;
        if (current.contextId === contextId && current.transcriptId === transcriptId) return;
        // Replacing this object invalidates outstanding requests, even on a round trip to the same branch.
        conversationRequestContextRef.current = { contextId, transcriptId };
        if (current.transcriptId !== transcriptId) {
            setMessages((previous) => previous.filter((message) => !isConversationalMessage(message)));
        }
        setError(null);
        setLastFailedQuestion(null);
        setLastFailedScope({});
        setLocalStaleContext(false);
        setLoading(false);
    }, [contextId, transcriptId]);

    // Refresh the chatbot context and update the state
    const refreshContext = useCallback(async () => {
        const generation = ++syncGeneration.current;
        if (!context) {
            setRefreshResult(null);
            setRefreshError("No active context selected. Choose a system/IR/session before refresh.");
            setLocalStaleContext(true);
            return;
        }

        try {
            setRefreshLoading(true);
            setRefreshError(null);
            const result = await transport.send(context, wire => refreshChatbotContext({ context: wire }), true);
            if (generation !== syncGeneration.current) return;
            setRefreshResult(result);
            setLocalStaleContext(Boolean(result.staleContext));
        } catch (requestError: any) {
            if (generation !== syncGeneration.current) return;
            setRefreshResult(null);
            setRefreshError(requestError?.message || "Failed to refresh context.");
            setLocalStaleContext(true);
        } finally {
            if (generation === syncGeneration.current) setRefreshLoading(false);
        }
    }, [context, transport]);

    // Automatic refresh trigger when the context changes
    useEffect(() => {
        const refreshScopeChanged = lastContextIdRef.current !== refreshContextId;

        if (refreshScopeChanged) {
            ++syncGeneration.current;
            setRefreshLoading(false);
            setRefreshResult(null);
            setRefreshError(null);
            lastContextIdRef.current = refreshContextId;

            if (refreshContextId !== "no-context") {
                refreshContext();
            }
        }
    }, [refreshContextId, refreshContext]);

    const refreshHealth = useCallback(async () => {
        try {
            setHealthLoading(true);
            setHealthError(null);
            const status = await getChatbotHealth();
            setHealth(status);
        } catch (fetchError: any) {
            setHealthError(fetchError?.message || "Unable to load runtime status.");
        } finally {
            setHealthLoading(false);
        }
    }, []);

    const sendQuestion = useCallback(async (
        questionInput: string,
        scopeOverride: Partial<ChatbotContext> = {}
    ) => {
        const question = questionInput.trim();
        if (!question || loading) {
            return;
        }

        const started = performance.now();
        const requestContext = conversationRequestContextRef.current;
        const isRequestContextCurrent = () => conversationRequestContextRef.current === requestContext;
        const base = toRequestContext({ ...(context ?? {}), ...scopeOverride });
        const historyScope = requestContext.contextId;
        const turns = messages.filter(message => isConversationalMessage(message) && message.historyScope === historyScope);
        const previous = turns[turns.length - 1]?.focus;
        const initial = { selectedService: base?.selectedService, selectedEndpoint: base?.selectedEndpoint };
        const guided = Object.keys(scopeOverride).length > 0;
        const focus = guided || !base ? initial : questionFocus(question, base.irPayload, previous ?? initial);
        const queryContext = base ? { ...base, ...focus } : undefined;
        const historyMessages = buildHistoryMessages(
            recentFocusHistory(turns, focus), toContextId(queryContext), health?.historyMaxMessages ?? 0
        );

        setError(null);
        setLoading(true);
        setLastFailedQuestion(null);
        setLastFailedScope({});

        setMessages((prev) => trimMessages([...prev, { role: "user", content: question, focus, historyScope }]));

        try {
            const overview = isGuidedOverview(question, queryContext);
            const projected = overview
                ? { ...queryContext, workflowEvidence: undefined }
                : queryContext?.workflowEvidence?.length
                ? { ...queryContext, workflowEvidence: selectWorkflowEvidence(
                    queryContext.workflowEvidence, question, queryContext.selectedService) }
                : queryContext;
            const response = await transport.send(projected, wire => sendChatbotQuery({
                question,
                context: wire,
                messages: overview ? [] : historyMessages
            }));
            const roundTripMs = performance.now() - started;

            if (!isRequestContextCurrent()) {
                return;
            }

            setMessages((prev) => {
                if (!isRequestContextCurrent()) return prev;
                return trimMessages([
                    ...prev,
                    {
                        role: "assistant",
                        focus,
                        historyScope,
                        content: response.answer,
                        response: { ...response, roundTripMs }
                    }
                ]);
            });
        } catch (requestError: any) {
            if (!isRequestContextCurrent()) {
                return;
            }

            const message = requestError?.message || "Failed to send query.";
            setError((previous) => isRequestContextCurrent() ? message : previous);
            setLastFailedQuestion((previous) => isRequestContextCurrent() ? question : previous);
            setLastFailedScope((previous) => isRequestContextCurrent() ? scopeOverride : previous);
            setMessages((prev) => {
                if (!isRequestContextCurrent()) return prev;
                return trimMessages([
                    ...prev,
                    {
                        role: "assistant",
                        focus,
                        historyScope,
                        content: `Unable to answer right now: ${message}`,
                        response: {
                            answer: `Unable to answer right now: ${message}`,
                            citations: [],
                            confidence: "LOW",
                            flags: ["model_unavailable"],
                            requestId: "n/a",
                            processingTimeMs: 0,
                            model: health?.model || "unknown",
                            provider: health?.provider || "unknown",
                            confidenceRationale: "Chatbot is currently unavailable.",
                            confidenceReasons: ["provider_unavailable"]
                        }
                    }
                ]);
            });
        } finally {
            setLoading((previous) => isRequestContextCurrent() ? false : previous);
        }
    }, [context, health?.model, health?.provider, health?.historyMaxMessages, messages, loading, transport]);

    const retryLastFailed = useCallback(async () => {
        if (!lastFailedQuestion || loading) {
            return;
        }
        await sendQuestion(lastFailedQuestion, lastFailedScope);
    }, [lastFailedQuestion, lastFailedScope, loading, sendQuestion]);

    /** Adds a UI-only pipeline message (suggestions or status). */
    const appendPipelineMessage = useCallback((message: ChatMessageModel) => {
        setMessages((prev) => trimMessages([...prev, message]));
    }, []);

    /** Updates the suggestion set with the given ID (or every set, for null) in the conversation. */
    const updatePipelineSuggestions = useCallback(
        (suggestionSetId: string | null, update: (state: PipelineSuggestionSetState) => PipelineSuggestionSetState) => {
            setMessages((prev) => {
                let changed = false;
                const next = prev.map((message) => {
                    if (message.kind !== "pipeline_suggestions" || !message.pipeline) return message;
                    if (suggestionSetId !== null && message.pipeline.suggestionSetId !== suggestionSetId) return message;
                    const updated = update(message.pipeline);
                    if (updated === message.pipeline) return message;
                    changed = true;
                    return { ...message, pipeline: updated };
                });
                return changed ? next : prev;
            });
        },
        []
    );

    const clearConversation = useCallback(() => {
        conversationRequestContextRef.current = { ...conversationRequestContextRef.current };
        setMessages([]);
        setLoading(false);
        setError(null);
        setLastFailedQuestion(null);
        setLastFailedScope({});
    }, []);

    return {
        messages,
        loading,
        error,
        health,
        healthLoading,
        healthError,
        refreshLoading,
        refreshResult,
        refreshError,
        localStaleContext,
        context,
        lastFailedScope,
        sendQuestion,
        retryLastFailed,
        clearConversation,
        appendPipelineMessage,
        updatePipelineSuggestions,
        refreshHealth,
        refreshContext,
        canRetry: Boolean(lastFailedQuestion) && !loading
    };
};
