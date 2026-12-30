package edu.baylor.ecs.cloudhubs.chatbot.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.JsonNode;

import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

import java.util.ArrayList;
import java.util.List;

@Getter
@Setter
@NoArgsConstructor
public class ChatbotContext {
    private String systemName;
    private String irId;
    private String indexId;
    private String runId;
    private String commitId;
    private String selectedService;
    private String selectedEndpoint;
    private Boolean expandedScope;
    /** Bounded summaries of completed canvas-card outputs. Never contains raw card state. */
    private List<JsonNode> workflowEvidence = new ArrayList<>();

    /**
     * Optional raw IR JSON the frontend already has in memory for the active canvas node
     * (generated, DB-loaded, or locally uploaded). When present, {@code IrContextProvider}
     * maps it directly instead of calling {@code backend} — this is what makes locally
     * uploaded IRs (never persisted server-side) chatbot-answerable.
     */
    private JsonNode irPayload;

    /** Request-only bearer capability for an indexed inline IR. Omit irPayload when using it. */
    @JsonProperty(access = JsonProperty.Access.WRITE_ONLY)
    private String irCacheToken;

    // Set by the provider for this request only. Clients cannot populate these fields.
    @JsonIgnore
    private String issuedIrCacheToken;
    @JsonIgnore
    private boolean irCacheHit;

    public ChatbotContext(
        String systemName,
        String irId,
        String indexId,
        String runId,
        String commitId,
        String selectedService,
        String selectedEndpoint,
        Boolean expandedScope
    ) {
        this.systemName = systemName;
        this.irId = irId;
        this.indexId = indexId;
        this.runId = runId;
        this.commitId = commitId;
        this.selectedService = selectedService;
        this.selectedEndpoint = selectedEndpoint;
        this.expandedScope = expandedScope;
    }
}
