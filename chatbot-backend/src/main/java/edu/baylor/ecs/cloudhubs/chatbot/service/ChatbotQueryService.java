package edu.baylor.ecs.cloudhubs.chatbot.service;

import edu.baylor.ecs.cloudhubs.chatbot.model.*;
import edu.baylor.ecs.cloudhubs.chatbot.prompt.PromptAssemblyService;
import edu.baylor.ecs.cloudhubs.chatbot.prompt.model.PromptAssemblyMetadata;
import edu.baylor.ecs.cloudhubs.chatbot.prompt.model.PromptAssemblyResult;
import edu.baylor.ecs.cloudhubs.chatbot.prompt.model.PromptEvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.quality.ConfidenceService;
import edu.baylor.ecs.cloudhubs.chatbot.quality.model.ConfidenceAssessment;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.ContextBudgeter;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.HybridRetriever;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.PromptTokenBudgeter;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.ContextBudgetResult;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.HybridRetrievalResult;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.QuestionIntent;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.RetrievalStrategy;
import edu.baylor.ecs.cloudhubs.chatbot.runtime.LocalLlmClient;
import edu.baylor.ecs.cloudhubs.chatbot.runtime.LocalLlmException;
import edu.baylor.ecs.cloudhubs.chatbot.runtime.model.LocalLlmResult;
import edu.baylor.ecs.cloudhubs.chatbot.util.StringUtils;
import edu.baylor.ecs.cloudhubs.chatbot.ChatbotConfig;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

@Service
public class ChatbotQueryService {
    private static final Logger log = LoggerFactory.getLogger(ChatbotQueryService.class);

    private final ChatbotConfig chatbotConfig;
    private final ChatContextService chatContextService;
    private final EvidenceGuardrailService evidenceGuardrailService;
    private final PromptAssemblyService promptAssemblyService;
    private final HybridRetriever hybridRetriever;
    private final ContextBudgeter contextBudgeter;
    private final ConfidenceService confidenceService;
    private final LocalLlmClient localLlmClient;
    private final PromptTokenBudgeter promptTokenBudgeter = new PromptTokenBudgeter();

    public ChatbotQueryService(
        ChatbotConfig chatbotConfig,
        ChatContextService chatContextService,
        EvidenceGuardrailService evidenceGuardrailService,
        PromptAssemblyService promptAssemblyService,
        HybridRetriever hybridRetriever,
        ContextBudgeter contextBudgeter,
        ConfidenceService confidenceService,
        LocalLlmClient localLlmClient
    ) {
        this.chatbotConfig = chatbotConfig;
        this.chatContextService = chatContextService;
        this.evidenceGuardrailService = evidenceGuardrailService;
        this.promptAssemblyService = promptAssemblyService;
        this.hybridRetriever = hybridRetriever;
        this.contextBudgeter = contextBudgeter;
        this.confidenceService = confidenceService;
        this.localLlmClient = localLlmClient;
    }

    public ChatbotResponse query(ChatbotQueryRequest request) {
        return query(request, generateRequestId());
    }

    private static final java.util.regex.Pattern ROUTE_OWNER = java.util.regex.Pattern.compile(
        "(?i)^(?:which (?:micro)?service (?:owns|handles|exposes|implements)|who (?:owns|handles|implements))\\s+"
        + "(GET|POST|PUT|PATCH|DELETE)\\s+(" + HybridRetriever.ROUTE + ")\\s*[?.!]*$");

    public ChatbotResponse query(ChatbotQueryRequest request, String requestId) {
        long start = System.nanoTime();
        ChatbotResponse response = baseResponse(requestId);
        List<ChatbotMessage> history = request.getMessages() == null ? List.of() : request.getMessages();
        int skipped = Math.max(0, history.size() - chatbotConfig.getHistoryMaxMessages());
        if (skipped > 0) {
            request = new ChatbotQueryRequest(request.getQuestion(), request.getContext(),
                request.getConversationId(), history.subList(skipped, history.size()));
        }

        EvidenceQueryContext queryContext = chatContextService.toQueryContext(request);
        EvidenceRetrievalResult seed = chatContextService.retrieveEvidence(request, queryContext);
        ChatbotContext context = request.getContext();
        if (context != null) response.setIrCacheToken(context.getIssuedIrCacheToken());
        request = withEffectiveFocus(request, queryContext);
        long collected = System.nanoTime();
        IrOverview overview = seed instanceof IrOverview summary ? summary : null;
        IrServiceInventory inventory = seed instanceof IrServiceInventory snapshot ? snapshot : null;
        IrAntiPatterns findings = seed instanceof IrAntiPatterns patterns ? patterns : null;
        boolean indexedAnswer = overview != null || inventory != null || findings != null;
        HybridRetrievalResult retrieval = !indexedAnswer
            ? hybridRetriever.retrieve(request.getQuestion(), queryContext,
                seed.getEvidenceItems(), seed.getMissingEvidence())
            : new HybridRetrievalResult(QuestionIntent.ARCHITECTURE_TOPOLOGY, RetrievalStrategy.STRUCTURED, List.of(),
                seed.getEvidenceItems(), seed.getEvidenceItems().size(), List.of());
        List<EvidenceItem> ranked = retrieval.getRankedEvidence();
        // Direct answers use the full index and never compete for model context.
        boolean count = HybridRetriever.isMicroserviceCountQuestion(request.getQuestion());
        List<String> services = count ? uniqueMicroserviceNames(ranked) : List.of();
        boolean owner = ROUTE_OWNER.matcher(request.getQuestion().trim()).matches() && ranked.size() == 1
            && ranked.get(0).getArtifactType() == EvidenceArtifactType.ENDPOINT
            && "ir-context-direct".equals(ranked.get(0).getConfidenceSource()) && hasValue(ranked.get(0).getServiceName());
        boolean direct = indexedAnswer || !services.isEmpty() || owner;
        int itemLimit = chatbotConfig.getContextBudgetMaxEvidenceItems();
        int charLimit = chatbotConfig.getContextBudgetMaxEvidenceChars();
        ContextBudgetResult budget = direct
            ? new ContextBudgetResult(ranked, ranked.size(), ranked.size(), false, Map.of(), itemLimit, charLimit)
            : contextBudgeter.budget(ranked, retrieval.getMatchedEntities(), retrieval.getIntent(), itemLimit, charLimit);
        long rankedAt = System.nanoTime();

        PromptFitResult fit = null;
        LocalLlmResult generated = null;
        long inferenceMs = 0;
        long promptMs = 0;
        List<EvidenceItem> evidence = budget.getRetainedEvidence();
        if (inventory != null || findings != null) {
            if (findings != null) {
                response.setAnswer(findings.answer());
                if (!findings.hasFindings()) addFlagIfMissing(response, ChatbotFlag.INSUFFICIENT_EVIDENCE);
                if (findings.partial()) addFlagIfMissing(response, ChatbotFlag.PARTIAL);
            } else {
                response.setAnswer(inventory.answer());
                if (!inventory.complete()) addFlagIfMissing(response, ChatbotFlag.PARTIAL);
            }
            // Each of these lookups builds one aggregate source. Never parse indexed names
            // as model-produced citation markers.
            response.setCitations(EvidenceCitationMapper.toCitations(evidence));
            response.getCitations().get(0).setEvidenceLabel("E1");
        } else if (overview != null) {
            response.setAnswer(overview.answer());
            if (overview.partial() || !overview.hasLinks()) addFlagIfMissing(response, ChatbotFlag.PARTIAL);
            response = evidenceGuardrailService.enforcePostGeneration(request.getQuestion(), retrieval.getIntent(),
                evidence, response, chatbotConfig.isStrictEvidenceOnly());
        } else if (!services.isEmpty()) {
            // A whole-system count is independent of the model's budget and any selected service.
            evidence = ranked;
            response.setCitations(EvidenceCitationMapper.toCitations(ranked.stream().limit(ChatbotResponse.MAX_CITATIONS).toList()));
            response.setAnswer("The system has " + services.size() + " microservices in the active IR evidence: "
                + String.join(", ", services) + ".");
        } else if (owner) {
            evidence = ranked;
            EvidenceItem route = ranked.get(0);
            response.setCitations(EvidenceCitationMapper.toCitations(evidence));
            response.getCitations().get(0).setEvidenceLabel("E1");
            response.setAnswer(route.getServiceName() + " implements " + route.getHttpMethod() + " "
                + route.getEndpointPath() + " in the active IR [E1].");
        } else {
            boolean coverageLost = budget.isTruncated() && requiresFullSet(retrieval);
            fit = fitPrompt(request, evidence, coverageLost);
            promptMs = elapsedMs(rankedAt, System.nanoTime());
            evidence = fit.evidenceItems();
            if (coverageLost || fit.evidenceRemoved() > 0 || !fit.fits()) {
                addFlagIfMissing(response, ChatbotFlag.PARTIAL);
                addFlagIfMissing(response, ChatbotFlag.TRUNCATED_CONTEXT);
            }
            if (!fit.fits()) {
                response.setAnswer("The question and required context exceed the model input budget. Narrow the question or select a service.");
                response.setConfidence(ChatbotConfidence.LOW);
                response.setConfidenceRationale("The question exceeds the configured model input budget.");
                response.setConfidenceReasons(List.of("prompt_exceeds_context_budget"));
            } else {
                response = evidenceGuardrailService.enforcePreGeneration(request.getQuestion(), retrieval.getIntent(),
                    evidence, retrieval.getMissingEvidence(), response, chatbotConfig.isStrictEvidenceOnly());
                if (!response.getFlags().contains(ChatbotFlag.INSUFFICIENT_EVIDENCE)) {
                    long startedLlm = System.nanoTime();
                    generated = localLlmClient.generate(fit.assembled().toChatbotPrompt(chatbotConfig.getContextTokens()), chatbotConfig);
                    inferenceMs = elapsedMs(startedLlm, System.nanoTime());
                    response.setAnswer(withoutHistoryFields(generated.getText()));
                    if (hasValue(generated.getModel())) response.setModel(generated.getModel());
                    if (hasValue(generated.getProvider())) response.setProvider(generated.getProvider());
                    response = evidenceGuardrailService.enforcePostGeneration(request.getQuestion(), retrieval.getIntent(),
                        evidence, response, chatbotConfig.isStrictEvidenceOnly());
                }
            }
        }
        if (fit == null || fit.fits()) applyEvidenceDerivedConfidence(response, retrieval, evidence,
            owner || indexedAnswer);
        if (inventory != null && inventory.rechecked()) {
            List<String> reasons = new ArrayList<>(response.getConfidenceReasons());
            reasons.add("inventory_rechecked");
            response.setConfidenceReasons(reasons);
        }
        long total = elapsedMs(start, System.nanoTime());
        response.setProcessingTimeMs(total);
        var trace = new java.util.LinkedHashMap<>(buildTraceMetadata(
            requestId, retrieval, budget, response.getCitations().size(), fit));
        trace.put("qaRevision", ChatbotHealthResponse.QA_REVISION);
        trace.put("answerMode", inventory != null ? (inventory.countOnly() ? "SERVICE_COUNT" : "SERVICE_LIST")
            : findings != null ? "IR_ANTI_PATTERNS" : overview != null ? "IR_OVERVIEW" : owner ? "ROUTE_OWNER"
            : !services.isEmpty() ? "SERVICE_COUNT" : generated != null ? "GENERATED" : "ABSTAINED");
        if (overview != null) trace.put("overview", overview.coverage());
        if (inventory != null) trace.put("inventory", inventory.coverage());
        if (findings != null) trace.put("antiPatterns", findings.coverage());
        trace.put("irCacheHit", context != null && context.isIrCacheHit());
        trace.put("modelInvoked", generated != null);
        trace.put("evidenceInPrompt", generated == null ? 0 : evidence.size());
        trace.put("historyExcludedByConfig", skipped);
        trace.put("timingsMs", Map.of("collection", elapsedMs(start, collected),
            "rankingAndBudget", elapsedMs(collected, rankedAt), "prompt", promptMs,
            "provider", inferenceMs, "total", total));
        if (generated != null && generated.getMetrics() != null) trace.put("providerMetrics", generated.getMetrics());
        response.setTraceMetadata(trace);
        log.info("chatbot.query.completed requestId={} intent={} cacheHit={} modelInvoked={} evidenceInPrompt={} timingsMs={} flags={}",
            requestId, retrieval.getIntent(), trace.get("irCacheHit"), generated != null, trace.get("evidenceInPrompt"),
            trace.get("timingsMs"), response.getFlags());
        return response;
    }

    private long elapsedMs(long start, long end) {
        return (end - start) / 1_000_000L;
    }

    // The selected service is a conversational default. A newer explicit subject in the
    // same snapshot must also replace it in the prompt and leave the caller's context intact.
    private ChatbotQueryRequest withEffectiveFocus(ChatbotQueryRequest request, EvidenceQueryContext query) {
        ChatbotContext c = request.getContext();
        EvidenceScope focus = query.getScope();
        if (c == null || focus == null || (java.util.Objects.equals(c.getSelectedService(), focus.getServiceName())
            && java.util.Objects.equals(c.getSelectedEndpoint(), focus.getEndpointPath()))) return request;
        var effective = new ChatbotContext(c.getSystemName(), c.getIrId(), c.getIndexId(), c.getRunId(),
            c.getCommitId(), focus.getServiceName(), focus.getEndpointPath(), c.getExpandedScope());
        return new ChatbotQueryRequest(request.getQuestion(), effective, request.getConversationId(),
            query.getConversationHistory());
    }

    private boolean requiresFullSet(HybridRetrievalResult result) {
        return switch (result.getIntent()) {
            case ARCHITECTURE_TOPOLOGY, DEPENDENCY, WORKFLOW_RESULT, ENDPOINT_LOOKUP -> true;
            default -> result.getMatchedEntities().size() > 1;
        };
    }

    public ChatbotResponse unavailableResponse(ChatbotQueryRequest request, LocalLlmException ex, String requestId) {
        ChatbotResponse response = baseResponse(requestId);
        response.setAnswer("Local model runtime is unavailable. " + ex.getMessage());
        response.setConfidence(ChatbotConfidence.LOW);
        response.setFlags(List.of(ChatbotFlag.MODEL_UNAVAILABLE));
        response.setConfidenceRationale("Model provider is unavailable for this request.");
        response.setConfidenceReasons(List.of("provider_unavailable"));
        response.setCitations(List.of());
        return response;
    }

    public String generateRequestId() {
        return "req-" + UUID.randomUUID();
    }

    private ChatbotResponse baseResponse(String requestId) {
        ChatbotResponse response = new ChatbotResponse();
        response.setRequestId(requestId);
        response.setModel(chatbotConfig.getModel());
        response.setProvider(chatbotConfig.getProvider().name());
        response.setCitations(List.of());
        response.setFlags(List.of());
        return response;
    }

    private List<PromptEvidenceItem> toPromptEvidence(List<EvidenceItem> evidenceItems) {
        if (evidenceItems == null || evidenceItems.isEmpty()) {
            return List.of();
        }
        List<PromptEvidenceItem> promptItems = new ArrayList<>(evidenceItems.size());
        for (int i = 0; i < evidenceItems.size(); i++) {
            EvidenceItem item = evidenceItems.get(i);
            // The model is asked to cite this positional label (e.g. [E1]), not the raw
            // artifactId: real artifact IDs are long and punctuation-heavy, which local models
            // reliably fail to reproduce verbatim, so EvidenceGuardrailService validates
            // citations against these same positional labels rather than artifactId strings.
            PromptEvidenceItem promptItem = new PromptEvidenceItem(
                StringUtils.evidenceLabel(i),
                item.getArtifactTypeValue(),
                item.getArtifactId(),
                item.getArtifactVersion(),
                item.getLocationHint(),
                item.getEntityName(),
                item.getServiceName(),
                item.getEndpointPath(),
                item.getContent()
            );
            promptItem.setAntiPatternMarkers(extractAntiPatternMarkers(item));
            promptItems.add(promptItem);
        }
        return promptItems;
    }

    // The browser's history fields are for entity resolution only. Keep the actual conversation
    // in the prompt and discard any echoed metadata before validating the model's citations.
    private static final Pattern HISTORY_PREFIX = Pattern.compile("(?i)^\\s*PREV_(?:USER_QUESTION|ANSWER_SUMMARY)\\s*:\\s*");
    private static final Pattern HISTORY_FIELD = Pattern.compile(
        "(?i)[*`_]{0,2}(?:PREV_USER_QUESTION|PREV_ANSWER_SUMMARY|CITED_ENTITIES|ACTIVE_CONTEXT_ID)");

    private static String withoutHistoryFields(String text) {
        if (text == null) return "";
        var field = HISTORY_FIELD.matcher(text);
        return field.find() ? text.substring(0, field.start()).stripTrailing() : text;
    }

    private static List<ChatbotMessage> modelHistory(List<ChatbotMessage> messages) {
        if (messages == null) return List.of();
        List<ChatbotMessage> clean = new ArrayList<>();
        for (ChatbotMessage message : messages) {
            if (message == null || message.getContent() == null) continue;
            String content = withoutHistoryFields(HISTORY_PREFIX.matcher(message.getContent()).replaceFirst(""));
            if (!content.isBlank()) clean.add(new ChatbotMessage(message.getRole(), content));
        }
        return clean;
    }

    private PromptFitResult fitPrompt(ChatbotQueryRequest request, List<EvidenceItem> candidates, boolean coverageLost) {
        List<ChatbotMessage> history = modelHistory(request.getMessages());
        int originalHistory = history.size();
        int capacity = promptTokenBudgeter.availableInputTokens(chatbotConfig);
        List<PromptEvidenceItem> records = toPromptEvidence(candidates);

        // Try the ordinary request once. On overflow maximize the ranked evidence prefix
        // first, then restore the longest suffix of recent history that still fits.
        PromptFitResult full = render(request, candidates, records, history, originalHistory, capacity, coverageLost);
        if (full.fits()) return full;
        PromptFitResult best = history.isEmpty() ? full
            : render(request, candidates, records, List.of(), originalHistory, capacity, coverageLost);

        if (!best.fits()) {
            // Every reduced trial includes the truncation notice in the measured prompt.
            best = render(request, candidates, List.of(), List.of(), originalHistory, capacity,
                coverageLost || !records.isEmpty());
            int low = 1;
            int high = records.size() - 1;
            while (low <= high) {
                int size = (low + high) >>> 1;
                PromptFitResult trial = render(request, candidates, records.subList(0, size), List.of(),
                    originalHistory, capacity, true);
                if (trial.fits()) {
                    best = trial;
                    low = size + 1;
                } else high = size - 1;
            }
        }
        if (!best.fits() || best.evidenceItems().isEmpty()) return best;
        List<PromptEvidenceItem> retained = records.subList(0, best.evidenceItems().size());
        int low = 1;
        int high = originalHistory;
        while (low <= high) {
            int count = (low + high) >>> 1;
            PromptFitResult trial = render(request, candidates, retained,
                history.subList(originalHistory - count, originalHistory), originalHistory, capacity,
                coverageLost || retained.size() < records.size());
            if (trial.fits()) {
                best = trial;
                low = count + 1;
            } else high = count - 1;
        }
        return best;
    }

    private PromptFitResult render(ChatbotQueryRequest request, List<EvidenceItem> candidates,
        List<PromptEvidenceItem> records, List<ChatbotMessage> history, int originalHistory,
        int capacity, boolean truncated) {
        PromptAssemblyResult assembled = promptAssemblyService.assemble(request.getQuestion(), request.getContext(),
            records, history, new PromptAssemblyMetadata(truncated, false));
        int estimate = promptTokenBudgeter.estimateInputTokens(assembled.toChatbotPrompt(chatbotConfig.getContextTokens()),
            chatbotConfig.getPromptBytesPerToken());
        return new PromptFitResult(candidates.subList(0, records.size()), assembled, estimate, capacity,
            candidates.size() - records.size(), originalHistory - history.size(), estimate <= capacity);
    }

    private String extractAntiPatternMarkers(EvidenceItem item) {
        if (item == null || item.getStructuredPayload() == null) {
            return null;
        }
        var payload = item.getStructuredPayload();
        List<String> markers = new ArrayList<>();
        if (payload.has("antiPattern") && payload.path("antiPattern").isTextual()) {
            markers.add(payload.path("antiPattern").asText());
        }
        if (payload.has("antiPatterns") && payload.path("antiPatterns").isArray()) {
            payload.path("antiPatterns").forEach(node -> {
                if (node.isTextual()) {
                    markers.add(node.asText());
                }
            });
        }
        if (markers.isEmpty()) {
            return null;
        }
        return markers.stream().distinct().collect(Collectors.joining(", "));
    }

    private boolean hasValue(String value) {
        return value != null && !value.isBlank();
    }

    private void applyEvidenceDerivedConfidence(ChatbotResponse response, HybridRetrievalResult retrieval, List<EvidenceItem> evidenceItems, boolean directLookup) {
        ConfidenceAssessment assessment = confidenceService.assess(
            retrieval.getIntent(),
            evidenceItems,
            response.getCitations(),
            response.getFlags(),
            retrieval.getMatchedEntities(),
            retrieval.getMissingEvidence(), directLookup
        );
        response.setConfidence(assessment.getConfidence());
        response.setConfidenceRationale(assessment.getRationale());
        response.setConfidenceReasons(assessment.getReasons());
    }

    private void addFlagIfMissing(ChatbotResponse response, ChatbotFlag flag) {
        List<ChatbotFlag> flags = response.getFlags() == null ? new java.util.ArrayList<>() : new java.util.ArrayList<>(response.getFlags());
        if (!flags.contains(flag)) {
            flags.add(flag);
            response.setFlags(flags);
        }
    }

    private List<String> uniqueMicroserviceNames(List<EvidenceItem> evidenceItems) {
        if (evidenceItems == null || evidenceItems.isEmpty()) {
            return List.of();
        }
        LinkedHashSet<String> names = new LinkedHashSet<>();
        for (EvidenceItem item : evidenceItems) {
            if (item == null) {
                continue;
            }
            String entityType = item.getEntityType();
            if (!"MICROSERVICE".equalsIgnoreCase(entityType)
                && item.getArtifactType() != EvidenceArtifactType.SERVICE) {
                continue;
            }
            if (hasValue(item.getServiceName())) {
                names.add(item.getServiceName().trim());
            } else if (hasValue(item.getEntityName())) {
                names.add(item.getEntityName().trim());
            }
        }
        return names.stream().sorted().toList();
    }

    private Map<String, Object> buildTraceMetadata(
        String requestId,
        HybridRetrievalResult retrieval,
        ContextBudgetResult budgetResult,
        int citationsCount,
        PromptFitResult promptFit
    ) {
        Map<String, Object> promptBudget = promptFit == null
            ? Map.of("measured", false)
            : Map.of(
                "measured", true,
                "estimatedInputTokens", promptFit.estimatedInputTokens(),
                "inputTokenBudget", promptFit.inputTokenBudget(),
                "evidenceRemovedToFit", promptFit.evidenceRemoved(),
                "historyMessagesRemovedToFit", promptFit.historyRemoved(),
                "fits", promptFit.fits()
            );
        return Map.of(
            "requestId", requestId,
            "retrieval", Map.of(
                "strategy", retrieval.getStrategy().name(),
                "intent", retrieval.getIntent().name(),
                "evidenceCount", retrieval.getEvidenceCount(),
                "matchedEntities", retrieval.getMatchedEntities(),
                "missingEvidence", retrieval.getMissingEvidence()
            ),
            "citationsCount", citationsCount,
            "contextBudget", Map.of(
                "originalEvidenceCount", budgetResult.getOriginalEvidenceCount(),
                "retainedEvidenceCount", budgetResult.getRetainedEvidenceCount(),
                "truncated", budgetResult.isTruncated(),
                "candidatePoolReduced", budgetResult.isTruncated(),
                "omittedArtifactTypeCounts", budgetResult.getOmittedArtifactTypeCounts(),
                "maxEvidenceItems", budgetResult.getMaxEvidenceItems(),
                "maxEvidenceChars", budgetResult.getMaxEvidenceChars()
            ),
            "promptBudget", promptBudget
        );
    }

    private record PromptFitResult(
        List<EvidenceItem> evidenceItems,
        PromptAssemblyResult assembled,
        int estimatedInputTokens,
        int inputTokenBudget,
        int evidenceRemoved,
        int historyRemoved,
        boolean fits
    ) {
    }

}
