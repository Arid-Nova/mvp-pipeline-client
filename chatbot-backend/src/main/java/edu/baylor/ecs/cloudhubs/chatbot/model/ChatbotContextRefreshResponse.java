package edu.baylor.ecs.cloudhubs.chatbot.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Getter
@Setter
@NoArgsConstructor
@AllArgsConstructor
public class ChatbotContextRefreshResponse {
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private String irCacheToken;
    private boolean success;
    private Map<String, Long> refreshedArtifactCountsByType = new LinkedHashMap<>();
    private List<String> unavailableProviders = new ArrayList<>();
    private Instant refreshedAt;
    private String refreshVersion;
    private String message;
    private boolean staleContext;
}
