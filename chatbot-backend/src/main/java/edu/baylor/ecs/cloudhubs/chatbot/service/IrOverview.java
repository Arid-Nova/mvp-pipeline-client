package edu.baylor.ecs.cloudhubs.chatbot.service;

import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotContext;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceRetrievalResult;

import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** A complete, bounded answer to an unscoped question about the structure in one IR.
 * Only an index built from the selected IR can supply these facts. No model budget applies. */
final class IrOverview extends EvidenceRetrievalResult {
    private static final Pattern OVERVIEW = Pattern.compile(
        "(?:explain the architecture represented by the active ir and cite the supporting evidence\\."
        + " focus on the overall system structure|(?:give me a )?quick (?:architecture overview|snapshot))[.?!]*");

    private final String answer;
    private final boolean partial;
    private final boolean hasLinks;
    private final Map<String, Object> coverage;

    static boolean requested(String question, ChatbotContext context) {
        if (question == null || context == null
            || present(context.getSelectedService()) || present(context.getSelectedEndpoint())) return false;
        String normalized = question.trim().toLowerCase(Locale.ROOT).replaceAll("\\s+", " ");
        return OVERVIEW.matcher(normalized).matches();
    }

    private static boolean present(String value) { return value != null && !value.isBlank(); }

    IrOverview(String system, String version, String commit, Instant time, int entries, int named,
               int withHttp, long handlers, boolean incomplete, IrDependencyIndex dependencies) {
        partial = incomplete;
        IrDependencyIndex.Example example = dependencies.example();
        hasLinks = example != null;
        coverage = Map.of("entriesExamined", entries, "namedEntries", named, "entriesWithHttp", withHttp,
            "httpHandlers", handlers, "staticPairs", dependencies.pairCount(), "incompleteInventory", incomplete);
        String title = present(system) ? readable(system) : "This system";
        String overview = title + (named > 1
            ? " uses a microservices design, with work divided among smaller services."
            : " has one named component in this snapshot.");
        String totals = "The snapshot lists " + entries + (entries == 1 ? " component" : " components");
        if (withHttp > 0) {
            totals += ". Of these, " + withHttp + (withHttp == 1 ? " accepts" : " accept")
                + " requests from other software through " + handlers
                + (handlers == 1 ? " HTTP endpoint" : " HTTP endpoints");
        }
        totals += ".";
        String inventory = "Checked all " + entries + (entries == 1 ? " entry" : " entries")
            + " in the component list. " + named + " had names. " + withHttp
            + " had HTTP operations, with " + handlers + " method and path declarations in total.";
        EvidenceItem components = evidence("inventory", "System components", "microservices[*].controllers[*].methods",
            inventory, version, commit, time);
        if (example == null) {
            setEvidenceItems(List.of(components));
            answer = overview + " " + totals + " [E1]\n\n"
                + "I couldn't verify how the components connect from this snapshot."
                + limitation(incomplete);
        } else {
            List<IrDependencyIndex.Caller> callers = example.examples();
            String prefix = commonPrefix(example);
            String target = serviceLabel(example.target(), prefix);
            String first = serviceLabel(callers.get(0).name(), prefix);
            String interaction = callers.size() == 1
                ? "For example, the code links " + first + " to " + target + "."
                : "For example, " + target + " is shared by " + example.callers()
                    + " components, including " + first + " and " + serviceLabel(callers.get(1).name(), prefix) + ".";
            String locations = callers.stream().map(IrDependencyIndex.Caller::location).collect(Collectors.joining(", "));
            String names = callers.stream().map(c -> c.name() + " (" + c.basis() + ")").collect(Collectors.joining(" and "));
            EvidenceItem links = evidence("connections", "How services connect", locations,
                names + (callers.size() == 1 ? " references " : " reference ") + example.target()
                + ". Found " + dependencies.pairCount() + (dependencies.pairCount() == 1 ? " distinct connection" : " distinct connections")
                + " from explicit links or unique matches by HTTP method and path. "
                + example.callers() + (example.callers() == 1 ? " source references " : " sources reference ") + example.target() + ".",
                version, commit, time);
            setEvidenceItems(List.of(components, links));
            answer = overview + " [E1] " + interaction + " [E2]\n\n" + totals + " [E1]\n\n"
                + "The snapshot shows how the services can work together. It cannot tell us which steps ran for a particular request."
                + limitation(incomplete);
        }
    }

    String answer() { return answer; }
    boolean partial() { return partial; }
    boolean hasLinks() { return hasLinks; }
    Map<String, Object> coverage() { return coverage; }

    private String limitation(boolean incomplete) {
        return incomplete ? " Some component or route details were missing or ambiguous, so these counts may be incomplete." : "";
    }

    private EvidenceItem evidence(String suffix, String title, String location, String text,
                                  String version, String commit, Instant time) {
        EvidenceItem e = new EvidenceItem();
        e.setArtifactType(EvidenceArtifactType.IR);
        e.setArtifactId("ir:" + (present(version) ? version : "snapshot") + ":overview:" + suffix);
        e.setArtifactVersion(version);
        e.setCommitId(commit);
        e.setEntityType("IR_OVERVIEW");
        e.setEntityName(title);
        e.setContentText(text);
        e.setConfidenceSource("ir-overview");
        e.setLocationHint(location);
        e.setTimestamp(time);
        e.setPartialProjection(partial);
        return e;
    }

    // Shorten a common project prefix for display only. Exact identifiers stay in the source details.
    private static String commonPrefix(IrDependencyIndex.Example example) {
        String name = example.target();
        int dash = name.indexOf('-');
        if (dash < 1 || dash > 3) return "";
        String prefix = name.substring(0, dash + 1);
        return example.examples().stream().allMatch(c -> c.name().startsWith(prefix)) ? prefix : "";
    }

    private static String serviceLabel(String name, String prefix) {
        String label = name.substring(prefix.length()).replaceFirst("(?i)[-_]service$", "");
        return "the " + readable(label.isBlank() ? name : label) + " service";
    }

    private static String readable(String name) {
        String clean = name.replaceAll("[^\\p{L}\\p{N} .+]", " ").trim();
        if (clean.isBlank()) return "Unnamed";
        if (clean.length() > 80) clean = clean.substring(0, 80) + "…";
        return java.util.Arrays.stream(clean.split("\\s+"))
            .map(word -> word.substring(0, 1).toUpperCase(Locale.ROOT) + word.substring(1))
            .collect(Collectors.joining(" "));
    }
}
