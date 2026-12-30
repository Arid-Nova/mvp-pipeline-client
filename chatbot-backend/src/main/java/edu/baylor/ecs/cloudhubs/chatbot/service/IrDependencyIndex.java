package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/** Only direct, statically identifiable edges. Never store call arguments or the raw call JSON. */
final class IrDependencyIndex {
    private record Pair(String source, String target) {}
    private record Edge(Pair pair, String location, String basis) {}
    record Caller(String name, String location, String basis) {}
    record Example(String target, int callers, List<Caller> examples) {}
    private final Example example;
    private final int pairCount;
    private static final Pattern RELATIVE_PATH = Pattern.compile("/(?!/)(?:[a-zA-Z0-9_./~-]|\\{[a-zA-Z0-9_?,-]+\\})*+");
    private static final Set<String> VERBS = Set.of("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS");
    private final Map<String, List<Edge>> byService;
    private final long estimatedBytes;

    IrDependencyIndex(JsonNode root, Map<String, List<IrEvidenceIndex.Service>> services,
                      Map<String, List<IrEvidenceIndex.Endpoint>> routes) {
        Map<Pair, Edge> edges = new LinkedHashMap<>();
        if (root != null && root.path("links").isArray()) {
            int i = 0;
            for (JsonNode link : root.path("links")) {
                String location = "links[" + i++ + "]";
                if (!"link".equals(text(link, "nodeType"))) continue;
                add(edges, services, text(link, "source"), text(link, "target"), location, "explicit IR link");
            }
        }
        if (root != null && root.path("microservices").isArray()) {
            int i = 0;
            for (JsonNode node : root.path("microservices")) {
                String prefix = "microservices[" + i++ + "].";
                String source = text(node, "name");
                if (!known(services, source)) continue;
                for (String section : List.of("controllers", "services", "unknowns")) {
                    JsonNode components = node.path(section);
                    if (!components.isArray()) continue;
                    for (int c = 0; c < components.size(); c++) {
                        if (testComponent(components.get(c))) continue;
                        JsonNode methods = components.get(c).path("methods");
                        if (!methods.isArray()) continue;
                        for (int m = 0; m < methods.size(); m++) {
                            JsonNode calls = methods.get(m).path("methodCalls");
                            if (!calls.isArray()) continue;
                            for (int k = 0; k < calls.size(); k++) {
                                JsonNode call = calls.get(k);
                                String target = resolve(call, routes);
                                if (target == null) continue;
                                String location = prefix + section + "[" + c + "].methods[" + m + "].methodCalls[" + k + "]";
                                String basis = text(call, "targetMicroservice") != null
                                    ? "explicit IR call target" : "static REST call matched by unique HTTP method and path";
                                add(edges, services, source, target, location, basis);
                            }
                        }
                    }
                }
            }
        }
        Map<String, List<Edge>> incident = new HashMap<>();
        long bytes = 256;
        for (Edge edge : edges.values()) {
            String source = edge.pair.source;
            String target = edge.pair.target;
            incident.computeIfAbsent(key(source), ignored -> new ArrayList<>()).add(edge);
            incident.computeIfAbsent(key(target), ignored -> new ArrayList<>()).add(edge);
            bytes += 896L + 3L * IrEvidenceIndex.textBytes(source, target) + IrEvidenceIndex.textBytes(edge.location);
        }
        incident.replaceAll((name, list) -> List.copyOf(list));
        this.byService = Map.copyOf(incident);
        this.pairCount = edges.size();
        this.example = sharedTarget(edges);
        this.estimatedBytes = bytes + 512;
    }

    long estimatedBytes() { return estimatedBytes; }
    int pairCount() { return pairCount; }
    Example example() { return example; }

    private static boolean testComponent(JsonNode component) {
        String file = text(component, "path");
        String name = text(component, "name");
        if (file != null && ("/" + file.replace('\\', '/')).matches(
            "(?i).*/(?:test|tests|__tests__|src/it)/.*|.*\\.(?:test|spec)\\.[a-z]+")) return true;
        return name != null && name.matches(".*(?:Test|Tests|TestCase|Spec)(?:\\.[a-z]+)?$");
    }

    // Pick a shared dependency deterministically, independent of file traversal order.
    private static Example sharedTarget(Map<Pair, Edge> edges) {
        if (edges.isEmpty()) return null;
        Map<String, Integer> inbound = new HashMap<>();
        for (Pair pair : edges.keySet()) inbound.merge(pair.target(), 1, Integer::sum);
        Comparator<String> shortName = Comparator.comparingInt(String::length).thenComparing(String::compareTo);
        String target = inbound.keySet().stream()
            .min(Comparator.<String>comparingInt(inbound::get).reversed().thenComparing(shortName)).orElseThrow();
        List<Caller> examples = edges.values().stream().filter(e -> target.equals(e.pair.target))
            .sorted(Comparator.comparing(e -> e.pair.source, shortName)).limit(2)
            .map(e -> new Caller(e.pair.source, e.location, e.basis)).toList();
        return new Example(target, inbound.get(target), examples);
    }

    private static String resolve(JsonNode call, Map<String, List<IrEvidenceIndex.Endpoint>> routes) {
        String kind = text(call.path("metadata"), "target");
        if (kind != null && !Set.of("backend", "internal").contains(key(kind))) return null;
        String target = text(call, "targetMicroservice");
        if (target != null) return target;
        if (!"RestCall".equals(text(call, "type"))) return null;
        String method = text(call, "httpMethod");
        String path = text(call, "url");
        if (method == null || path == null || !RELATIVE_PATH.matcher(path).matches()) return null;
        String verb = method.toUpperCase(Locale.ROOT);
        if (!VERBS.contains(verb)) return null;
        List<IrEvidenceIndex.Endpoint> matches = routes.getOrDefault(verb + " " + path, List.of());
        // Check uniqueness before rejecting self-calls: a local and remote match is ambiguous.
        if (matches.size() != 1) return null;
        return matches.get(0).service();
    }

    private static void add(Map<Pair, Edge> edges, Map<String, List<IrEvidenceIndex.Service>> services,
                            String source, String target, String location, String basis) {
        if (!known(services, source) || !known(services, target) || source.equals(target)) return;
        Pair pair = new Pair(source, target);
        edges.putIfAbsent(pair, new Edge(pair, location, basis));
    }

    private static boolean known(Map<String, List<IrEvidenceIndex.Service>> services, String value) {
        if (value == null) return false;
        var named = services.get(key(value));
        return named != null && named.size() == 1 && named.get(0).name().equals(value);
    }

    private static String text(JsonNode node, String field) {
        JsonNode value = node.path(field);
        return value.isTextual() && !value.asText().isBlank() ? value.asText() : null;
    }

    private static String key(String value) { return value.trim().toLowerCase(Locale.ROOT); }

    List<EvidenceItem> rows(Set<String> names, String version, String commit, Instant time, int limit) {
        Set<Edge> selected = new LinkedHashSet<>();
        for (String name : names) {
            for (Edge edge : byService.getOrDefault(name, List.of())) {
                if (names.size() > 1 && !(names.contains(key(edge.pair.source)) && names.contains(key(edge.pair.target)))) continue;
                selected.add(edge);
                if (selected.size() == limit) break;
            }
            if (selected.size() == limit) break;
        }
        List<EvidenceItem> rows = new ArrayList<>();
        for (Edge edge : selected) {
            String source = edge.pair.source;
            String target = edge.pair.target;
            EvidenceItem row = new EvidenceItem();
            row.setArtifactType(EvidenceArtifactType.DEPENDENCY);
            row.setArtifactId("ir:" + (version == null ? "unknown" : version) + ":dependency:" + edge.location);
            row.setArtifactVersion(version);
            row.setCommitId(commit);
            row.setTimestamp(time);
            row.setLocationHint(edge.location);
            row.setServiceName(source);
            row.setEntityName(target);
            row.setEntityType("STATIC_DEPENDENCY");
            row.setConfidenceSource("ir-static-dependency");
            row.setContentText("Static direct dependency " + source + " -> " + target + " (" + edge.basis
                + "). Runtime traffic is unverified.");
            rows.add(row);
        }
        return rows;
    }
}
