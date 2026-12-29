package edu.baylor.ecs.cloudhubs.chatbot.retrieval;

import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceItem;

import java.util.ArrayList;
import java.util.Objects;
import java.util.List;

/** Group a broad service inventory into citable batches, retaining each name and endpoint count. */
final class IrInventory {
    private static final int BATCH_SIZE = 12;

    private IrInventory() {}

    static List<EvidenceItem> compact(List<EvidenceItem> candidates) {
        List<EvidenceItem> services = candidates.stream()
            .filter(e -> "ir-context-direct".equals(e.getConfidenceSource()) && e.getEndpointCount() != null
                && "MICROSERVICE".equals(e.getEntityType()) && e.getServiceName() != null)
            .toList();
        if (services.size() < BATCH_SIZE) return candidates;
        EvidenceItem source = services.get(0);
        if (services.stream().anyMatch(e -> !Objects.equals(e.getArtifactVersion(), source.getArtifactVersion())
            || !Objects.equals(e.getCommitId(), source.getCommitId()))) return candidates;
        List<EvidenceItem> compact = new ArrayList<>();
        // Do not mix snapshots or imply that absent graph edges can be derived from counts.
        for (int start = 0; start < services.size(); start += BATCH_SIZE) {
            int end = Math.min(start + BATCH_SIZE, services.size());
            List<String> rows = new ArrayList<>();
            for (EvidenceItem e : services.subList(start, end)) {
                rows.add(e.getServiceName() + " (" + e.getEndpointCount() + ")");
            }
            String range = (start + 1) + "-" + end;
            EvidenceItem batch = new EvidenceItem();
            batch.setArtifactType(EvidenceArtifactType.IR);
            batch.setArtifactId("ir:" + source.getArtifactVersion() + ":inventory:" + range);
            batch.setArtifactVersion(source.getArtifactVersion());
            batch.setCommitId(source.getCommitId());
            batch.setTimestamp(source.getTimestamp());
            batch.setEntityType("SERVICE_INVENTORY");
            batch.setEntityName("IR services " + range);
            batch.setLocationHint("microservices");
            batch.setConfidenceSource("ir-inventory");
            batch.setContentText("Services (HTTP endpoint count) in this IR selection: " + String.join(", ", rows));
            compact.add(batch);
        }
        candidates.stream().filter(e -> e.getArtifactType() != EvidenceArtifactType.CONTEXT_METADATA
            && e.getEndpointCount() == null).forEach(compact::add);
        return compact;
    }
}
