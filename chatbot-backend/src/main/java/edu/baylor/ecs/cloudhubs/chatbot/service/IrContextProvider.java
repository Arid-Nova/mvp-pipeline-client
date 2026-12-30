package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotContext;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceQueryContext;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceRetrievalResult;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceScope;
import edu.baylor.ecs.cloudhubs.chatbot.model.MissingEvidence;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.HybridRetriever;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.WorkflowQuestion;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Inline IRs can be registered once and referenced by a scoped token on later questions.
 * Requests with neither a token nor a usable inline IR keep the original HTTP lookup.
 * HTTP responses are never shared or cached under a caller-supplied system name.
 */
@Component
public class IrContextProvider implements EvidenceContextProvider {

    private static final Pattern PATH_TOKEN_PATTERN = Pattern.compile("/[a-zA-Z0-9_\\-/{}]+");
    private static final String[] ENDPOINT_METHOD_TOKENS = {"get ", "post ", "put ", "patch ", "delete "};

    private final BackendIrGateway backendIrGateway;
    private final HybridRetriever retriever;
    private final IrIndexCache cache;

    @Autowired
    public IrContextProvider(BackendIrGateway backendIrGateway, HybridRetriever retriever) {
        this(backendIrGateway, retriever, new IrIndexCache());
    }

    public IrContextProvider(BackendIrGateway backendIrGateway) {
        this(backendIrGateway, new HybridRetriever());
    }

    IrContextProvider(BackendIrGateway backendIrGateway, HybridRetriever retriever, IrIndexCache cache) {
        this.backendIrGateway = backendIrGateway;
        this.retriever = retriever;
        this.cache = cache;
    }

    @Override
    public String providerId() {
        return "ir-context";
    }

    @Override
    public boolean supports(EvidenceQueryContext context, String question) {
        if (context == null) {
            return false;
        }
        ChatbotContext chat = context.getChatbotContext();
        if (chat != null && (chat.getIrPayload() != null || chat.getIrCacheToken() != null)) {
            return true;
        }
        EvidenceScope scope = context.getScope();
        return scope != null && (
            hasValue(scope.getIrId())
                || hasValue(scope.getSystemName())
                || hasValue(scope.getIndexId())
                || hasValue(scope.getRunId())
        );
    }

    @Override
    public EvidenceRetrievalResult collectEvidence(EvidenceQueryContext context, String question) {
        EvidenceRetrievalResult result = new EvidenceRetrievalResult();
        EvidenceScope scope = context == null ? null : context.getScope();
        String irId = scope == null ? null : scope.getIrId();
        String systemName = scope == null ? null : scope.getSystemName();
        String irVersionLabel = hasValue(irId) ? irId : systemName;

        ChatbotContext chat = context == null ? null : context.getChatbotContext();
        if (chat != null) {
            chat.setIssuedIrCacheToken(null);
            chat.setIrCacheHit(false);
            if (chat.getIrCacheToken() != null) {
                if (chat.getIrPayload() != null) throw new IrCacheMissException();
                IrEvidenceIndex index = cache.resolve(chat.getIrCacheToken(), scope);
                chat.setIrCacheHit(true);
                return lookup(index, context, question);
            }
            JsonNode payload = chat.getIrPayload();
            if (payload != null && !payload.isNull()) {
                JsonNode inlinePayload = selectSnapshot(payload, scope);
                if (inlinePayload == null) return mismatchedSnapshot(context);
                IrEvidenceIndex index = new IrEvidenceIndex(inlinePayload, irVersionLabel);
                if (!index.isEmpty()) {
                    chat.setIssuedIrCacheToken(cache.register(scope, index));
                    return lookup(index, context, question);
                }
                if (IrOverview.requested(question, chat) || IrAntiPatterns.requested(question)
                        || IrServiceInventory.request(question, context.getConversationHistory()) != IrServiceInventory.Request.NONE) {
                    result.setMissingEvidence(List.of(new MissingEvidence(EvidenceArtifactType.IR,
                        "No named components were found in the supplied snapshot.", resolveSelector(context))));
                    return result;
                }
            }
        }

        if (!WorkflowQuestion.sources(question).isEmpty()) return result;

        // An explicit version is authoritative. Never relabel a newer system IR with a stale id.
        Optional<JsonNode> irRoot = Optional.empty();
        if (hasValue(irId)) {
            irRoot = backendIrGateway.fetchIrById(irId);
        } else if (hasValue(systemName)) {
            irRoot = backendIrGateway.fetchLatestIrForSystem(systemName);
        }

        if (irRoot.isEmpty()) {
            result.setMissingEvidence(List.of(new MissingEvidence(
                EvidenceArtifactType.IR,
                "No inline IR payload was supplied and backend IR service is unreachable or has no IR matching the active context.",
                resolveSelector(context)
            )));
            return result;
        }

        JsonNode snapshot = selectSnapshot(irRoot.get(), scope);
        if (snapshot == null) return mismatchedSnapshot(context);
        IrEvidenceIndex index = new IrEvidenceIndex(snapshot, irVersionLabel);
        if (index.isEmpty()) {
            result.setMissingEvidence(List.of(new MissingEvidence(
                EvidenceArtifactType.IR,
                "Backend returned an IR document with no recognizable microservice/controller/endpoint structure.",
                resolveSelector(context)
            )));
            return result;
        }

        return lookup(index, context, question);
    }

    private EvidenceRetrievalResult lookup(IrEvidenceIndex index, EvidenceQueryContext context, String question) {
        if (IrAntiPatterns.requested(question)) return index.antiPatterns(context, question);
        var inventory = IrServiceInventory.request(question, context.getConversationHistory());
        if (inventory != IrServiceInventory.Request.NONE) return index.inventory(inventory);
        if (IrOverview.requested(question, context.getChatbotContext())) return index.overview();
        EvidenceRetrievalResult result = new EvidenceRetrievalResult();
        index.resolveFocus(context, question);
        // Card questions still register or validate the IR, but do not render unrelated IR rows.
        if (!WorkflowQuestion.sources(question).isEmpty()) return result;
        List<String> entities = retriever.extractQueryEntities(question, context);
        boolean endpoints = needsEndpointDetail(context.getScope(), question)
            || entities.stream().anyMatch(entity -> entity.startsWith("/"));
        String selected = context.getScope() == null ? null : context.getScope().getServiceName();
        result.setEvidenceItems(index.lookup(question, entities, selected, endpoints,
            HybridRetriever.isMicroserviceCountQuestion(question), HybridRetriever.isDependencyQuestion(question),
            IrEvidenceMapper.DEFAULT_MAX_EVIDENCE_ITEMS));
        return result;
    }

    /**
     * Endpoint evidence is only worth generating when the question is actually about a specific
     * endpoint — see {@link IrEvidenceMapper#mapIrToEvidence(JsonNode, String, int, boolean)} for
     * why flooding broad questions with endpoint evidence backfires.
     */
    private boolean needsEndpointDetail(EvidenceScope scope, String question) {
        if (scope != null && hasValue(scope.getEndpointPath())) {
            return true;
        }
        if (question == null || question.isBlank()) {
            return false;
        }
        String normalized = question.toLowerCase(Locale.ROOT);
        if (normalized.contains("endpoint") || normalized.contains("route") || normalized.contains("url")) {
            return true;
        }
        for (String methodToken : ENDPOINT_METHOD_TOKENS) {
            if (normalized.contains(methodToken)) {
                return true;
            }
        }
        return PATH_TOKEN_PATTERN.matcher(question).find();
    }

    /** A local upload may be a single object or an array exported by the IR API. */
    private JsonNode selectSnapshot(JsonNode payload, EvidenceScope scope) {
        if (payload.isObject()) return matchesSnapshot(payload, scope, false) ? payload : null;
        if (!payload.isArray()) return null;
        JsonNode found = null;
        for (JsonNode candidate : payload) {
            if (!candidate.isObject() || !matchesSnapshot(candidate, scope, payload.size() > 1)) continue;
            if (found != null) return null; // Never guess between multiple revisions.
            found = candidate;
        }
        return found;
    }

    private boolean matchesSnapshot(JsonNode candidate, EvidenceScope scope, boolean requireMatch) {
        String id = candidate.path("id").asText(null);
        String commit = candidate.path("commitID").asText(candidate.path("commitId").asText(null));
        String expectedId = scope == null ? null : scope.getIrId();
        String expectedCommit = scope == null ? null : scope.getCommitId();
        boolean compareId = hasValue(expectedId) && hasValue(id);
        boolean compareCommit = hasValue(expectedCommit) && hasValue(commit);
        if (compareId && !expectedId.equals(id)) return false;
        if (compareCommit && !expectedCommit.equals(commit)) return false;
        if (requireMatch && hasValue(expectedId)) return compareId;
        return !requireMatch || compareCommit;
    }

    private EvidenceRetrievalResult mismatchedSnapshot(EvidenceQueryContext context) {
        EvidenceRetrievalResult result = new EvidenceRetrievalResult();
        result.setMissingEvidence(List.of(new MissingEvidence(EvidenceArtifactType.IR,
            "The supplied IR does not identify a unique snapshot matching the active version.",
            resolveSelector(context))));
        return result;
    }

    private String resolveSelector(EvidenceQueryContext context) {
        if (context == null || context.getScope() == null) {
            return "irId|systemName";
        }
        if (hasValue(context.getScope().getIrId())) {
            return context.getScope().getIrId();
        }
        if (hasValue(context.getScope().getSystemName())) {
            return context.getScope().getSystemName();
        }
        if (hasValue(context.getScope().getIndexId())) {
            return context.getScope().getIndexId();
        }
        if (hasValue(context.getScope().getRunId())) {
            return context.getScope().getRunId();
        }
        return "irId|systemName";
    }

    private boolean hasValue(String value) {
        return value != null && !value.isBlank();
    }
}
