package edu.baylor.ecs.cloudhubs.chatbot.retrieval;

import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotMessage;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceQueryContext;
import edu.baylor.ecs.cloudhubs.chatbot.model.MissingEvidence;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.HybridRetrievalResult;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.QuestionIntent;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.RetrievalStrategy;
import org.springframework.stereotype.Component;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

@Component
public class HybridRetriever {

    private static final Pattern SERVICE_PATTERN = Pattern.compile("\\b([a-zA-Z0-9_-]*service[a-zA-Z0-9_-]*)\\b", Pattern.CASE_INSENSITIVE);
    // Keep version dots and the IR's {?} route placeholder. Exclude terminal sentence punctuation.
    public static final String ROUTE = "/[a-zA-Z0-9_./{}?~%:-]*[a-zA-Z0-9_/}~%-]";
    private static final Pattern ENDPOINT_PATTERN = Pattern.compile("(" + ROUTE + ")");
    private static final Pattern METHOD_PATH_PATTERN = Pattern.compile("\\b(GET|POST|PUT|PATCH|DELETE)\\s+(" + ROUTE + ")", Pattern.CASE_INSENSITIVE);
    private static final Pattern DEPENDENCY_TERMS = Pattern.compile(
        "(?i)\\b(?:depend|depends|dependent|dependents|dependency|dependencies|upstream|downstream|transitive|call|calls|calling|caller|callers|called)\\b");
    private static final Pattern DIRECT_PAIR = Pattern.compile(
        "^(?:(?:does|do|can)\\s+)?([a-z0-9_.-]+)\\s+(?:calls?|depends?\\s+on)\\s+([a-z0-9_.-]+?)\\s*[?.!]*$");

    public static boolean isDependencyQuestion(String question) {
        return question != null && DEPENDENCY_TERMS.matcher(ENDPOINT_PATTERN.matcher(question).replaceAll(" ")).find();
    }

    private static final Pattern FOLLOW_UP_PRONOUN_PATTERN = Pattern.compile("\\b(it|its|that service|this service|that endpoint|that one|them|their)\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern AGGREGATE_MICROSERVICE_PATTERN = Pattern.compile(
        "\\b(how many|count|number of|list|show)\\s+(micro\\s*services?|microservices?|services?)\\b",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern SYSTEM_COUNT = Pattern.compile(
        "(?i)^(?:please\\s+)?(?:how many|count(?: the)?|(?:what is the )?number of)\\s+(?:micro\\s*)?services?"
        + "(?:\\s+are there|\\s+are)?(?:\\s+in (?:the |this |my |our |the active )?(?:system|architecture|application|ir|snapshot))?\\s*[?.!]*$");

    public static boolean isMicroserviceCountQuestion(String question) {
        return question != null && SYSTEM_COUNT.matcher(question.trim()).matches();
    }

    private static final List<String> RISK_TERMS = List.of(
        "risk", "smell", "anti-pattern", "antipattern", "bottleneck", "cycle", "coupled", "architecture issue"
    );
    private static final Set<String> GENERIC_ENTITY_TERMS = Set.of(
        "service", "services", "microservice", "microservices", "system", "architecture", "component", "components", "endpoint", "endpoints"
    );

    public HybridRetrievalResult retrieve(
        String question,
        EvidenceQueryContext context,
        List<EvidenceItem> evidenceItems,
        List<MissingEvidence> upstreamMissingEvidence
    ) {
        String safeQuestion = question == null ? "" : question.trim();
        List<EvidenceItem> safeEvidence = evidenceItems == null ? List.of() : evidenceItems;

        List<String> cardTypes = WorkflowQuestion.sources(safeQuestion);
        boolean count = isMicroserviceCountQuestion(safeQuestion);
        QuestionIntent intent = count ? QuestionIntent.ARCHITECTURE_TOPOLOGY
            : cardTypes.isEmpty() ? classify(safeQuestion) : QuestionIntent.WORKFLOW_RESULT;
        List<String> queryEntities = count ? List.of() : extractQueryEntities(safeQuestion, context);
        if (!cardTypes.isEmpty()) {
            // Apply this filter before either structured matching or the fallback scan.
            safeEvidence = safeEvidence.stream().filter(item -> WorkflowQuestion.matches(item, cardTypes))
                .filter(item -> WorkflowQuestion.matchesReference(item, safeQuestion)).toList();
        } else if (count) {
            safeEvidence = safeEvidence.stream().filter(item -> item.getArtifactType() == EvidenceArtifactType.SERVICE
                || "MICROSERVICE".equalsIgnoreCase(item.getEntityType())).toList();
        } else if (intent == QuestionIntent.ENDPOINT_LOOKUP && METHOD_PATH_PATTERN.matcher(safeQuestion).find()) {
            // A matching path on a different HTTP verb must never answer an exact route lookup.
            Matcher matcher = METHOD_PATH_PATTERN.matcher(safeQuestion);
            Set<String> routes = new HashSet<>();
            while (matcher.find()) routes.add(matcher.group(1).toUpperCase(Locale.ROOT) + " " + matcher.group(2));
            safeEvidence = safeEvidence.stream().filter(item -> item.getArtifactType() == EvidenceArtifactType.ENDPOINT
                && routes.contains(safe(item.getHttpMethod()).toUpperCase(Locale.ROOT) + " " + item.getEndpointPath())).toList();
        }

        if (intent == QuestionIntent.DEPENDENCY) {
            // The index can resolve bare service names (e.g. "api") that do not match SERVICE_PATTERN.
            if (queryEntities.isEmpty()) {
                queryEntities = safeEvidence.stream()
                    .filter(e -> e.getArtifactType() == EvidenceArtifactType.IR && "MICROSERVICE".equals(e.getEntityType()))
                    .map(EvidenceItem::getServiceName).filter(this::hasValue).distinct().toList();
            }
            safeEvidence = dependencyRows(safeQuestion, queryEntities, safeEvidence);
        }
        if (!count && intent == QuestionIntent.ARCHITECTURE_TOPOLOGY && queryEntities.isEmpty()) {
            safeEvidence = IrInventory.compact(safeEvidence);
        }
        // The active scope is already in the prompt header. It is not a second source for a fact.
        if (safeEvidence.stream().anyMatch(e -> e.getArtifactType() != EvidenceArtifactType.CONTEXT_METADATA)) {
            safeEvidence = safeEvidence.stream().filter(e -> !"active-context".equals(e.getLocationHint())).toList();
        }
        List<EvidenceItem> structured = structuredLookup(safeQuestion, queryEntities, safeEvidence);
        boolean strictLookup = requiresStrictEntityMatch(intent, queryEntities);
        RetrievalStrategy strategy = structured.isEmpty() ? RetrievalStrategy.TEXT_RANKED : RetrievalStrategy.STRUCTURED;
        List<EvidenceItem> selected;
        if (count) {
            selected = safeEvidence;
            strategy = RetrievalStrategy.STRUCTURED;
        } else if (!structured.isEmpty()) {
            selected = structured;
        } else if (strictLookup) {
            selected = List.of();
        } else {
            selected = rankTextFallback(safeQuestion, safeEvidence);
        }

        List<MissingEvidence> missing = new ArrayList<>();
        if (upstreamMissingEvidence != null) {
            for (MissingEvidence issue : upstreamMissingEvidence) {
                if (issue != null && issue.getArtifactType() == EvidenceArtifactType.GRAPH
                    && intent != QuestionIntent.DEPENDENCY && intent != QuestionIntent.ARCHITECTURE_TOPOLOGY) continue;
                missing.add(issue);
            }
        }

        if (!cardTypes.isEmpty() && selected.isEmpty()) {
            missing.add(new MissingEvidence(EvidenceArtifactType.CONTEXT_METADATA,
                "Missing matching completed workflow result.", String.join("|", cardTypes)));
        }
        if (selected.isEmpty() && !queryEntities.isEmpty()) {
            missing.add(new MissingEvidence(
                missingTypeForIntent(intent),
                "No evidence matched requested entity in active scope.",
                String.join(",", queryEntities)
            ));
        }

        if (intent == QuestionIntent.UNSUPPORTED_SPECULATIVE) {
            missing.add(new MissingEvidence(
                EvidenceArtifactType.UNKNOWN,
                "Question appears speculative or unsupported by architecture evidence retriever.",
                safeQuestion
            ));
        }

        HybridRetrievalResult result = new HybridRetrievalResult();
        result.setIntent(intent);
        result.setStrategy(selected.isEmpty() ? RetrievalStrategy.NONE : strategy);
        result.setMatchedEntities(queryEntities);
        result.setRankedEvidence(selected);
        result.setEvidenceCount(selected.size());
        result.setMissingEvidence(dedupeMissing(missing));
        return result;
    }

    private List<EvidenceItem> dependencyRows(String question, List<String> entities, List<EvidenceItem> rows) {
        String q = question.toLowerCase(Locale.ROOT);
        Matcher pair = DIRECT_PAIR.matcher(q);
        boolean explicitPair = pair.matches() && !Set.of("who", "what", "which", "it").contains(pair.group(1))
            && !Set.of("who", "what", "which", "it").contains(pair.group(2));
        String name = entities.size() == 1 ? entities.get(0) : "";
        String target = Pattern.quote(name.toLowerCase(Locale.ROOT));
        boolean incoming = !name.isBlank() && q.matches(".*\\b(?:depends? on|calls?|callers of|upstream of)\\s+"
            + target + "[?.!]*$");
        boolean outgoing = !name.isBlank() && (q.matches(".*\\b" + target + "\\s+(?:depends? on|calls?)[?.!]*$")
            || q.matches(".*\\b(?:dependencies of|dependencies for|downstream of)\\s+" + target + "[?.!]*$"));
        return rows.stream().filter(e -> e.getArtifactType() == EvidenceArtifactType.GRAPH
            || e.getArtifactType() == EvidenceArtifactType.DEPENDENCY)
            .filter(e -> {
                if (!"ir-static-dependency".equals(e.getConfidenceSource())) return true;
                // A single static hop cannot certify a transitive path or a specific runtime call.
                if (q.contains("transitive") || METHOD_PATH_PATTERN.matcher(question).find()) return false;
                if (explicitPair) return pair.group(1).equalsIgnoreCase(e.getServiceName())
                    && pair.group(2).equalsIgnoreCase(e.getEntityName());
                if (incoming) return name.equalsIgnoreCase(e.getEntityName());
                if (outgoing) return name.equalsIgnoreCase(e.getServiceName());
                return true;
            }).toList();
    }

    private QuestionIntent classify(String question) {
        String q = question == null ? "" : question.toLowerCase(Locale.ROOT);
        if (q.isBlank()) {
            return QuestionIntent.UNSUPPORTED_SPECULATIVE;
        }
        if (isDependencyQuestion(question)) return QuestionIntent.DEPENDENCY;
        if (METHOD_PATH_PATTERN.matcher(question).find()) return QuestionIntent.ENDPOINT_LOOKUP;
        if (q.contains("topology") || q.contains("system architecture") || q.contains("system design") || q.contains("component diagram")) {
            return QuestionIntent.ARCHITECTURE_TOPOLOGY;
        }
        if (AGGREGATE_MICROSERVICE_PATTERN.matcher(question == null ? "" : question).find()) {
            return QuestionIntent.ARCHITECTURE_TOPOLOGY;
        }
        if (q.contains("endpoint") || q.contains("url") || q.contains("route")) {
            return QuestionIntent.ENDPOINT_LOOKUP;
        }
        if (SERVICE_PATTERN.matcher(question).find() || q.contains("service")) {
            return QuestionIntent.SERVICE_LOOKUP;
        }
        if (q.contains("architecture") || q.contains("system") || q.contains("component") || q.contains("snapshot")) {
            return QuestionIntent.ARCHITECTURE_TOPOLOGY;
        }
        return QuestionIntent.UNSUPPORTED_SPECULATIVE;
    }

    public List<String> extractQueryEntities(String question, EvidenceQueryContext context) {
        Set<String> entities = new HashSet<>();
        if (context != null && context.getScope() != null) {
            addIfValue(entities, context.getScope().getServiceName());
            addIfValue(entities, context.getScope().getEndpointPath());
            addIfValue(entities, context.getScope().getEntityName());
        }

        Matcher serviceMatcher = SERVICE_PATTERN.matcher(ENDPOINT_PATTERN.matcher(question == null ? "" : question).replaceAll(" "));
        while (serviceMatcher.find()) {
            addEntityIfSpecific(entities, serviceMatcher.group(1));
        }

        Matcher endpointMatcher = ENDPOINT_PATTERN.matcher(question == null ? "" : question);
        while (endpointMatcher.find()) {
            addIfValue(entities, endpointMatcher.group(1));
        }

        Matcher methodPath = METHOD_PATH_PATTERN.matcher(question == null ? "" : question);
        while (methodPath.find()) {
            addIfValue(entities, methodPath.group(1).toUpperCase(Locale.ROOT) + " " + methodPath.group(2));
            addIfValue(entities, methodPath.group(2));
        }

        if (entities.isEmpty() && isFollowUpPronounQuestion(question)) {
            for (String entity : citedEntitiesFromHistory(context)) {
                addIfValue(entities, entity);
            }
            if (entities.isEmpty()) {
                for (String entity : previousQuestionEntitiesFromHistory(context)) {
                    addIfValue(entities, entity);
                }
            }
        }

        return entities.stream().sorted().toList();
    }

    public static boolean isFollowUpPronounQuestion(String question) {
        if (question == null || question.isBlank()) {
            return false;
        }
        return FOLLOW_UP_PRONOUN_PATTERN.matcher(question).find();
    }

    private List<String> citedEntitiesFromHistory(EvidenceQueryContext context) {
        if (context == null || context.getConversationHistory() == null) {
            return List.of();
        }
        Set<String> entities = new HashSet<>();
        for (int i = context.getConversationHistory().size() - 1; i >= 0; i--) {
            ChatbotMessage message = context.getConversationHistory().get(i);
            if (message == null || message.getContent() == null) {
                continue;
            }
            String content = message.getContent();
            String marker = "CITED_ENTITIES:";
            int idx = content.indexOf(marker);
            if (idx < 0) {
                continue;
            }
            String line = content.substring(idx + marker.length()).split("\\n")[0].trim();
            if (line.equalsIgnoreCase("none") || line.isBlank()) break;
            for (String token : line.split(",")) {
                if (token.trim().startsWith("ir:") || token.trim().startsWith("workflow:")) continue;
                addIfValue(entities, token);
            }
            break;
        }
        return entities.stream().toList();
    }

    private List<String> previousQuestionEntitiesFromHistory(EvidenceQueryContext context) {
        if (context == null || context.getConversationHistory() == null) {
            return List.of();
        }
        Set<String> entities = new HashSet<>();
        for (int i = context.getConversationHistory().size() - 1; i >= 0; i--) {
            ChatbotMessage message = context.getConversationHistory().get(i);
            if (message == null || message.getContent() == null) {
                continue;
            }
            String content = message.getContent();
            String marker = "PREV_USER_QUESTION:";
            int idx = content.indexOf(marker);
            if (idx < 0) {
                continue;
            }
            String line = content.substring(idx + marker.length()).split("\\n")[0].trim();
            Matcher serviceMatcher = SERVICE_PATTERN.matcher(line);
            while (serviceMatcher.find()) {
                addIfValue(entities, serviceMatcher.group(1));
            }
            Matcher endpointMatcher = ENDPOINT_PATTERN.matcher(line);
            while (endpointMatcher.find()) {
                addIfValue(entities, endpointMatcher.group(1));
            }
            break;
        }
        return entities.stream().toList();
    }

    private List<EvidenceItem> structuredLookup(String question, List<String> entities, List<EvidenceItem> evidenceItems) {
        if (entities.isEmpty() || evidenceItems.isEmpty()) {
            return List.of();
        }

        Set<String> normalizedEntities = new HashSet<>();
        for (String e : entities) {
            if (hasValue(e)) normalizedEntities.add(e.trim().toLowerCase(Locale.ROOT));
        }
        String qUpper = question == null ? "" : question.toUpperCase(Locale.ROOT);

        List<EvidenceItem> matches = new ArrayList<>();
        for (EvidenceItem item : evidenceItems) {
            if (matchesAnyEntity(item, normalizedEntities, qUpper)) {
                matches.add(item);
            }
        }

        return matches.stream()
            .distinct()
            .sorted(structuredComparator())
            .toList();
    }

    private boolean matchesAnyEntity(EvidenceItem item, Set<String> normalizedEntities, String qUpper) {
        if (hasValue(item.getServiceName())
            && normalizedEntities.contains(item.getServiceName().trim().toLowerCase(Locale.ROOT))) {
            return true;
        }
        if (hasValue(item.getEndpointPath())
            && normalizedEntities.contains(item.getEndpointPath().trim().toLowerCase(Locale.ROOT))) {
            return true;
        }
        if (hasValue(item.getHttpMethod()) && hasValue(item.getEndpointPath())) {
            String methodPath = item.getHttpMethod().toUpperCase(Locale.ROOT) + " " + item.getEndpointPath();
            if (normalizedEntities.contains(methodPath.toLowerCase(Locale.ROOT))
                || qUpper.contains(methodPath)) {
                return true;
            }
        }
        if (hasValue(item.getEntityName())
            && normalizedEntities.contains(item.getEntityName().trim().toLowerCase(Locale.ROOT))) {
            return true;
        }
        if (hasValue(item.getArtifactName())
            && normalizedEntities.contains(item.getArtifactName().trim().toLowerCase(Locale.ROOT))) {
            return true;
        }
        if ("WORKFLOW_CARD".equalsIgnoreCase(safe(item.getEntityType()))) {
            String content = safe(item.getContentText());
            for (String entity : normalizedEntities) {
                if (Pattern.compile("(?<![a-zA-Z0-9])" + Pattern.quote(entity) + "(?![a-zA-Z0-9])", Pattern.CASE_INSENSITIVE)
                    .matcher(content).find()) {
                    return true;
                }
            }
        }
        return false;
    }

    private List<EvidenceItem> rankTextFallback(String question, List<EvidenceItem> evidenceItems) {
        if (evidenceItems.isEmpty()) {
            return List.of();
        }

        List<String> qTokens = tokens(question);
        boolean riskQuestion = isRiskOrAntiPatternQuestion(question);
        Map<EvidenceItem, Double> scores = new HashMap<>();
        for (EvidenceItem item : evidenceItems) {
            double score = tokenOverlapScore(qTokens, item)
                + entityOverlapScore(qTokens, item)
                + artifactPriorityScore(item)
                + recencyScore(item)
                + antiPatternBoost(item, riskQuestion);
            scores.put(item, score);
        }

        return evidenceItems.stream()
            .sorted(Comparator
                .comparingDouble((EvidenceItem item) -> scores.getOrDefault(item, 0.0)).reversed()
                .thenComparing((EvidenceItem item) -> artifactRank(item), Comparator.reverseOrder())
                .thenComparing(item -> safe(item.getArtifactId()))
                .thenComparing(item -> safe(item.getLocationHint())))
            .collect(Collectors.toList());
    }

    private Comparator<EvidenceItem> structuredComparator() {
        return Comparator
            .comparing(this::artifactRank)
            .reversed()
            .thenComparing((EvidenceItem item) -> safe(item.getServiceName()), String.CASE_INSENSITIVE_ORDER)
            .thenComparing((EvidenceItem item) -> safe(item.getEndpointPath()), String.CASE_INSENSITIVE_ORDER)
            .thenComparing(item -> safe(item.getArtifactId()));
    }

    private double tokenOverlapScore(List<String> qTokens, EvidenceItem item) {
        if (qTokens.isEmpty()) {
            return 0;
        }
        Set<String> textTokens = new HashSet<>(tokens(joinText(item)));
        long overlap = qTokens.stream().filter(textTokens::contains).count();
        return overlap * 1.2;
    }

    private double entityOverlapScore(List<String> qTokens, EvidenceItem item) {
        Set<String> entityTokens = new HashSet<>(tokens(safe(item.getEntityName()) + " " + safe(item.getServiceName()) + " " + safe(item.getEndpointPath())));
        long overlap = qTokens.stream().filter(entityTokens::contains).count();
        return overlap * 1.8;
    }

    private double artifactPriorityScore(EvidenceItem item) {
        return artifactRank(item) * 0.3;
    }

    private double recencyScore(EvidenceItem item) {
        Instant ts = item.getTimestamp();
        if (ts != null) {
            return ts.toEpochMilli() / 1_000_000_000_000.0;
        }
        if (hasValue(item.getCommitId()) || hasValue(item.getArtifactVersion())) {
            return 0.15;
        }
        return 0.0;
    }

    private double antiPatternBoost(EvidenceItem item, boolean riskQuestion) {
        if (!riskQuestion || item == null) {
            return 0;
        }
        if (isAntiPatternEvidence(item)) {
            return 3.0;
        }
        return 0;
    }

    private boolean isRiskOrAntiPatternQuestion(String question) {
        String q = question == null ? "" : question.toLowerCase(Locale.ROOT);
        for (String term : RISK_TERMS) {
            if (q.contains(term)) {
                return true;
            }
        }
        return false;
    }

    private boolean isAntiPatternEvidence(EvidenceItem item) {
        if (item == null) {
            return false;
        }
        if ("ANTI_PATTERN".equalsIgnoreCase(safe(item.getEntityType()))) {
            return true;
        }
        if (item.getStructuredPayload() != null) {
            if (item.getStructuredPayload().has("antiPattern")) {
                return true;
            }
            if (item.getStructuredPayload().has("antiPatterns")
                && item.getStructuredPayload().path("antiPatterns").isArray()
                && item.getStructuredPayload().path("antiPatterns").size() > 0) {
                return true;
            }
        }
        String text = (safe(item.getContentText()) + " " + safe(item.getEntityName())).toLowerCase(Locale.ROOT);
        return text.contains("anti-pattern")
            || text.contains("antipattern")
            || text.contains("bottleneck")
            || text.contains("cyclic")
            || text.contains("megaservice")
            || text.contains("coupling");
    }

    private int artifactRank(EvidenceItem item) {
        if (item == null || item.getArtifactType() == null) {
            return 0;
        }
        return switch (item.getArtifactType()) {
            case ENDPOINT -> 6;
            case SERVICE -> 5;
            case DEPENDENCY -> 4;
            case ARCHITECTURE -> 3;
            case GRAPH -> 2;
            case IR -> 1;
            default -> 0;
        };
    }

    private List<MissingEvidence> dedupeMissing(List<MissingEvidence> missing) {
        Map<String, MissingEvidence> map = new HashMap<>();
        for (MissingEvidence m : missing) {
            if (m == null) continue;
            String key = safe(m.getArtifactType() == null ? null : m.getArtifactType().name()) + "|" + safe(m.getReason()) + "|" + safe(m.getExpectedIdentifier());
            map.putIfAbsent(key, m);
        }
        return map.values().stream()
            .sorted(Comparator.comparing(m -> safe(m.getExpectedIdentifier())))
            .toList();
    }

    private EvidenceArtifactType missingTypeForIntent(QuestionIntent intent) {
        return switch (intent) {
            case ENDPOINT_LOOKUP -> EvidenceArtifactType.ENDPOINT;
            case SERVICE_LOOKUP -> EvidenceArtifactType.SERVICE;
            case DEPENDENCY -> EvidenceArtifactType.DEPENDENCY;
            case ARCHITECTURE_TOPOLOGY -> EvidenceArtifactType.ARCHITECTURE;
            default -> EvidenceArtifactType.UNKNOWN;
        };
    }

    private boolean requiresStrictEntityMatch(QuestionIntent intent, List<String> queryEntities) {
        if (queryEntities == null || queryEntities.isEmpty()) {
            return false;
        }
        return intent == QuestionIntent.WORKFLOW_RESULT
            || intent == QuestionIntent.SERVICE_LOOKUP
            || intent == QuestionIntent.ENDPOINT_LOOKUP
            || intent == QuestionIntent.DEPENDENCY;
    }

    private List<String> tokens(String text) {
        if (text == null || text.isBlank()) {
            return List.of();
        }
        return List.of(text.toLowerCase(Locale.ROOT).split("[^a-z0-9_/{}-]+"))
            .stream()
            .filter(this::hasValue)
            .toList();
    }

    private String joinText(EvidenceItem item) {
        return safe(item.getContentText()) + " "
            + safe(item.getEntityName()) + " "
            + safe(item.getServiceName()) + " "
            + safe(item.getEndpointPath()) + " "
            + safe(item.getLocationHint()) + " "
            + safe(item.getArtifactTypeValue());
    }

    private void addIfValue(Set<String> entities, String value) {
        if (hasValue(value)) {
            entities.add(value.trim());
        }
    }

    private void addEntityIfSpecific(Set<String> entities, String value) {
        if (!hasValue(value)) {
            return;
        }
        String normalized = value.trim().toLowerCase(Locale.ROOT);
        if (GENERIC_ENTITY_TERMS.contains(normalized)) {
            return;
        }
        entities.add(value.trim());
    }

    private boolean hasValue(String value) {
        return value != null && !value.isBlank();
    }

    private String safe(String value) {
        return value == null ? "" : value;
    }
}
