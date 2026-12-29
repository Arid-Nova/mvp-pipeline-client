package edu.baylor.ecs.cloudhubs.chatbot;

import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotHealthResponse;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotContextRefreshRequest;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotContextRefreshResponse;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotQueryRequest;
import edu.baylor.ecs.cloudhubs.chatbot.model.ChatbotResponse;
import edu.baylor.ecs.cloudhubs.chatbot.runtime.LocalLlmException;
import edu.baylor.ecs.cloudhubs.chatbot.service.ChatContextService;
import edu.baylor.ecs.cloudhubs.chatbot.service.ChatbotHealthService;
import edu.baylor.ecs.cloudhubs.chatbot.service.ChatbotQueryService;
import edu.baylor.ecs.cloudhubs.chatbot.service.IrCacheMissException;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;
import jakarta.validation.Valid;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@RestController
@RequestMapping("/chatbot")
public class ChatbotController {
    private static final Logger log = LoggerFactory.getLogger(ChatbotController.class);

    private final ChatbotHealthService chatbotHealthService;
    private final ChatbotQueryService chatbotQueryService;
    private final ChatContextService chatContextService;

    public ChatbotController(
        ChatbotHealthService chatbotHealthService,
        ChatbotQueryService chatbotQueryService,
        ChatContextService chatContextService
    ) {
        this.chatbotHealthService = chatbotHealthService;
        this.chatbotQueryService = chatbotQueryService;
        this.chatContextService = chatContextService;
    }

    @ExceptionHandler(IrCacheMissException.class)
    public ResponseEntity<Map<String, String>> irCacheMiss() {
        return ResponseEntity.status(HttpStatus.CONFLICT).header("Cache-Control", "no-store")
            .body(Map.of("code", "IR_CACHE_MISS"));
    }

    @GetMapping("/health")
    public ChatbotHealthResponse health() {
        return chatbotHealthService.health();
    }

    @PostMapping("/query")
    public ResponseEntity<ChatbotResponse> query(@Valid @RequestBody ChatbotQueryRequest request) {
        String requestId = chatbotQueryService.generateRequestId();
        long start = System.currentTimeMillis();
        try {
            ChatbotResponse response = chatbotQueryService.query(request, requestId);
            response.setRequestId(requestId);
            log.info(
                "chatbot.query.response_completed requestId={} provider={} model={} latencyMs={} flags={}",
                requestId,
                response.getProvider(),
                response.getModel(),
                response.getProcessingTimeMs(),
                response.getFlags()
            );
            return ResponseEntity.ok().header("Cache-Control", "no-store").body(response);
        } catch (LocalLlmException ex) {
            ChatbotResponse response = chatbotQueryService.unavailableResponse(request, ex, requestId);
            long latencyMs = System.currentTimeMillis() - start;
            response.setProcessingTimeMs(latencyMs);
            log.warn(
                "chatbot.query.response_failed requestId={} provider={} model={} latencyMs={} flags={} errorClass={}",
                requestId,
                response.getProvider(),
                response.getModel(),
                latencyMs,
                response.getFlags(),
                ex.getClass().getSimpleName()
            );
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(response);
        }
    }

    @PostMapping("/context/refresh")
    public ResponseEntity<ChatbotContextRefreshResponse> refreshContext(@RequestBody(required = false) ChatbotContextRefreshRequest request) {
        ChatbotContextRefreshResponse response = chatContextService.refreshContext(request == null ? null : request.getContext());
        if (response.isSuccess()) {
            return ResponseEntity.ok().header("Cache-Control", "no-store").body(response);
        }
        return ResponseEntity.status(HttpStatus.BAD_REQUEST).body(response);
    }
}
