package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Complete, deterministic in-memory index of the entities and dependency links in one IR. */
final class IrContextIndex {

    private final String systemName;
    private final String commitId;
    private final List<EvidenceItem> entries;
    private final Map<String, EvidenceItem> entriesById;
    private final Map<String, List<EvidenceItem>> entriesByService;
    private final Map<String, List<EvidenceItem>> outgoingDependenciesByService;
    private final Map<String, List<EvidenceItem>> incomingDependenciesByTarget;

    private IrContextIndex(
        String systemName,
        String commitId,
        List<EvidenceItem> entries,
        Map<String, EvidenceItem> entriesById,
        Map<String, List<EvidenceItem>> entriesByService,
        Map<String, List<EvidenceItem>> outgoingDependenciesByService,
        Map<String, List<EvidenceItem>> incomingDependenciesByTarget
    ) {
        this.systemName = systemName;
        this.commitId = commitId;
        this.entries = List.copyOf(entries);
        this.entriesById = Collections.unmodifiableMap(new LinkedHashMap<>(entriesById));
        this.entriesByService = immutableLists(entriesByService);
        this.outgoingDependenciesByService = immutableLists(outgoingDependenciesByService);
        this.incomingDependenciesByTarget = immutableLists(incomingDependenciesByTarget);
    }

    static IrContextIndex build(JsonNode irRoot, String irVersionLabel) {
        List<EvidenceItem> entries = new ArrayList<>();
        Map<String, EvidenceItem> entriesById = new LinkedHashMap<>();
        Map<String, List<EvidenceItem>> entriesByService = new LinkedHashMap<>();
        Map<String, List<EvidenceItem>> outgoing = new LinkedHashMap<>();
        Map<String, List<EvidenceItem>> incoming = new LinkedHashMap<>();

        if (irRoot == null || !irRoot.isObject() || !irRoot.path("microservices").isArray()) {
            return new IrContextIndex(null, null, entries, entriesById, entriesByService, outgoing, incoming);
        }

        String systemName = textOrNull(irRoot.get("name"));
        String commitId = textOrNull(irRoot.get("commitID"));
        String version = hasText(irVersionLabel) ? irVersionLabel : systemName;
        Instant indexedAt = Instant.now();
        Map<String, String> ownerByTypeName = new LinkedHashMap<>();
        List<EvidenceItem> dependencyEntries = new ArrayList<>();

        int servicePosition = 0;
        for (JsonNode service : irRoot.path("microservices")) {
            String serviceName = valueOr(service.path("name").asText(null), "service-" + servicePosition);
            String serviceId = "ir:" + safe(version) + ":service:" + safe(serviceName);
            addEntry(entries, entriesById, entriesByService, entity(
                EvidenceArtifactType.IR, serviceId, "MICROSERVICE", serviceName, serviceName,
                service.path("path").asText(null), commitId, service, indexedAt));
            addOwner(ownerByTypeName, serviceName, serviceName);

            JsonNode controllers = service.path("controllers");
            int controllerPosition = 0;
            if (controllers.isArray()) {
                for (JsonNode controller : controllers) {
                    String controllerName = valueOr(controller.path("name").asText(null), "controller-" + controllerPosition);
                    String controllerId = serviceId + ":controller:" + safe(controller.path("id").asText(controllerName));
                    addEntry(entries, entriesById, entriesByService, entity(
                        EvidenceArtifactType.SERVICE, controllerId, "CONTROLLER", controllerName, serviceName,
                        controller.path("path").asText(null), commitId, controller, indexedAt));
                    addOwner(ownerByTypeName, controllerName, serviceName);
                    indexMethods(controller.path("methods"), controllerId, controllerName, serviceName, version,
                        commitId, indexedAt, entries, entriesById, entriesByService, dependencyEntries);
                    controllerPosition++;
                }
            }

            JsonNode serviceClasses = service.path("services");
            int classPosition = 0;
            if (serviceClasses.isArray()) {
                for (JsonNode serviceClass : serviceClasses) {
                    String className = valueOr(serviceClass.path("name").asText(null), "service-class-" + classPosition);
                    String classId = serviceId + ":class:" + safe(serviceClass.path("id").asText(className));
                    addEntry(entries, entriesById, entriesByService, entity(
                        EvidenceArtifactType.SERVICE, classId, "SERVICE_CLASS", className, serviceName,
                        serviceClass.path("path").asText(null), commitId, serviceClass, indexedAt));
                    addOwner(ownerByTypeName, className, serviceName);
                    indexMethods(serviceClass.path("methods"), classId, className, serviceName, version,
                        commitId, indexedAt, entries, entriesById, entriesByService, dependencyEntries);
                    classPosition++;
                }
            }

            indexDeclaredDependencies(service.path("feignClients"), serviceId, serviceName, version, commitId,
                indexedAt, dependencyEntries);
            servicePosition++;
        }

        for (EvidenceItem dependency : dependencyEntries) {
            String sourceService = dependency.getServiceName();
            String targetName = dependency.getStructuredPayload().path("targetName").asText(null);
            String targetType = dependency.getStructuredPayload().path("targetType").asText(null);
            String targetService = firstNonBlank(ownerByTypeName.get(targetName), ownerByTypeName.get(targetType));
            JsonNode targetPayload = dependency.getStructuredPayload();
            if (targetPayload instanceof ObjectNode targetObject) {
                if (targetService == null) {
                    targetObject.putNull("targetService");
                } else {
                    targetObject.put("targetService", targetService);
                }
            }
            entries.add(dependency);
            entriesById.put(dependency.getArtifactId(), dependency);
            entriesByService.computeIfAbsent(key(sourceService), ignored -> new ArrayList<>()).add(dependency);
            outgoing.computeIfAbsent(key(sourceService), ignored -> new ArrayList<>()).add(dependency);
            incoming.computeIfAbsent(key(targetService == null ? targetName : targetService), ignored -> new ArrayList<>()).add(dependency);
        }

        return new IrContextIndex(systemName, commitId, entries, entriesById, entriesByService, outgoing, incoming);
    }

    String getSystemName() {
        return systemName;
    }

    String getCommitId() {
        return commitId;
    }

    List<EvidenceItem> getEntries() {
        return entries;
    }

    EvidenceItem getById(String id) {
        return entriesById.get(id);
    }

    List<EvidenceItem> getByService(String serviceName) {
        return entriesByService.getOrDefault(key(serviceName), List.of());
    }

    List<EvidenceItem> getOutgoingDependencies(String serviceName) {
        return outgoingDependenciesByService.getOrDefault(key(serviceName), List.of());
    }

    List<EvidenceItem> getIncomingDependencies(String serviceOrTargetName) {
        return incomingDependenciesByTarget.getOrDefault(key(serviceOrTargetName), List.of());
    }

    List<EvidenceItem> getEntriesByEntityType(String entityType) {
        if (!hasText(entityType)) {
            return List.of();
        }
        List<EvidenceItem> matches = new ArrayList<>();
        for (EvidenceItem entry : entries) {
            if (entityType.equalsIgnoreCase(entry.getEntityType())) {
                matches.add(entry);
            }
        }
        return List.copyOf(matches);
    }

    private static void indexMethods(
        JsonNode methods,
        String parentId,
        String parentName,
        String serviceName,
        String version,
        String commitId,
        Instant indexedAt,
        List<EvidenceItem> entries,
        Map<String, EvidenceItem> entriesById,
        Map<String, List<EvidenceItem>> entriesByService,
        List<EvidenceItem> dependencyEntries
    ) {
        if (!methods.isArray()) {
            return;
        }
        int position = 0;
        for (JsonNode method : methods) {
            String methodName = valueOr(method.path("name").asText(null), "method-" + position);
            String methodId = parentId + ":method:" + safe(method.path("id").asText(methodName));
            String methodEntityName = parentName + "." + methodName;
            addEntry(entries, entriesById, entriesByService, entity(
                EvidenceArtifactType.SERVICE, methodId, "METHOD", methodEntityName, serviceName,
                method.path("id").asText(null), commitId, method, indexedAt));

            String httpMethod = method.path("httpMethod").asText(null);
            String url = method.path("url").asText(null);
            if (hasText(httpMethod) && hasText(url)) {
                String endpointId = "ir:" + safe(version) + ":endpoint:" + safe(serviceName) + ":"
                    + safe(httpMethod.toUpperCase(Locale.ROOT)) + ":" + safe(url);
                addEntry(entries, entriesById, entriesByService, entity(
                    EvidenceArtifactType.ENDPOINT, endpointId, "ENDPOINT", methodEntityName, serviceName,
                    url, commitId, method, indexedAt));
                EvidenceItem endpoint = entriesById.get(endpointId);
                endpoint.setHttpMethod(httpMethod.toUpperCase(Locale.ROOT));
                endpoint.setEndpointPath(url);
            }

            JsonNode calls = method.path("methodCalls");
            if (calls.isArray()) {
                int callPosition = 0;
                for (JsonNode call : calls) {
                    String targetName = firstNonBlank(call.path("objectName").asText(null), call.path("name").asText(null));
                    String targetType = call.path("objectType").asText(null);
                    JsonNode relation = call.deepCopy();
                    relation = relation.isObject() ? relation : relation;
                    ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("sourceMethodId", methodId);
                    ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("targetName", targetName);
                    ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("targetType", targetType);
                    dependencyEntries.add(entity(
                        EvidenceArtifactType.DEPENDENCY,
                        "ir:" + safe(version) + ":dependency:" + safe(serviceName) + ":" + safe(methodId) + ":" + callPosition,
                        "METHOD_CALL", firstNonBlank(targetName, targetType, call.path("name").asText(null)), serviceName,
                        methodId, commitId, relation, indexedAt));
                    callPosition++;
                }
            }
            position++;
        }
    }

    private static void indexDeclaredDependencies(
        JsonNode dependencies,
        String serviceId,
        String serviceName,
        String version,
        String commitId,
        Instant indexedAt,
        List<EvidenceItem> dependencyEntries
    ) {
        if (!dependencies.isArray()) {
            return;
        }
        int position = 0;
        for (JsonNode dependency : dependencies) {
            String targetName = firstNonBlank(
                dependency.path("serviceName").asText(null),
                dependency.path("name").asText(null),
                dependency.path("artifactId").asText(null));
            JsonNode relation = dependency.deepCopy();
            if (relation.isObject()) {
                ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("sourceService", serviceName);
                ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("targetName", targetName);
                ((com.fasterxml.jackson.databind.node.ObjectNode) relation).put("direction", "OUTGOING");
            }
            dependencyEntries.add(entity(
                EvidenceArtifactType.DEPENDENCY,
                "ir:" + safe(version) + ":dependency:" + safe(serviceName) + ":feign:" + position,
                "SERVICE_DEPENDENCY", targetName, serviceName, serviceId, commitId, relation, indexedAt));
            position++;
        }
    }

    private static EvidenceItem entity(
        EvidenceArtifactType artifactType,
        String id,
        String entityType,
        String entityName,
        String serviceName,
        String location,
        String commitId,
        JsonNode payload,
        Instant indexedAt
    ) {
        EvidenceItem item = new EvidenceItem();
        item.setArtifactType(artifactType);
        item.setArtifactId(id);
        item.setArtifactVersion(commitId);
        item.setCommitId(commitId);
        item.setEntityType(entityType);
        item.setEntityName(entityName);
        item.setServiceName(serviceName);
        item.setLocationHint(location);
        item.setSourcePath(location);
        item.setContentText(entityType + " " + valueOr(entityName, "unnamed") + " in service " + valueOr(serviceName, "unknown"));
        item.setConfidenceSource("ir-context-direct");
        item.setSupportStrength(1.0);
        item.setStructuredPayload(payload == null ? null : payload.deepCopy());
        item.setTimestamp(indexedAt);
        return item;
    }

    private static void addEntry(
        List<EvidenceItem> entries,
        Map<String, EvidenceItem> entriesById,
        Map<String, List<EvidenceItem>> entriesByService,
        EvidenceItem item
    ) {
        entries.add(item);
        entriesById.put(item.getArtifactId(), item);
        entriesByService.computeIfAbsent(key(item.getServiceName()), ignored -> new ArrayList<>()).add(item);
    }

    private static void addOwner(Map<String, String> owners, String name, String serviceName) {
        if (hasText(name)) {
            owners.putIfAbsent(key(name), serviceName);
        }
    }

    private static Map<String, List<EvidenceItem>> immutableLists(Map<String, List<EvidenceItem>> source) {
        Map<String, List<EvidenceItem>> copy = new LinkedHashMap<>();
        source.forEach((key, value) -> copy.put(key, List.copyOf(value)));
        return Collections.unmodifiableMap(copy);
    }

    private static String textOrNull(JsonNode node) {
        return node == null || node.isNull() ? null : node.asText(null);
    }

    private static boolean hasText(String value) {
        return value != null && !value.isBlank();
    }

    private static String valueOr(String value, String fallback) {
        return hasText(value) ? value : fallback;
    }

    private static String firstNonBlank(String... values) {
        for (String value : values) {
            if (hasText(value)) {
                return value;
            }
        }
        return null;
    }

    private static String safe(String value) {
        return hasText(value) ? value.trim().replaceAll("[^A-Za-z0-9._/-]", "_") : "unknown";
    }

    private static String key(String value) {
        return hasText(value) ? value.trim().toLowerCase(Locale.ROOT) : "";
    }
}