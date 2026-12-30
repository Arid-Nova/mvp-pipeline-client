package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceRetrievalResult;
import edu.baylor.ecs.cloudhubs.chatbot.retrieval.WorkflowQuestion;

import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Pattern;

/** Report annotations recorded under each service, including its imports and method calls. */
final class IrAntiPatterns extends EvidenceRetrievalResult {
    private static final Pattern QUESTION = Pattern.compile("(?i)\\banti[-‐‑–\\s_]?patterns?\\b");
    private static final Pattern OTHER_TASK = Pattern.compile(
        "(?i)(?<![-\\w])(?:endpoints?|routes?|controllers?|avoid|prevent|fix|refactor|resolve|mitigate|remediate)(?![-\\w])"
        + "|^\\s*(?:what (?:is an?|are)|define) anti[- ]?patterns?\\s*[?.!]*$");
    private static final Pattern DETAIL = Pattern.compile("(?i)\\b(?:list|which|names?|show|all affected)\\b");
    private static final Pattern LABEL = Pattern.compile("[\\p{L}\\p{N}][\\p{L}\\p{N}_ .-]{0,99}");
    private static final Set<String> EMPTY = Set.of("NONE", "NULL", "FALSE", "NO_ANTI_PATTERN", "NO_ANTI_PATTERNS");

    static boolean requested(String question) {
        return question != null && QUESTION.matcher(question).find()
            && !question.contains("/") && !OTHER_TASK.matcher(question).find()
            && WorkflowQuestion.sources(question).isEmpty();
    }

    // Only these two fields are anti-pattern evidence. Ordinary settings named "patterns"
    // and text mentioning a risk do not establish a finding. Retain no source JSON.
    record Markers(Map<String, Integer> counts, boolean incomplete) {
        static Markers read(JsonNode service) {
            Map<String, Integer> counts = new HashMap<>();
            boolean incomplete = false;
            var pending = new ArrayDeque<JsonNode>();
            pending.push(service);
            while (!pending.isEmpty()) {
                JsonNode node = pending.pop();
                if (node.isObject()) {
                    incomplete |= !recordLabel(node.get("antiPattern"), counts);
                    JsonNode many = node.get("antiPatterns");
                    if (many != null && !many.isNull()) {
                        if (!many.isArray()) incomplete = true;
                        else for (JsonNode label : many) incomplete |= !recordLabel(label, counts);
                    }
                }
                for (JsonNode child : node) {
                    if (child.isObject() || child.isArray()) pending.push(child);
                }
            }
            return new Markers(Map.copyOf(counts), incomplete);
        }

        private static boolean recordLabel(JsonNode label, Map<String, Integer> counts) {
            if (label == null || label.isNull()) return true;
            if (!label.isTextual()) return false;
            String text = label.asText().trim();
            if (text.isEmpty() || text.equalsIgnoreCase("n/a")) return true;
            if (!LABEL.matcher(text).matches()) return false;
            String key = text.toUpperCase(Locale.ROOT).replaceAll("[ -]+", "_");
            if (!EMPTY.contains(key)) counts.merge(key, 1, Integer::sum);
            return true;
        }

        long estimatedBytes() {
            long bytes = 96L;
            for (String label : counts.keySet()) bytes += 144L + IrEvidenceIndex.textBytes(label);
            return bytes;
        }
    }

    private final String answer;
    private final boolean partial;
    private final int affected;
    private final Map<String, Object> coverage;

    IrAntiPatterns(String question, List<IrEvidenceIndex.Service> services, boolean incomplete,
                   String version, String commit, Instant timestamp) {
        // Count affected services independently from the number of annotated locations.
        Map<String, Map<String, Integer>> groups = new TreeMap<>();
        int flagged = 0;
        for (var service : services) {
            incomplete |= service.markers().incomplete();
            if (!service.markers().counts().isEmpty()) flagged++;
            service.markers().counts().forEach((label, count) ->
                groups.computeIfAbsent(label, ignored -> new TreeMap<>()).put(service.name(), count));
        }
        affected = flagged;
        partial = incomplete;
        int checked = services.size();
        int total = groups.values().stream().flatMap(g -> g.values().stream()).mapToInt(Integer::intValue).sum();
        coverage = Map.of("servicesChecked", checked, "affectedServices", affected, "types", groups.size(),
            "annotations", total, "partial", partial);
        String subject = checked == 1 ? services.getFirst().name() : checked + " services";
        StringBuilder details = new StringBuilder("Checked ").append(subject).append(" in the active snapshot. Found ")
            .append(total).append(total == 1 ? " annotation." : " annotations.");
        StringBuilder text = new StringBuilder();
        if (checked == 0) {
            text.append("I couldn't match the requested service to a unique entry in the active snapshot. ")
                .append("Check the service name before looking up anti-patterns. [E1]");
        } else if (affected == 0) {
            text.append("I checked ").append(subject).append(" and found no recorded anti-patterns in this snapshot. [E1] ")
                .append("I can’t tell whether the analysis ran. ")
                .append("Select a snapshot that includes anti-pattern analysis results.");
        } else {
            text.append("The snapshot records ").append(total)
                .append(total == 1 ? " anti-pattern flag in " : " anti-pattern flags in ")
                .append(checked == 1 ? subject : affected + " of " + subject).append(". [E1]");
            boolean list = DETAIL.matcher(question).find();
            var byServiceCount = Comparator.<Map.Entry<String, Map<String, Integer>>>comparingInt(e -> e.getValue().size())
                .reversed().thenComparing(Map.Entry::getKey);
            for (var entry : groups.entrySet().stream().sorted(byServiceCount).toList()) {
                var matches = entry.getValue();
                int count = matches.values().stream().mapToInt(Integer::intValue).sum();
                String names = String.join(", ", matches.keySet());
                details.append("\n").append(entry.getKey()).append(" — ").append(count)
                    .append(count == 1 ? " annotation in " : " annotations in ").append(names).append(".");
                text.append("\n\n- ").append(description(entry.getKey())).append(" ");
                if (matches.size() == 1) text.append("Flagged in ").append(names);
                else {
                    text.append("Flagged in ").append(matches.size()).append(" services");
                    if (list || matches.size() <= 3) text.append(" — ").append(names);
                    else text.append(", including ").append(String.join(", ", matches.keySet().stream().limit(3).toList()));
                }
                text.append(". [E1]");
            }
            if (groups.values().stream().mapToInt(Map::size).sum() > affected)
                text.append("\n\nSome services appear in more than one group.");
            if (!list && groups.values().stream().anyMatch(g -> g.size() > 3))
                text.append("\n\nExpand [E1] for the full list by type.");
        }
        if (partial && checked > 0) text.append("\n\nSome entries or annotations could not be verified. [E1]");
        answer = text.toString();

        EvidenceItem source = new EvidenceItem();
        source.setArtifactType(EvidenceArtifactType.IR);
        source.setArtifactId("ir:" + (version == null ? "snapshot" : version) + ":anti-patterns");
        source.setArtifactVersion(version);
        source.setCommitId(commit);
        source.setTimestamp(timestamp);
        source.setEntityName("Anti-pattern findings by service");
        source.setEntityType("ANTI_PATTERN");
        source.setLocationHint("microservices[*]..['antiPattern','antiPatterns']");
        source.setContentText(details.toString());
        source.setConfidenceSource("ir-anti-patterns");
        source.setPartialProjection(partial);
        setEvidenceItems(List.of(source));
    }

    private static String description(String label) {
        return switch (label) {
            case "SHARED_DB", "SHARED_DATABASE" -> "Shared database. A change to shared data can affect several services.";
            case "CHATTY_SERVICE" -> "Chatty service. Repeated calls between services can slow down a request.";
            case "GOD_SERVICE" -> "God service. One service may handle too many responsibilities, making changes harder.";
            case "CYCLIC_DEPENDENCY" -> "Circular dependency. Services may depend on each other in a loop.";
            default -> label.charAt(0) + label.substring(1).replace('_', ' ').toLowerCase(Locale.ROOT) + ".";
        };
    }

    String answer() { return answer; }
    boolean partial() { return partial; }
    boolean hasFindings() { return affected > 0; }
    Map<String, Object> coverage() { return coverage; }
}
