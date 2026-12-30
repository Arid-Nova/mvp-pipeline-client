package edu.baylor.ecs.cloudhubs.chatbot.service;

import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotConfidence;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotFlag;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotResponse;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceCitationMapper;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.MissingEvidence;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.QuestionIntent;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.WorkflowQuestion;
import edu.baylor.ecs.cloudhubs.chatbot.util.StringUtils;

import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@Service
public class EvidenceGuardrailService {

    private static final Pattern CITATION_PATTERN = Pattern.compile("\\[(E[^\\]]+)\\]");
    private static final Pattern POSSIBLE_RATING = Pattern.compile("(?i)\\b(?:qualifications?|confidence|certainty|confident|certain)\\b");
    private static final Pattern ASSESSMENT_HEADING = Pattern.compile(
        "(?i)^(?:#{1,6}\\h+|[-*]\\h+)?[*_]{0,2}(?:qualifications?|(?:confidence|certainty)(?: level| score)?)"
            + "[*_]{0,2}\\h*:\\h*[*_]{0,2}\\h*");
    private static final Pattern SENTENCE_BREAK = Pattern.compile(
        "(?i)(?<=[.?!])\\h+(?=[a-z*_#])|\\h+(?=[*_]{0,2}(?:qualification|confidence|certainty)[*_]{0,2}:)");
    private static final String LEVEL = "(?:very\\h+)?(?:high|medium|moderate|low|strong|weak|\\d+(?:\\.\\d+)?%|0\\.\\d+)";
    private static final Pattern RATING = Pattern.compile("(?i)^[*_]{0,2}(?:"
        + "(?:(?:my|the) )?(?:confidence|certainty)(?: level| score)?"
        + "(?: (?:in|of|for) (?:this|the|my) (?:answer|response|assessment))?\\h*(?:is|:|=)\\h*[*_]{0,2}" + LEVEL
        + "|I(?: am|['’]m) (?:(?:very|highly|fairly|moderately|\\d+%) )?(?:confident|certain)"
        + "|(?:I have )?" + LEVEL + "\\h+confidence)[*_]{0,2}(?=\\s|[.,:;!?]|$)");
    private static final Pattern HEADED_LEVEL = Pattern.compile("(?i)^" + LEVEL
        + "[*_]{0,2}(?=\\h*(?:$|[.,:;!?\\[(]|because\\b|as\\b|but\\b|due to\\b))");
    private static final Pattern CONTRAST = Pattern.compile("(?i)(?:\\h+(?:but|yet|however|although)\\b[, ]*|;\\h*)");
    private static final Pattern EXPLANATION = Pattern.compile("(?i)\\b(?:because|as|since)\\h+");
    private static final Pattern LIMIT = Pattern.compile(
        "(?i)\\b(?:missing|only|limited|lacks?|unclear|unknown|no|not|unavailable|truncated|incomplete|cannot)\\b");

    public ChatbotResponse enforcePreGeneration(
        String question,
        QuestionIntent intent,
        List<EvidenceItem> evidenceItems,
        List<MissingEvidence> retrievalMissing,
        ChatbotResponse response,
        boolean strictEvidenceOnly
    ) {
        ChatbotResponse safeResponse = response == null ? new ChatbotResponse() : response;
        List<EvidenceItem> safeEvidence = evidenceItems == null ? List.of() : evidenceItems;
        List<MissingEvidence> safeMissing = retrievalMissing == null ? List.of() : retrievalMissing;

        ensureFlagListExists(safeResponse);

        boolean supportedEvidenceIntent = isSupportedEvidenceRequiredIntent(intent) || asksForFactualArchitectureClaim(question);
        List<String> missingSources = computeMissingSources(intent, safeEvidence, safeMissing);
        if (safeEvidence.isEmpty()) {
            addFlagIfMissing(safeResponse, ChatbotFlag.INSUFFICIENT_EVIDENCE);
            safeResponse.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            if (intent == QuestionIntent.WORKFLOW_RESULT) {
                safeResponse.setAnswer("Insufficient evidence: no matching completed card result for "
                    + String.join(" or ", WorkflowQuestion.sources(question)) + " in the current scope.");
                return safeResponse;
            }
            safeResponse.setAnswer(missingSources.isEmpty()
                ? "Insufficient evidence: no result or architecture evidence is available for this question."
                : "Insufficient evidence: required evidence is missing. Missing sources: "
                    + String.join(", ", missingSources));
            return safeResponse;
        }
        if (hasMatchingDirectWorkflowEvidence(question, safeEvidence)) {
            if (safeEvidence.stream().anyMatch(EvidenceItem::isPartialProjection)) {
                addFlagIfMissing(safeResponse, ChatbotFlag.PARTIAL);
            }
            return safeResponse;
        }
        if (!supportedEvidenceIntent) {
            return safeResponse;
        }

        if (allSourcesMissingForSupportedIntent(intent, safeEvidence)) {
            addFlagIfMissing(safeResponse, ChatbotFlag.INSUFFICIENT_EVIDENCE);
            safeResponse.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            safeResponse.setAnswer("Insufficient evidence: required architecture evidence is missing. Missing sources: "
                + String.join(", ", missingSources));
            return safeResponse;
        }

        if (strictEvidenceOnly && hasWeakOnlyEvidence(question, safeEvidence)) {
            addFlagIfMissing(safeResponse, ChatbotFlag.INSUFFICIENT_EVIDENCE);
            safeResponse.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            safeResponse.setAnswer("Insufficient evidence: strict evidence-only mode blocks weak or inferred-only support.");
            return safeResponse;
        }

        if (!missingSources.isEmpty()) {
            addFlagIfMissing(safeResponse, ChatbotFlag.PARTIAL);
            if (safeResponse.getAnswer() == null || safeResponse.getAnswer().isBlank()) {
                safeResponse.setAnswer("Partial evidence available. Missing sources: " + String.join(", ", missingSources));
            }
        } else if (!strictEvidenceOnly && allowsRecommendation(intent) && (safeResponse.getAnswer() == null || safeResponse.getAnswer().isBlank())) {
            safeResponse.setAnswer("Evidence-backed recommendation: based on retrieved architecture evidence, this should be treated as a qualified recommendation rather than a guaranteed fact.");
        }

        return safeResponse;
    }

    public ChatbotResponse enforcePostGeneration(
        String question,
        QuestionIntent intent,
        List<EvidenceItem> evidenceItems,
        ChatbotResponse response,
        boolean strictEvidenceOnly
    ) {
        ChatbotResponse safeResponse = response == null ? new ChatbotResponse() : response;
        List<EvidenceItem> safeEvidence = evidenceItems == null ? List.of() : evidenceItems;
        ensureFlagListExists(safeResponse);

        // The model cites short positional labels (e.g. [E1]); those labels map to retained
        // evidence here. Only the referenced evidence records become response citations.
        Set<String> validCitationLabels = new LinkedHashSet<>();
        Map<String, EvidenceItem> evidenceByLabel = new LinkedHashMap<>();
        for (int i = 0; i < safeEvidence.size(); i++) {
            EvidenceItem item = safeEvidence.get(i);
            if (item != null) {
                String label = StringUtils.evidenceLabel(i);
                validCitationLabels.add(label);
                evidenceByLabel.put(label, item);
            }
        }

        boolean invalidCitationFound = sanitizeUnknownCitationIds(safeResponse, validCitationLabels);
        if (invalidCitationFound) {
            addFlagIfMissing(safeResponse, ChatbotFlag.CITATION_VALIDATION_FAILED);
            safeResponse.setConfidence(ChatbotConfidence.LOW);
        }

        // Check invalid labels even in discarded prose, but only let citations on the
        // remaining facts support the answer. The server supplies the one confidence rating.
        boolean indexedAnswer = !safeEvidence.isEmpty() && safeEvidence.stream().allMatch(e -> e != null &&
            ("ir-service-inventory".equals(e.getConfidenceSource()) || "ir-overview".equals(e.getConfidenceSource())));
        if (!indexedAnswer) safeResponse.setAnswer(withoutModelRatings(safeResponse.getAnswer()));
        List<EvidenceItem> citedEvidence = evidenceCitedByAnswer(safeResponse.getAnswer(), evidenceByLabel);
        safeResponse.setCitations(EvidenceCitationMapper.toCitations(citedEvidence));
        for (int i = 0; i < safeResponse.getCitations().size(); i++) {
            // A response may cite [E4] before [E1], or use just one of many sources.
            int index = safeEvidence.indexOf(citedEvidence.get(i));
            safeResponse.getCitations().get(i).setEvidenceLabel(StringUtils.evidenceLabel(index));
        }

        if (hasAnswerText(safeResponse) && safeResponse.getCitations().isEmpty()) {
            addFlagIfMissing(safeResponse, ChatbotFlag.CITATION_VALIDATION_FAILED);
            safeResponse.setConfidence(ChatbotConfidence.LOW);
        }

        if (!hasAnswerText(safeResponse) || (strictEvidenceOnly && safeResponse.getCitations().isEmpty() && !invalidCitationFound)) {
            addFlagIfMissing(safeResponse, ChatbotFlag.INSUFFICIENT_EVIDENCE);
            safeResponse.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            safeResponse.setAnswer("Insufficient citation support for a grounded answer.");
        } else if (strictEvidenceOnly && hasWeakOnlyEvidence(question, safeEvidence)) {
            addFlagIfMissing(safeResponse, ChatbotFlag.INSUFFICIENT_EVIDENCE);
            safeResponse.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            safeResponse.setAnswer("Insufficient evidence: strict evidence-only mode requires stronger direct support.");
        }

        return safeResponse;
    }

    private String withoutModelRatings(String answer) {
        if (!hasValue(answer) || !POSSIBLE_RATING.matcher(answer).find()) return answer;
        List<String> lines = new ArrayList<>();
        boolean afterHeading = false;
        for (String line : answer.split("\\R")) {
            if (line.isBlank()) {
                lines.add("");
                continue;
            }
            List<String> kept = new ArrayList<>();
            for (String sentence : SENTENCE_BREAK.split(line)) {
                String text = sentence.strip();
                Matcher heading = ASSESSMENT_HEADING.matcher(text);
                boolean labelled = heading.find();
                if (labelled) text = text.substring(heading.end());
                boolean allowBareLevel = labelled || afterHeading;
                afterHeading = labelled && text.isEmpty();
                if (text.isEmpty()) continue;
                if (RATING.matcher(text).find() || (allowBareLevel && HEADED_LEVEL.matcher(text).find())) {
                    // Retain a separate limitation such as "but runtime traffic is unknown".
                    Matcher caveat = CONTRAST.matcher(text);
                    if (!caveat.find()) {
                        caveat = EXPLANATION.matcher(text);
                        if (!caveat.find() || !LIMIT.matcher(text).find(caveat.end())) continue;
                    }
                    text = text.substring(caveat.end()).stripLeading();
                    if (text.isEmpty()) continue;
                    text = Character.toUpperCase(text.charAt(0)) + text.substring(1);
                }
                kept.add(text);
            }
            if (!kept.isEmpty()) lines.add(String.join(" ", kept));
        }
        return String.join("\n", lines).strip();
    }

    private List<EvidenceItem> evidenceCitedByAnswer(
        String answer,
        Map<String, EvidenceItem> evidenceByLabel
    ) {
        if (!hasValue(answer) || evidenceByLabel.isEmpty()) return List.of();

        Matcher matcher = CITATION_PATTERN.matcher(answer);
        Set<String> seenLabels = new LinkedHashSet<>();
        Set<String> seenArtifactIds = new LinkedHashSet<>();
        List<EvidenceItem> cited = new ArrayList<>();
        while (matcher.find()) {
            String label = matcher.group(1);
            EvidenceItem item = evidenceByLabel.get(label);
            if (item == null || !seenLabels.add(label)) continue;
            String artifactId = item.getArtifactId();
            if (!hasValue(artifactId) || seenArtifactIds.add(artifactId)) cited.add(item);
        }
        return cited;
    }

    private boolean sanitizeUnknownCitationIds(ChatbotResponse response, Set<String> validCitationIds) {
        if (!hasAnswerText(response)) {
            return false;
        }
        Matcher matcher = CITATION_PATTERN.matcher(response.getAnswer());
        StringBuilder rebuilt = new StringBuilder();
        int cursor = 0;
        boolean invalidFound = false;
        while (matcher.find()) {
            rebuilt.append(response.getAnswer(), cursor, matcher.start());
            String cid = matcher.group(1);
            if (validCitationIds.contains(cid)) {
                rebuilt.append("[").append(cid).append("]");
            } else {
                invalidFound = true;
                rebuilt.append("[citation_removed]");
            }
            cursor = matcher.end();
        }
        rebuilt.append(response.getAnswer().substring(cursor));
        if (invalidFound) {
            response.setAnswer(rebuilt.toString());
        }
        return invalidFound;
    }

    private List<String> computeMissingSources(QuestionIntent intent, List<EvidenceItem> evidenceItems, List<MissingEvidence> retrievalMissing) {
        Set<String> missing = new LinkedHashSet<>();
        Set<EvidenceArtifactType> present = new LinkedHashSet<>();

        for (EvidenceItem item : evidenceItems) {
            if (item.getArtifactType() != null) {
                present.add(item.getArtifactType());
            }
        }
        for (MissingEvidence m : retrievalMissing) {
            if (m != null && m.getArtifactType() == EvidenceArtifactType.GRAPH
                && intent != QuestionIntent.DEPENDENCY && intent != QuestionIntent.ARCHITECTURE_TOPOLOGY) continue;
            if (m != null && m.getArtifactType() != null) {
                missing.add(normalizeSourceLabel(m.getArtifactType()));
            }
            if (m != null && hasValue(m.getExpectedIdentifier()) && m.getExpectedIdentifier().toLowerCase(Locale.ROOT).contains("systemname|irid")) {
                missing.add("active context");
            }
        }

        for (EvidenceArtifactType required : requiredTypes(intent)) {
            if (!present.contains(required)) {
                missing.add(normalizeSourceLabel(required));
            }
        }

        return new ArrayList<>(missing);
    }

    private boolean allSourcesMissingForSupportedIntent(QuestionIntent intent, List<EvidenceItem> evidenceItems) {
        if (!isSupportedEvidenceRequiredIntent(intent)) {
            return false;
        }
        Set<EvidenceArtifactType> present = new LinkedHashSet<>();
        for (EvidenceItem item : evidenceItems) {
            if (item.getArtifactType() != null) {
                present.add(item.getArtifactType());
            }
        }
        for (EvidenceArtifactType type : requiredTypes(intent)) {
            if (present.contains(type)) {
                return false;
            }
        }
        return true;
    }

    private List<EvidenceArtifactType> requiredTypes(QuestionIntent intent) {
        if (intent == null) {
            return List.of();
        }
        return switch (intent) {
            case ARCHITECTURE_TOPOLOGY -> List.of(EvidenceArtifactType.IR, EvidenceArtifactType.ARCHITECTURE, EvidenceArtifactType.GRAPH);
            case DEPENDENCY -> List.of(EvidenceArtifactType.GRAPH, EvidenceArtifactType.DEPENDENCY);
            case ENDPOINT_LOOKUP -> List.of(EvidenceArtifactType.ENDPOINT);
            default -> List.of();
        };
    }

    private String normalizeSourceLabel(EvidenceArtifactType type) {
        return switch (type) {
            case IR -> "IR";
            case GRAPH -> "graph";
            case ARCHITECTURE -> "component index";
            case ENDPOINT -> "endpoint data";
            case CONTEXT_METADATA -> "active context";
            default -> type.name().toLowerCase(Locale.ROOT);
        };
    }

    private boolean asksForFactualArchitectureClaim(String question) {
        if (question == null || question.isBlank()) {
            return false;
        }
        String normalized = question.toLowerCase(Locale.ROOT);
        String[] factualKeywords = {
            "architecture", "dependency", "dependencies", "finding", "findings", "risk", "risks",
            "change", "changes", "changed", "test", "tests", "endpoint", "service", "commit"
        };
        for (String keyword : factualKeywords) {
            if (normalized.contains(keyword)) {
                return true;
            }
        }
        return false;
    }

    private boolean isSupportedEvidenceRequiredIntent(QuestionIntent intent) {
        return intent == QuestionIntent.ARCHITECTURE_TOPOLOGY
            || intent == QuestionIntent.DEPENDENCY
            || intent == QuestionIntent.ENDPOINT_LOOKUP;
    }

    private boolean hasAnswerText(ChatbotResponse response) {
        return response != null && response.getAnswer() != null && !response.getAnswer().isBlank();
    }

    private boolean hasWeakOnlyEvidence(String question, List<EvidenceItem> evidenceItems) {
        if (evidenceItems == null || evidenceItems.isEmpty()) {
            return true;
        }
        if (hasMatchingDirectWorkflowEvidence(question, evidenceItems)) {
            return false;
        }
        boolean hasStrongType = evidenceItems.stream().anyMatch(item -> item.getArtifactType() == EvidenceArtifactType.IR
            || item.getArtifactType() == EvidenceArtifactType.GRAPH
            || item.getArtifactType() == EvidenceArtifactType.ENDPOINT
            || item.getArtifactType() == EvidenceArtifactType.DEPENDENCY
            || item.getArtifactType() == EvidenceArtifactType.ARCHITECTURE);
        if (!hasStrongType) {
            return true;
        }
        return evidenceItems.stream().allMatch(item -> {
            String confidence = item.getConfidenceSource();
            return confidence != null && confidence.toLowerCase(Locale.ROOT).contains("inferred");
        });
    }

    private boolean hasMatchingDirectWorkflowEvidence(String question, List<EvidenceItem> evidenceItems) {
        List<String> types = WorkflowQuestion.sources(question);
        return !types.isEmpty() && evidenceItems != null
            && evidenceItems.stream().anyMatch(item -> WorkflowQuestion.matches(item, types));
    }

    private boolean allowsRecommendation(QuestionIntent intent) {
        return intent == QuestionIntent.ARCHITECTURE_TOPOLOGY
            || intent == QuestionIntent.DEPENDENCY
            || intent == QuestionIntent.ENDPOINT_LOOKUP;
    }

    private boolean hasValue(String value) {
        return value != null && !value.isBlank();
    }

    private void ensureFlagListExists(ChatbotResponse response) {
        Set<ChatbotFlag> flags = new LinkedHashSet<>();
        if (response.getFlags() != null) {
            flags.addAll(response.getFlags());
        }
        response.setFlags(new ArrayList<>(flags));
    }

    private boolean hasFlag(ChatbotResponse response, ChatbotFlag flag) {
        return response.getFlags() != null && response.getFlags().contains(flag);
    }

    private void addFlagIfMissing(ChatbotResponse response, ChatbotFlag flag) {
        if (!hasFlag(response, flag)) {
            List<ChatbotFlag> updated = new ArrayList<>(response.getFlags());
            updated.add(flag);
            response.setFlags(updated);
        }
    }
}
