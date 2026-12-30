package edu.baylor.ecs.cloudhubs.chatbot.quality;

import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotConfidence;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotFlag;
import edu.baylor.ecs.cloudhubs.chatbot.model.CitationItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.MissingEvidence;
import edu.baylor.ecs.cloudhubs.chatbot.quality.model.ConfidenceAssessment;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.model.QuestionIntent;
import edu.baylor.ecs.cloudhubs.chatbot.util.StringUtils;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

@Service
public class ConfidenceService {

    public ConfidenceAssessment assess(
        QuestionIntent intent,
        List<EvidenceItem> evidenceItems,
        List<CitationItem> citations,
        List<ChatbotFlag> flags,
        List<String> matchedEntities,
        List<MissingEvidence> missingEvidence
    ) {
        return assess(intent, evidenceItems, citations, flags, matchedEntities, missingEvidence, false);
    }

    public ConfidenceAssessment assess(
        QuestionIntent intent,
        List<EvidenceItem> evidenceItems,
        List<CitationItem> citations,
        List<ChatbotFlag> flags,
        List<String> matchedEntities,
        List<MissingEvidence> missingEvidence,
        boolean directLookup
    ) {
        List<EvidenceItem> safeEvidence = evidenceItems == null ? List.of() : evidenceItems;
        List<CitationItem> safeCitations = citations == null ? List.of() : citations;
        EnumSet<ChatbotFlag> flagSet = (flags == null || flags.isEmpty())
            ? EnumSet.noneOf(ChatbotFlag.class) : EnumSet.copyOf(flags);
        List<String> safeMatched = matchedEntities == null ? List.of() : matchedEntities;
        List<MissingEvidence> safeMissing = missingEvidence == null ? List.of() : missingEvidence;

        boolean hasIr = false;
        boolean hasGraph = false;
        for (EvidenceItem e : safeEvidence) {
            if (e.getArtifactType() == EvidenceArtifactType.IR) hasIr = true;
            else if (e.getArtifactType() == EvidenceArtifactType.GRAPH) hasGraph = true;
            if (hasIr && hasGraph) break;
        }

        boolean exactMatch = hasExactMatch(safeMatched, safeEvidence);
        boolean partial = flagSet.contains(ChatbotFlag.PARTIAL);
        boolean truncated = flagSet.contains(ChatbotFlag.TRUNCATED_CONTEXT);
        boolean stale = flagSet.contains(ChatbotFlag.STALE_CONTEXT);
        boolean citationValidationFailed = flagSet.contains(ChatbotFlag.CITATION_VALIDATION_FAILED);
        boolean insufficient = flagSet.contains(ChatbotFlag.INSUFFICIENT_EVIDENCE);
        boolean providerUnavailable = flagSet.contains(ChatbotFlag.MODEL_UNAVAILABLE)
            || safeMissing.stream().anyMatch(m -> m != null && m.getReason() != null
            && m.getReason().toLowerCase(Locale.ROOT).contains("unavailable"));

        Set<String> reasons = new LinkedHashSet<>();
        if (exactMatch) reasons.add("exact_match");
        if (hasIr) reasons.add("has_ir_evidence");
        if (hasGraph) reasons.add("has_graph_evidence");
        if (partial) reasons.add("partial_sources");
        if (truncated) reasons.add("truncated_context");
        if (insufficient) reasons.add("missing_required_evidence");
        if (providerUnavailable) reasons.add("provider_unavailable");
        if (stale) reasons.add("stale_context");
        if (citationValidationFailed) reasons.add("citation_validation_failed");
        boolean overview = directLookup && !safeEvidence.isEmpty()
            && safeEvidence.stream().allMatch(e -> "ir-overview".equals(e.getConfidenceSource()));
        boolean inventory = directLookup && !safeEvidence.isEmpty()
            && safeEvidence.stream().allMatch(e -> e.getArtifactType() == EvidenceArtifactType.IR
                && "ir-service-inventory".equals(e.getConfidenceSource()));
        boolean antiPatterns = directLookup && safeEvidence.size() == 1 && hasIr
            && "ir-anti-patterns".equals(safeEvidence.getFirst().getConfidenceSource());
        boolean incomplete = safeEvidence.stream().anyMatch(EvidenceItem::isPartialProjection);
        if (antiPatterns) {
            reasons.add(insufficient ? "missing_anti_pattern_findings" : "recorded_anti_pattern_findings");
        } else if (inventory) {
            reasons.add(incomplete || partial ? "incomplete_service_inventory" : "complete_service_inventory");
        } else if (overview) {
            reasons.add(incomplete ? "incomplete_ir_inventory" : "full_ir_inventory");
            if (safeEvidence.size() > 1) reasons.add("static_links");
        } else if (incomplete) reasons.add("selected_excerpts");

        ConfidenceAssessment assessment = new ConfidenceAssessment();
        assessment.setReasons(new ArrayList<>(reasons));

        if (insufficient || safeEvidence.isEmpty()) {
            assessment.setConfidence(ChatbotConfidence.INSUFFICIENT_EVIDENCE);
            assessment.setRationale(citationValidationFailed ? "The answer lacked a verifiable evidence citation."
                : antiPatterns ? "The selected services have no verifiable anti-pattern findings in this snapshot."
                : "Required evidence is missing for this question in the active scope.");
            return assessment;
        }

        if (citationValidationFailed || stale || truncated || providerUnavailable) {
            assessment.setConfidence(ChatbotConfidence.LOW);
            assessment.setRationale(citationValidationFailed ? "At least one source reference could not be verified."
                : truncated ? "Some relevant material did not fit in the model's input. The answer may omit details."
                : stale ? "The selected results may be out of date." : "A required evidence source was unavailable.");
            return assessment;
        }

        // An exact IR lookup requires a citation to the matching record. A graph is unnecessary.
        Set<String> citedIds = new HashSet<>();
        for (CitationItem c : safeCitations) {
            if (c != null && !StringUtils.isBlank(c.getArtifactId())) citedIds.add(c.getArtifactId());
        }
        List<EvidenceItem> cited = safeEvidence.stream().filter(e -> citedIds.contains(e.getArtifactId())).toList();
        if (antiPatterns) {
            boolean verified = !cited.isEmpty() && !partial && !incomplete;
            assessment.setConfidence(verified ? ChatbotConfidence.HIGH : ChatbotConfidence.LOW);
            assessment.setRationale(verified
                ? "The counts and service names come directly from recorded flags. Each flag still needs review."
                : "Some service entries or anti-pattern annotations could not be verified.");
            return assessment;
        }
        if (inventory) {
            boolean supported = cited.size() == safeEvidence.size();
            if (!supported) {
                reasons.add("citation_validation_failed");
                assessment.setReasons(new ArrayList<>(reasons));
            }
            boolean verified = supported && !incomplete && flagSet.isEmpty();
            assessment.setConfidence(verified ? ChatbotConfidence.HIGH : ChatbotConfidence.LOW);
            assessment.setRationale(!supported ? "The inventory lacks a matching source reference."
                : verified ? "The service names and total come directly from the complete list in the selected snapshot."
                : "Missing, invalid or duplicate service entries prevent a complete inventory from being verified.");
            return assessment;
        }
        if (overview) {
            boolean supported = cited.size() == safeEvidence.size();
            assessment.setConfidence(!supported || incomplete ? ChatbotConfidence.LOW : ChatbotConfidence.MEDIUM);
            assessment.setRationale(!supported ? "Part of this summary lacks a matching source."
                : incomplete ? "Some component names or route details were missing or ambiguous in the snapshot."
                : safeEvidence.size() == 1 ? "The counts cover the whole snapshot. It doesn't establish how the components connect."
                : "The counts cover the whole snapshot. The connections come from the code and may differ from live traffic.");
            return assessment;
        }
        boolean exactDirect = cited.stream().anyMatch(e -> "ir-context-direct".equals(e.getConfidenceSource())
            && ((intent == QuestionIntent.ENDPOINT_LOOKUP && e.getArtifactType() == EvidenceArtifactType.ENDPOINT)
                || (intent == QuestionIntent.SERVICE_LOOKUP && e.getArtifactType() == EvidenceArtifactType.IR))
            && !safeMatched.isEmpty() && safeMatched.stream().allMatch(entity -> matches(e, entity)));
        if (directLookup && !partial && exactDirect && cited.size() == 1 && safeEvidence.size() == 1) {
            reasons.add("direct_ir_lookup");
            assessment.setReasons(new ArrayList<>(reasons));
            assessment.setConfidence(ChatbotConfidence.HIGH);
            assessment.setRationale("The citation directly identifies the requested service or route in the active IR.");
            return assessment;
        }
        if (!partial && hasIr && hasGraph && hasExactMatch(safeMatched, cited)) {
            assessment.setConfidence(ChatbotConfidence.HIGH);
            assessment.setRationale("Exact entity match is supported by IR and graph evidence with citations.");
            return assessment;
        }

        if (!safeEvidence.isEmpty()) {
            assessment.setConfidence(ChatbotConfidence.MEDIUM);
            assessment.setRationale(safeEvidence.stream().anyMatch(EvidenceItem::isPartialProjection)
                ? "The answer uses selected excerpts. The full result may contain additional findings."
                : "Relevant evidence exists but support is partial or not fully cross-validated.");
            return assessment;
        }

        assessment.setConfidence(ChatbotConfidence.LOW);
        assessment.setRationale("Only weak evidence signals were available.");
        return assessment;
    }

    private boolean matches(EvidenceItem item, String entity) {
        return entity != null && !entity.isBlank() && (entity.equalsIgnoreCase(item.getServiceName())
            || entity.equalsIgnoreCase(item.getEntityName()) || entity.equalsIgnoreCase(item.getEndpointPath())
            || (item.getHttpMethod() != null && item.getEndpointPath() != null
                && entity.equalsIgnoreCase(item.getHttpMethod() + " " + item.getEndpointPath())));
    }

    private boolean hasExactMatch(List<String> matchedEntities, List<EvidenceItem> evidenceItems) {
        if (matchedEntities == null || matchedEntities.isEmpty() || evidenceItems == null || evidenceItems.isEmpty()) {
            return false;
        }
        Set<String> evidenceIdentifiers = new HashSet<>();
        for (EvidenceItem item : evidenceItems) {
            if (item.getServiceName() != null) evidenceIdentifiers.add(item.getServiceName().trim().toLowerCase(Locale.ROOT));
            if (item.getEntityName() != null) evidenceIdentifiers.add(item.getEntityName().trim().toLowerCase(Locale.ROOT));
            if (item.getEndpointPath() != null) evidenceIdentifiers.add(item.getEndpointPath().trim().toLowerCase(Locale.ROOT));
        }
        for (String entity : matchedEntities) {
            if (entity != null && !entity.isBlank() && evidenceIdentifiers.contains(entity.trim().toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
    }

}
