package edu.baylor.ecs.cloudhubs.chatbot.runtime.model;

import java.util.Map;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

@Getter
@Setter
@NoArgsConstructor
public class LocalLlmResult {
    private String text;
    private String model;
    private String provider;
    private Integer rawStatus;
    private String finishReason;
    private Map<String, Long> metrics = Map.of();

    public LocalLlmResult(String text, String model, String provider, Integer rawStatus, String finishReason) {
        this.text = text;
        this.model = model;
        this.provider = provider;
        this.rawStatus = rawStatus;
        this.finishReason = finishReason;
    }
}
