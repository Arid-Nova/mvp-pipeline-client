package edu.baylor.ecs.cloudhubs.chatbot.service;

import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotMessage;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceRetrievalResult;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.HybridRetriever;

import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/** Whole-snapshot membership is a data query. Neither pagination nor generation is involved. */
final class IrServiceInventory extends EvidenceRetrievalResult {
    enum Request { NONE, COUNT, LIST, RECHECK }

    // Anchor the whole request so "list services that call X" still uses dependency retrieval.
    private static final String SCOPE = "(?: (?:in|of|from|for|on) (?:the |this |my |our |the active |the current |this active )?"
        + "(?:system|application|project|ir|architecture|snapshot|canvas))?";
    private static final String POLITE = "(?:(?:can|could|would|will) you )?(?:please )?";
    private static final Pattern LIST = Pattern.compile(POLITE
        + "(?:(?:list|show|give|tell|name|display|enumerate|provide|print|return|send)(?: me)?"
        + "|what (?:are|other)|which|what about|how about|i (?:want|need)(?: to see)?) "
        + "(?:(?:a |the )?(?:full |complete |entire )?list of )?"
        + "(?:all (?:of )?)?(?:the |our |my |these )?(?:\\d+ )?(?:other |remaining |available |existing |defined )?"
        + "(?:names of (?:all )?(?:the )?)?(?:micro ?)?services(?: names)?"
        + "(?: (?:are )?(?:defined|listed|present|there|included|available|found))?" + SCOPE
        + "(?: (?:by name|in alphabetical order|please))?");
    private static final Pattern FOLLOW_UP = Pattern.compile(POLITE
        + "(?:(?:list|show|give|name|display|print)(?: me)? (?:all of them|them(?: all)?|the (?:full |complete )?list|the rest|all \\d+(?: of them)?)"
        + "|what about the rest|and the rest|show more|continue(?: the list)?)");
    private static final Pattern COUNT = Pattern.compile(POLITE + "how many (?:micro ?)?services "
        + "(?:does (?:this|the|our|my) (?:system|application|architecture|ir|snapshot) (?:have|contain)"
        + "|are there in total|do we have" + SCOPE + ")");
    private static final Pattern CORRECTION = Pattern.compile(
        "\\b(?:should be|should have|there are (?:actually|supposed to be)|expected|i (?:only )?(?:see|count)|"
        + "you (?:only )?(?:listed|showed|gave|missed)|only \\d+|missing (?:some|\\d+)|incomplete|list is (?:wrong|short|truncated)|"
        + "where are the (?:other|rest|remaining)|why (?:only|did you (?:only )?list))\\b");
    private static final Pattern SUBJECT = Pattern.compile("\\b(?:micro ?services?|list|them|those|others|remaining|rest)\\b");
    private static final Pattern UNRELATED = Pattern.compile(
        "\\b(?:endpoints?|routes?|controllers?|risks?|findings?|tests?|dependencies|calls?|errors?|rules?|policies|files?)\\b");

    static Request request(String question, List<ChatbotMessage> history) {
        String q = normalize(question);
        if (LIST.matcher(q).matches()) return Request.LIST;
        if (HybridRetriever.isMicroserviceCountQuestion(q) || COUNT.matcher(q).matches()) return Request.COUNT;
        boolean correction = CORRECTION.matcher(q).find() && !UNRELATED.matcher(q).find();
        if (correction && q.matches(".*\\b(?:micro ?)?services\\b.*") && !q.contains("/")) return Request.RECHECK;
        if (!correction && !FOLLOW_UP.matcher(q).matches()) return Request.NONE;
        // Resolve "them" only against the last relevant exchange. Never take the claimed total as fact.
        if (history != null) {
            for (int i = history.size() - 1; i >= 0; i--) {
                ChatbotMessage msg = history.get(i);
                if (msg == null || msg.getContent() == null) continue;
                String previous = normalize(msg.getContent().split("\\n(?:ACTIVE_CONTEXT_ID|CITED_ENTITIES):", 2)[0]
                    .replaceFirst("^(PREV_USER_QUESTION|PREV_ANSWER_SUMMARY):\\s*", ""));
                if ("assistant".equalsIgnoreCase(msg.getRole())) {
                    if (previous.contains("microservices") && (previous.contains("snapshot")
                        || previous.contains("list") || previous.contains("system has"))) {
                        return correction ? Request.RECHECK : Request.LIST;
                    }
                    continue;
                }
                if (!"user".equalsIgnoreCase(msg.getRole())) continue;
                if (LIST.matcher(previous).matches() || COUNT.matcher(previous).matches() || HybridRetriever.isMicroserviceCountQuestion(previous)
                    || previous.contains("explain the architecture represented by the active ir")) {
                    if (!correction) return Request.LIST;
                    if (SUBJECT.matcher(q).find() || q.matches(".*\\d+.*")) return Request.RECHECK;
                }
                break;
            }
        }
        return Request.NONE;
    }

    private static String normalize(String value) {
        return value == null ? "" : value.toLowerCase(Locale.ROOT).replaceAll("[,?!;:.]+", " ")
            .replaceAll("\\s+", " ").trim();
    }

    private final IrEvidenceIndex index;
    private final Request request;
    private final List<String> names;
    private final int entries;

    IrServiceInventory(IrEvidenceIndex index, Request request, List<String> names, int entries,
                       String version, String commit, Instant timestamp) {
        this.index = index;
        this.request = request;
        this.names = names;
        this.entries = entries;
        EvidenceItem e = new EvidenceItem();
        e.setArtifactType(EvidenceArtifactType.IR);
        e.setArtifactId("ir:" + (version == null ? "snapshot" : version) + ":service-names");
        e.setArtifactVersion(version);
        e.setCommitId(commit);
        e.setTimestamp(timestamp);
        e.setEntityName("Service names in the active snapshot");
        e.setLocationHint("microservices[*].name");
        e.setEntityType("SERVICE_INVENTORY");
        e.setContentText("Checked " + entries + " entries in the snapshot's microservices array and found "
            + names.size() + " distinct names. Each name is taken directly from its component.");
        e.setPartialProjection(!complete());
        e.setConfidenceSource("ir-service-inventory");
        setEvidenceItems(List.of(e));
    }

    // The legacy collectEvidence API returns rows for callers doing their own analysis.
    List<EvidenceItem> serviceRows() { return index.all(false, Integer.MAX_VALUE); }
    boolean complete() { return entries == names.size(); }
    boolean countOnly() { return request == Request.COUNT; }
    boolean rechecked() { return request == Request.RECHECK; }
    Map<String, Object> coverage() {
        return Map.of("serviceCount", names.size(), "entriesExamined", entries,
            "complete", complete(), "rechecked", rechecked());
    }

    String answer() {
        StringBuilder answer = new StringBuilder();
        if (rechecked()) answer.append("I rechecked the full snapshot. ");
        if (complete()) {
            answer.append("The system has ").append(names.size())
                .append(names.size() == 1 ? " microservice" : " microservices").append(" in the active snapshot");
            if (names.size() == 1 && countOnly()) answer.append(" (").append(names.get(0)).append(")");
            answer.append(". [E1]");
        } else {
            answer.append("I found ").append(names.size()).append(" distinct microservice names in ")
                .append(entries).append(" entries. Missing or repeated names prevent a verified total. [E1]");
        }
        if (!countOnly()) {
            answer.append('\n');
            for (int i = 0; i < names.size(); i++) answer.append('\n').append(i + 1).append(". ").append(names.get(i));
        }
        return answer.toString();
    }
}
