package edu.baylor.ecs.cloudhubs.chatbot.service;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceArtifactType;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

class IrContextIndexTest {

    private static final ObjectMapper OBJECT_MAPPER = new ObjectMapper();

    @Test
    void indexesAllFortyServicesAndNestedEntitiesWithoutTruncation() throws Exception {
        String services = IntStream.rangeClosed(1, 40)
            .mapToObj(index -> """
                {
                  "name": "service-%d",
                  "controllers": [{
                    "id": "controller-%d",
                    "name": "Controller%d",
                    "path": "/service-%d/controller",
                    "methods": [{
                      "id": "method-%d",
                      "name": "handle%d",
                      "httpMethod": "GET",
                      "url": "/service-%d/items",
                      "methodCalls": [{"name": "lookup", "objectName": "Repository%d", "objectType": "Repository"}]
                    }]
                  }],
                  "services": [],
                  "feignClients": [{"name": "service-%d", "serviceName": "service-%d"}]
                }
                """.formatted(index, index, index, index, index, index, index, index, index, index))
            .collect(java.util.stream.Collectors.joining(","));
        JsonNode ir = OBJECT_MAPPER.readTree("""
            {"name":"TrainTicket","commitID":"train-commit","microservices":[%s]}
            """.formatted(services));

        IrContextIndex index = IrContextIndex.build(ir, "ir-train-ticket");

        assertThat(index.getSystemName()).isEqualTo("TrainTicket");
        assertThat(index.getEntries())
            .filteredOn(item -> item.getEntityType().equals("MICROSERVICE"))
            .hasSize(40);
        assertThat(index.getByService("service-40"))
            .anyMatch(item -> item.getEntityType().equals("CONTROLLER"))
            .anyMatch(item -> item.getEntityType().equals("METHOD"))
            .anyMatch(item -> item.getArtifactType() == EvidenceArtifactType.ENDPOINT);
        assertThat(index.getById("ir:ir-train-ticket:service:service-40")).isNotNull();

        assertThat(index.getOutgoingDependencies("service-1"))
            .anyMatch(item -> item.getEntityType().equals("METHOD_CALL"));
        assertThat(index.getIncomingDependencies("service-1"))
            .anyMatch(item -> item.getEntityType().equals("SERVICE_DEPENDENCY"));
    }

    @Test
    void returnsAnEmptyIndexForInvalidIrRoots() {
        assertThat(IrContextIndex.build(null, "ir-1").getEntries()).isEmpty();
        assertThat(IrContextIndex.build(OBJECT_MAPPER.createArrayNode(), "ir-1").getEntries()).isEmpty();
    }
}