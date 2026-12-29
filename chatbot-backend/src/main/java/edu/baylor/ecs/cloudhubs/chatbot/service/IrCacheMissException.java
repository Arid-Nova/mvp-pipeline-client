package edu.baylor.ecs.cloudhubs.chatbot.service;

/** A request bearing a handle must never silently fall back to a different IR version. */
public final class IrCacheMissException extends RuntimeException {
    public IrCacheMissException() {
        super("The IR index is unavailable for this context. Resubmit the IR without a cache token.");
    }
}
