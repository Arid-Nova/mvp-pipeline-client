package edu.baylor.ecs.cloudhubs.chatbot.service;

import com.fasterxml.jackson.databind.JsonNode;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.time.Instant;
import java.util.List;
import java.util.Locale;

/**
 * Maps a raw IR JSON tree (as returned by backend's {@code /ir/versions} and {@code /ir}
 * endpoints) into {@link EvidenceItem}s: one {@code IR}-typed item per microservice and one
 * {@code ENDPOINT}-typed item per controller method that carries an {@code httpMethod}/{@code url}
 * pair. Pure/stateless so it can be unit tested without any HTTP dependency.
 */
final class IrEvidenceMapper {

    static final int DEFAULT_MAX_EVIDENCE_ITEMS = 400;

    private IrEvidenceMapper() {
    }

    static List<EvidenceItem> mapIrToEvidence(JsonNode irRoot, String irVersionLabel) {
        return mapIrToEvidence(irRoot, irVersionLabel, DEFAULT_MAX_EVIDENCE_ITEMS, true);
    }

    static List<EvidenceItem> mapIrToEvidence(JsonNode irRoot, String irVersionLabel, int maxItems) {
        return mapIrToEvidence(irRoot, irVersionLabel, maxItems, true);
    }

    /**
     * @param includeEndpoints whether to emit per-method ENDPOINT evidence at all. Real systems
     *     can have far more endpoints than services (e.g. TrainTicket: ~260 endpoints across 45
     *     services); ENDPOINT evidence ranks higher than IR evidence in {@code HybridRetriever},
     *     so for broad questions with no specific service/endpoint mentioned, flooding the pool
     *     with endpoints crowds IR (microservice-level) evidence out of the context budget
     *     entirely. Callers should only request endpoints when the question is actually
     *     endpoint-scoped.
     */
    static List<EvidenceItem> mapIrToEvidence(JsonNode irRoot, String irVersionLabel, int maxItems, boolean includeEndpoints) {
        return new IrEvidenceIndex(irRoot, irVersionLabel).all(includeEndpoints, maxItems);
    }

    static EvidenceItem buildServiceEvidence(
        String irVersionLabel, String commitId, String systemName, String serviceName,
        String servicePath, int controllerCount, int endpointCount, Instant timestamp
    ) {
        EvidenceItem item = new EvidenceItem();
        item.setArtifactType(EvidenceArtifactType.IR);
        item.setArtifactId(serviceArtifactId(irVersionLabel, serviceName));
        item.setArtifactVersion(irVersionLabel);
        item.setCommitId(commitId);
        item.setServiceName(serviceName);
        item.setEntityName(serviceName);
        item.setEntityType("MICROSERVICE");
        item.setEndpointCount(endpointCount);
        item.setLocationHint(valueOrNA(servicePath));
        item.setConfidenceSource("ir-context-direct");
        item.setSupportStrength(1.0);
        item.setTimestamp(timestamp);
        item.setContentText(String.format(Locale.ROOT,
            "Microservice '%s' (system=%s) is defined in the IR at path %s with %d controller(s) exposing %d HTTP endpoint(s).",
            serviceName, valueOrNA(systemName), valueOrNA(servicePath), controllerCount, endpointCount));
        return item;
    }

    static EvidenceItem buildEndpointEvidence(
        String irVersionLabel, String commitId, IrEvidenceIndex.Endpoint ep, Instant timestamp
    ) {
        String entityName = joinEntityName(ep.controller(), ep.methodName());
        EvidenceItem item = new EvidenceItem();
        item.setArtifactType(EvidenceArtifactType.ENDPOINT);
        item.setArtifactId(endpointArtifactId(irVersionLabel, ep.service(), ep.method(), ep.path()));
        item.setArtifactVersion(irVersionLabel);
        item.setCommitId(commitId);
        item.setServiceName(ep.service());
        item.setEntityName(entityName);
        item.setEntityType("ENDPOINT");
        item.setEndpointPath(ep.path());
        item.setHttpMethod(ep.method());
        item.setSourcePath(ep.sourcePath());
        item.setLocationHint(ep.path());
        item.setConfidenceSource("ir-context-direct");
        item.setSupportStrength(1.0);
        item.setTimestamp(timestamp);
        item.setContentText(String.format(Locale.ROOT,
            "%s %s is implemented by %s in service '%s' (%s).",
            ep.method(), ep.path(), entityName, ep.service(), valueOrNA(ep.sourcePath())));
        return item;
    }

    private static String serviceArtifactId(String irVersionLabel, String serviceName) {
        return "ir:" + safe(irVersionLabel) + ":service:" + safe(serviceName);
    }

    private static String endpointArtifactId(String irVersionLabel, String serviceName, String httpMethod, String url) {
        return "ir:" + safe(irVersionLabel) + ":endpoint:" + safe(serviceName) + ":" + safe(httpMethod) + ":" + safe(url);
    }

    private static String joinEntityName(String controllerName, String methodName) {
        if (isBlank(controllerName)) {
            return valueOrNA(methodName);
        }
        return controllerName + "." + valueOrNA(methodName);
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static String valueOrNA(String value) {
        return isBlank(value) ? "n/a" : value;
    }

    private static String safe(String value) {
        return isBlank(value) ? "unknown" : value.trim();
    }
}
