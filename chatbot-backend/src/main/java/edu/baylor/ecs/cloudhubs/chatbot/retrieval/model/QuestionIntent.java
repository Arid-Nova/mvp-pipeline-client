package edu.baylor.ecs.cloudhubs.chatbot.retrieval.model;

public enum QuestionIntent {
    ARCHITECTURE_TOPOLOGY,
    SERVICE_LOOKUP,
    WORKFLOW_RESULT,
    ENDPOINT_LOOKUP,
    DEPENDENCY,
    UNSUPPORTED_SPECULATIVE;

    public boolean requiresEvidence() {
        return this == WORKFLOW_RESULT || this == ARCHITECTURE_TOPOLOGY || this == DEPENDENCY || this == ENDPOINT_LOOKUP;
    }
}
