package edu.baylor.ecs.cloudhubs.chatbot.model;

import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

@Getter
@Setter
@NoArgsConstructor
public class CitationItem {
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private String evidenceLabel;
    private String artifactType;
    private String artifactId;
    private String artifactName;
    private String locationHint;
    private String version;
    private String summary;

    public CitationItem(String artifactType, String artifactId, String artifactName,
                        String locationHint, String version, String summary) {
        this.artifactType = artifactType;
        this.artifactId = artifactId;
        this.artifactName = artifactName;
        this.locationHint = locationHint;
        this.version = version;
        this.summary = summary;
    }
}
