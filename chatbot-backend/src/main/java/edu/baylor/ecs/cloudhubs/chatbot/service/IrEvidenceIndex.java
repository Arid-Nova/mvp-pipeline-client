package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Read-only projection of a single IR snapshot. No JSON tree or mutable EvidenceItem is retained.
 * Build postings over the entire tree before applying any question-specific result limit.
 */
final class IrEvidenceIndex {
    private static final Pattern NAME_TOKEN = Pattern.compile("[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\\.[a-zA-Z0-9_-]+)*");

    record Endpoint(String service, String method, String path, String controller,
                    String methodName, String sourcePath) {}
    record Service(String name, String path, int controllers, List<Endpoint> endpoints) {}

    private final String version;
    private final String system;
    private final String commit;
    private final Instant timestamp = Instant.now();
    private final List<Service> services;
    private final Map<String, List<Service>> byName;
    private final Map<String, List<Endpoint>> byRoute;
    private final IrDependencyIndex dependencies;
    private final long estimatedBytes;

    IrEvidenceIndex(JsonNode root, String version) {
        this.version = version;
        this.system = root == null ? null : text(root, "name");
        String commitId = root == null ? null : text(root, "commitID");
        this.commit = root == null || commitId != null ? commitId : text(root, "commitId");
        List<Service> all = new ArrayList<>();
        Map<String, List<Service>> names = new HashMap<>();
        Map<String, List<Endpoint>> routes = new HashMap<>();
        // Weight includes allowances for records, lists, map entries, normalized keys and
        // UTF-16 strings. Shared controller fields are deliberately charged per endpoint.
        long weight = 1024L + textBytes(version, system, commit);
        if (root != null && root.path("microservices").isArray()) {
            for (JsonNode node : root.path("microservices")) {
                String name = text(node, "name");
                if (name == null) continue;
                JsonNode controllers = node.path("controllers");
                List<Endpoint> endpoints = new ArrayList<>();
                if (controllers.isArray()) {
                    for (JsonNode controller : controllers) {
                        if (!controller.path("methods").isArray()) continue;
                        String owner = text(controller, "name");
                        String source = text(controller, "path");
                        for (JsonNode member : controller.path("methods")) {
                            String verb = text(member, "httpMethod");
                            String path = text(member, "url");
                            if (verb == null || path == null) continue;
                            Endpoint ep = new Endpoint(name, verb.toUpperCase(Locale.ROOT), path,
                                owner, text(member, "name"), source);
                            endpoints.add(ep);
                            // Normalize the HTTP verb only. /Users and /users can be different routes.
                            routes.computeIfAbsent(path, ignored -> new ArrayList<>()).add(ep);
                            routes.computeIfAbsent(ep.method() + " " + path, ignored -> new ArrayList<>()).add(ep);
                            weight += 1024L + textBytes(owner, source, ep.methodName())
                                + 4L * textBytes(path, ep.method());
                        }
                    }
                }
                Service service = new Service(name, text(node, "path"),
                    controllers.isArray() ? controllers.size() : 0, List.copyOf(endpoints));
                all.add(service);
                names.computeIfAbsent(key(name), ignored -> new ArrayList<>()).add(service);
                weight += 640L + 3L * textBytes(name) + textBytes(service.path());
            }
        }
        this.services = List.copyOf(all);
        this.byName = freeze(names);
        this.byRoute = freeze(routes);
        this.dependencies = new IrDependencyIndex(root, byName, byRoute);
        this.estimatedBytes = weight + dependencies.estimatedBytes();
    }

    boolean isEmpty() { return services.isEmpty(); }
    long estimatedBytes() { return estimatedBytes; }

    List<EvidenceItem> lookup(String question, List<String> entities, String selectedService,
                              boolean includeEndpoints, boolean count, boolean dependency, int limit) {
        if (count) return materialize(services, false, Integer.MAX_VALUE);
        String selected = selectedService == null || selectedService.isBlank() ? null : key(selectedService);
        if (selected != null && !byName.containsKey(selected)) return List.of();

        Set<String> names = new LinkedHashSet<>();
        Set<String> routes = new LinkedHashSet<>();
        Set<String> methodPaths = new LinkedHashSet<>();
        for (String entity : entities) {
            String value = key(entity);
            if (value.startsWith("/")) routes.add(entity.trim());
            else if (value.contains(" /")) {
                int slash = entity.indexOf('/');
                methodPaths.add(entity.substring(0, slash).trim().toUpperCase(Locale.ROOT) + " " + entity.substring(slash).trim());
            } else if (byName.containsKey(value)) names.add(value);
            else if (value.contains("service") && NAME_TOKEN.matcher(value).matches()
                && (includeEndpoints || dependency)) return List.of();
        }
        // Some IRs name services "workers" or "order-api" without a "service" affix.
        // A dependency question may mix both naming schemes, as in "Does client call order-service?".
        if ((entities.isEmpty() || (dependency && routes.isEmpty() && methodPaths.isEmpty()))
            && question != null && !"refresh context evidence".equals(question)) {
            var tokens = NAME_TOKEN.matcher(question);
            while (tokens.find()) {
                String value = key(tokens.group());
                if (byName.containsKey(value)) names.add(value);
            }
        }
        if (dependency) {
            if (names.isEmpty()) return List.of();
            var rows = dependencies.rows(names, version, commit, timestamp, limit);
            for (String name : names) {
                if (rows.size() >= limit) break;
                var owners = byName.get(name);
                if (owners.size() == 1) rows.add(serviceEvidence(owners.get(0)));
            }
            return rows;
        }
        // Entity extraction returns both "GET /orders" and "/orders". Do not reintroduce
        // every verb for that URL when a specific one was requested.
        if (includeEndpoints && (!methodPaths.isEmpty() || !routes.isEmpty())) {
            for (String request : methodPaths) routes.remove(request.substring(request.indexOf('/')));
            methodPaths.addAll(routes);
            return matchingRoutes(methodPaths, selected == null ? names : Set.of(selected), limit);
        }
        if (!names.isEmpty()) {
            List<Service> matches = new ArrayList<>();
            for (String name : names) matches.addAll(byName.get(name));
            return materialize(matches, includeEndpoints, limit);
        }
        return materialize(services, includeEndpoints, limit);
    }

    private List<EvidenceItem> matchingRoutes(Set<String> routes, Set<String> names, int limit) {
        List<EvidenceItem> items = new ArrayList<>();
        Set<String> owners = new LinkedHashSet<>();
        for (String route : routes) {
            for (Endpoint ep : byRoute.getOrDefault(route, List.of())) {
                String owner = key(ep.service());
                if (!names.isEmpty() && !names.contains(owner)) continue;
                if (owners.add(owner) && items.size() + 1 < limit) {
                    items.add(serviceEvidence(byName.get(owner).get(0)));
                }
                items.add(IrEvidenceMapper.buildEndpointEvidence(version, commit, ep, timestamp));
                if (items.size() >= limit) return items;
            }
        }
        return items;
    }

    List<EvidenceItem> all(boolean includeEndpoints, int limit) {
        return materialize(services, includeEndpoints, limit);
    }

    private List<EvidenceItem> materialize(List<Service> candidates, boolean includeEndpoints, int limit) {
        List<EvidenceItem> items = new ArrayList<>();
        for (Service service : candidates) {
            if (items.size() >= limit) break;
            items.add(serviceEvidence(service));
            if (!includeEndpoints) continue;
            for (Endpoint ep : service.endpoints()) {
                if (items.size() >= limit) break;
                items.add(IrEvidenceMapper.buildEndpointEvidence(version, commit, ep, timestamp));
            }
        }
        return items;
    }

    private EvidenceItem serviceEvidence(Service service) {
        return IrEvidenceMapper.buildServiceEvidence(version, commit, system, service.name(),
            service.path(), service.controllers(), service.endpoints().size(), timestamp);
    }

    private static <T> Map<String, List<T>> freeze(Map<String, List<T>> map) {
        map.replaceAll((key, value) -> List.copyOf(value));
        return Map.copyOf(map);
    }

    private static String key(String text) {
        return text.trim().toLowerCase(Locale.ROOT);
    }

    private static String text(JsonNode node, String field) {
        String value = node.path(field).asText(null);
        return value == null || value.isBlank() ? null : value;
    }

    static long textBytes(String... values) {
        long bytes = 0;
        for (String value : values) if (value != null) bytes += 2L * value.length();
        return bytes;
    }
}
