package edu.baylor.ecs.cloudhubs.chatbot.retrieval;

import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** Match explicit result questions to the completed card(s) capable of answering them. */
public final class WorkflowQuestion {
    private static final Pattern COMPARISON = Pattern.compile(
        "\\b(compare|comparison|compared|difference|differences|different|contrast|between|versus|vs|drift|changed|change)\\b");

    private static final Pattern REFERENCE = Pattern.compile("(?i)\\b(?:policy|finding|rule|risk)[-_](?=[a-z0-9_.-]*[0-9])[a-z0-9_.-]*[a-z0-9]\\b");

    private WorkflowQuestion() {}

    public static boolean matchesReference(EvidenceItem item, String question) {
        var reference = REFERENCE.matcher(question);
        while (reference.find()) {
            Pattern literal = Pattern.compile("(?<![a-z0-9_-])" + Pattern.quote(reference.group()) + "(?![a-z0-9_-])",
                Pattern.CASE_INSENSITIVE);
            if (item.getContent() == null || !literal.matcher(item.getContent()).find()) return false;
        }
        return true;
    }

    public static List<String> sources(String question) {
        String q = question == null ? "" : question.toLowerCase(Locale.ROOT).replaceAll(HybridRetriever.ROUTE, " ");
        if (q.contains("policy drift") || q.contains("security regression")
            || (q.contains("policy verification") && q.contains("drift"))) return List.of("SECURITY_REGRESSION");
        if (q.contains("scenario") && (q.contains("formal") || q.contains("verification"))
            && COMPARISON.matcher(q).find()) return List.of("VERIFICATION_COMPARISON");
        if (q.contains("change impact") && !q.contains("test")) return List.of("CHANGE_IMPACT");
        if (COMPARISON.matcher(q).find()) return List.of();
        if (q.contains("formal verification") || q.contains("verification result") || q.contains("formal findings"))
            return List.of("FORMAL_VERIFY", "FORMAL_VIZ");
        if (q.contains("test execution") || q.contains("tests failed") || q.contains("test failures")
            || q.contains("failed tests") || q.contains("test results") || q.contains("tests passed"))
            return List.of("TEST_EXECUTOR");
        if (q.contains("test suite") || q.contains("generated tests")) return List.of("TEST_GENERATE");
        if (q.contains("prepared prompt") || q.contains("generated prompt")) return List.of("PROMPT_GENERATE");
        if (q.contains("security scenario") || q.contains("generated scenario")) return List.of("SCENARIO_GENERATE");
        if (REFERENCE.matcher(q).find() || q.contains("aegis") || q.contains("security risk") || q.contains("risk assessment")) return List.of("AEGIS");
        if (q.contains("extracted components") || q.contains("component extraction")) return List.of("COMPONENT_HOLDER");
        return List.of();
    }

    public static boolean matches(EvidenceItem item, List<String> sources) {
        if (item == null || item.getArtifactType() != EvidenceArtifactType.CONTEXT_METADATA
            || !"WORKFLOW_CARD".equals(item.getEntityType()) || item.getArtifactId() == null) return false;
        for (String type : sources) {
            String source = type.equals("FORMAL_VERIFY")
                ? "direct-workflow-card-result:FORMAL_VERIFY" : "completed-workflow-card-output";
            if (("completed-card:" + type).equals(item.getLocationHint())
                && source.equals(item.getConfidenceSource())
                && item.getArtifactId().matches("workflow:" + type + ":[A-Za-z0-9:_-]{1,128}")) return true;
        }
        return false;
    }
}
