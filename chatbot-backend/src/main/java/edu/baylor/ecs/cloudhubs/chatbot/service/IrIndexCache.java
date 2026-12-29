package edu.baylor.ecs.cloudhubs.chatbot.service;

import edu.baylor.ecs.cloudhubs.chatbot.model.EvidenceScope;

import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.function.LongSupplier;

/**
 * Process-local, bounded cache for browser-provided IR projections. No lookup by system name,
 * IR id or other guessable metadata. A token is a bearer capability with a fixed lifetime.
 * Building an index and materializing evidence happen outside the synchronized sections.
 */
final class IrIndexCache {
    private final SecureRandom random = new SecureRandom();
    private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();
    private final int maxEntries;
    private final long maxBytes;
    private final long ttlNanos;
    private final LongSupplier ticker;
    private long usedBytes;

    IrIndexCache() {
        this(64, 32L * 1024 * 1024, Duration.ofMinutes(15), System::nanoTime);
    }

    IrIndexCache(int maxEntries, long maxBytes, Duration ttl, LongSupplier ticker) {
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
        this.ttlNanos = ttl.toNanos();
        this.ticker = ticker;
    }

    /** Oversized IRs still answer the current request without displacing existing indexes. */
    synchronized String register(EvidenceScope scope, IrEvidenceIndex index) {
        Binding binding = Binding.of(scope);
        long weight = index.estimatedBytes() + binding.estimatedBytes();
        long now = ticker.getAsLong();
        expire(now);
        if (weight > maxBytes || maxEntries <= 0 || index.isEmpty()) return null;
        while (entries.size() >= maxEntries || usedBytes + weight > maxBytes) {
            removeOldest();
        }
        byte[] nonce = new byte[32];
        String token;
        do {
            random.nextBytes(nonce);
            token = Base64.getUrlEncoder().withoutPadding().encodeToString(nonce);
        } while (entries.containsKey(token));
        entries.put(token, new Entry(index, binding, now, weight));
        usedBytes += weight;
        return token;
    }

    synchronized IrEvidenceIndex resolve(String token, EvidenceScope scope) {
        expire(ticker.getAsLong());
        Entry entry = token != null && token.length() == 43 ? entries.get(token) : null;
        if (entry == null || !entry.binding().equals(Binding.of(scope))) {
            throw new IrCacheMissException();
        }
        return entry.index();
    }

    // Insertion order equals expiration order. Reads do not extend the token lifetime.
    private void expire(long now) {
        while (!entries.isEmpty() && now - entries.firstEntry().getValue().createdAt() >= ttlNanos) {
            removeOldest();
        }
    }

    private void removeOldest() {
        usedBytes -= entries.pollFirstEntry().getValue().weight();
    }

    private record Entry(IrEvidenceIndex index, Binding binding, long createdAt, long weight) {}

    // UI selection and conversation can change between registration and a follow-up question.
    private record Binding(String system, String ir, String index, String run, String commit) {
        static Binding of(EvidenceScope scope) {
            return scope == null ? new Binding(null, null, null, null, null)
                : new Binding(scope.getSystemName(), scope.getIrId(), scope.getIndexId(),
                    scope.getRunId(), scope.getCommitId());
        }

        long estimatedBytes() {
            return 768L + IrEvidenceIndex.textBytes(system, ir, index, run, commit);
        }
    }
}
