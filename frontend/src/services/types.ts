// IR request schema
export interface RepositoryInput {
  systemName: string;
  systemRepositories: {
    repoBranchPair: {
      repositoryURL: string;
      branchName: string;
    };
    commitID?: string;
    language?: 'auto' | 'polyglot' | 'java' | 'javascript' | 'typescript' | 'python' | 'go' | 'csharp';
    componentKind?: 'backend' | 'frontend';
    componentName?: string;
  }[];
}

// Formal verification request schema
export interface VerificationInput {
    systemName: string;
    repos: VerifyRepo[];
    ir_id: string; 
}

export interface VerifyRepo {
    repoURL: string;
    branch: string;
    commitId: string;
}

export interface Suggestion {
    endpoint_name: string;
    id: string;
    current_role_mask: number;
    suggested_role_mask: number;
    description: string;
}

export interface VerificationResponse {
    status: "SAT" | "UNSAT" | "UNSUPPORTED" | "UNKNOWN";
    is_satisfiable: boolean | null;
    reason?: string;
    capability_status?: string;
    suggestions: Suggestion[];
    logs: string[];
    processing_time_seconds: number;
}

// Organization Import Types
export interface RepoData {
    url: string;
    branch: string;
    branches: string[]; 
    commitMap: Record<string, string>;
}

export interface OrgImportResponse {
    proposedSystemName: string;
    relevantRepos: RepoData[];
    suggestedRepos: RepoData[];
}

// Chatbot API schema
export interface ChatbotContext {
    systemName?: string;
    irId?: string;
    indexId?: string;
    runId?: string;
    commitId?: string;
    selectedService?: string;
    selectedEndpoint?: string;
    // Bounded, deterministic summaries from completed analysis cards; 
    // raw card objects are not forwarded. 
    workflowEvidence?: ChatbotWorkflowEvidence[];
    // Raw IR JSON already held by the frontend for the active canvas node (generated,
    // DB-loaded, or locally uploaded). Lets the chatbot answer from IRs that were never
    // persisted to the backend, without the chatbot service having to fetch them.
    irPayload?: unknown;
    irCacheToken?: string;
}

export interface ChatbotWorkflowEvidence {
    cardId: string;
    cardType: string;
    summary: string;
    partial?: boolean;
    serviceName?: string;
}

export interface ChatbotContextRefreshRequest {
    context?: ChatbotContext;
}

export interface ChatbotContextRefreshResponse {
    irCacheToken?: string;
    success: boolean;
    refreshedArtifactCountsByType: Record<string, number>;
    unavailableProviders: string[];
    refreshedAt: string;
    refreshVersion: string;
    message: string;
    staleContext: boolean;
}

export interface ChatbotMessage {
    role: string;
    content: string;
}

export interface ChatbotQueryRequest {
    question: string;
    context?: ChatbotContext;
    conversationId?: string;
    messages?: ChatbotMessage[];
}

export interface CitationItem {
    /** Reference in this answer, e.g. E7. The server may return a sparse set in citation order. */
    evidenceLabel?: string;
    artifactType: string;
    artifactId: string;
    artifactName: string;
    locationHint: string;
    version: string;
    summary: string;
    sourcePath?: string;
    sourceEndpoint?: string;
    serviceName?: string;
    entityName?: string;
    endpointPath?: string;
    commitId?: string;
    timestamp?: string;
}

export type ChatbotConfidence = "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT_EVIDENCE";
export type ChatbotFlag =
    | "partial"
    | "insufficient_evidence"
    | "stale_context"
    | "truncated_context"
    | "citation_validation_failed"
    | "model_unavailable";

export interface ChatbotResponse {
    /** Browser measurement including preparation, upload, cache recovery and response parsing. */
    roundTripMs?: number;
    irCacheToken?: string;
    answer: string;
    citations: CitationItem[];
    confidence: ChatbotConfidence;
    flags: ChatbotFlag[];
    requestId: string;
    processingTimeMs: number;
    model: string;
    provider: string;
    confidenceRationale?: string;
    confidenceReasons?: string[];
    traceMetadata?: Record<string, unknown>;
}

export type ChatbotHealthStatus = "healthy" | "degraded" | "unavailable";

export interface ChatbotHealthResponse {
    status: ChatbotHealthStatus;
    provider: string;
    model: string;
    baseUrl: string;
    historyMaxMessages: number;
    message: string;
    checkedAt: string;
    latencyMs: number | null;
}

// Pipeline intent selection (Issue #60, P60-M1-015). Wire types for
// POST /chatbot/pipeline/intents; the endpoint itself is P60-M1-005. The model's options are
// untrusted (`unknown[]`) until frontend parseIntentPlan validates them.
export type PipelineIntentOutcome = "OK" | "INVALID_MODEL_OUTPUT" | "UNSUPPORTED_GOAL" | "MODEL_UNAVAILABLE";

export interface PipelineIntentRequest {
    goal: string;
    suggestionSetId: string;
    attempt: number;
    /** The serialized capability catalog (buildPipelineCapabilityCatalog()). */
    catalog: unknown;
    catalogVersion: string;
    /** Frontend intent-plan contract limit; the backend includes it in the model prompt. */
    maxAnalysisPerOption: number;
    excludeCapabilitySets?: string[][];
    rejectionFeedback?: string[];
}

export interface PipelineIntentResponse {
    outcome: PipelineIntentOutcome;
    suggestionSetId: string;
    requestId: string;
    catalogVersion: string;
    options: unknown[];
    parseErrors: string[];
    unsupportedReason?: string | null;
    model: string;
    provider: string;
    processingTimeMs: number;
}

/**
 * Result of calling POST /chatbot/pipeline/intents (P60-M1-006). Expected failures are values,
 * never thrown, so the planner can decide whether to retry. `data` is the untrusted response body;
 * only the frontend intent parser may interpret its options.
 */
export type PipelineIntentsCallResult =
    | { kind: "response"; status: number; data: unknown }
    | { kind: "model_unavailable"; status: 503; data: unknown }
    | { kind: "request_invalid"; status: 400 }
    | { kind: "http_error"; status: number }
    | { kind: "network_error" }
    | { kind: "timeout" }
    | { kind: "cancelled" };

// Session Management Types
export interface SessionSummary {
    id: string;
    name: string;
    updated_at: string;
}

export interface SessionPageResponse {
    sessions: SessionSummary[];
    currentPage: number;
    totalPages: number;
    totalElements: number;
}

// Single-repo metadata fetched from the repomanager service
export interface RepoMetadata {
    name: string;
    repoUrl: string;
    defaultBranch: string;
    latestCommit: string;
    branches: string[];
    commitMap: Record<string, string>;
}

// Paginated commit history for a branch
export interface CommitInfo {
    sha: string;
    message: string;
    author: string;
    date: string;
}

export interface CommitPageResponse {
    commits: CommitInfo[];
    page: number;
    perPage: number;
    hasMore: boolean;
}

// Change Impact
export interface ChangeImpactInsight {
    metrics: {
        added: number;
        modified: number;
        deleted: number;
    };
    affectedServices: string[];
    riskFactors: Record<string, string[]>;
    criticalImpacts: Array<{
        source: string;
        target: string;
        status: string;
        riskScore: number;
    }>;
}

// User Feedback
export interface UserFeedback {
    rating : number,
    comments: string
}
