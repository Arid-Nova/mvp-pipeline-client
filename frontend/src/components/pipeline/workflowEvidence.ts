import type { ChatbotWorkflowEvidence } from "../../services/types";
import type { CardType, NodeData } from "./models";

const MAX_EVIDENCE_RECORDS = 24;
const MAX_SUMMARY_CHARS = 2200;

const RESULT_PATHS: Partial<Record<CardType, string[]>> = {
    COMPONENT_HOLDER: ["componentPayload"],
    FORMAL_VERIFY: ["verificationResult"],
    AEGIS: ["securityReport", "payload.aegisResult", "payload.securityReport"],
    CHANGE_IMPACT: ["changeImpactPayload"],
    SECURITY_REGRESSION: ["regressionPayload"],
    SCENARIO_GENERATE: ["scenarioPayload"],
    VERIFICATION_COMPARISON: ["comparisonResult"],
    PROMPT_GENERATE: ["promptPayload"],
    TEST_GENERATE: ["testSuitePayload"],
    TEST_EXECUTOR: ["testExecutionSummary"],
    FORMAL_VIZ: ["verificationResult", "regressionPayload"],
};

const OMITTED_OUTPUT_FIELD_TOKENS = new Set([
    "log", "logs", "stdout", "stderr", "output", "outputs", "console", "terminal", "trace", "traces", "traceback",
]);
const OMITTED_OUTPUT_FIELD_SUFFIX = /(?:logs?|stdout|stderr|outputs?|console|terminal|traces?|traceback)(?:text|content|data|message|lines|entries)?$/;
const OMITTED_SOURCE_FIELD = /^(?:code|raw|.*(?:source.?code|test.?code|code.?snippet|stack.?trace))$/i;

function readPath(source: Record<string, unknown>, path: string): unknown {
    let value: unknown = source;
    for (const part of path.split(".")) {
        if (!value || typeof value !== "object") return undefined;
        value = (value as Record<string, unknown>)[part];
    }
    return value;
}

function hasMaterializedValue(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === "string") return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    return true; // Empty objects produce no indexed rows.
}

function isExcludedEvidenceField(key: string): boolean {
    if (key.length > 128 || OMITTED_SOURCE_FIELD.test(key)) return true;

    // Split camelCase and punctuation so nested names such as `executionLogs`,
    // `stdoutText`, and `raw_output` are handled like `logs`, `stdout`, and `output`.
    const separated = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
    const tokens = separated.split(/[^a-z0-9]+/).filter(Boolean);
    if (tokens.some((token) => OMITTED_OUTPUT_FIELD_TOKENS.has(token))) return true;

    // Also catch unseparated variants such as `executionlog` and `stderrdata`.
    const compact = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    return OMITTED_OUTPUT_FIELD_SUFFIX.test(compact) || PRIVATE_FIELD.test(compact);
}

// Only allowlisted result paths above are inspected. Both the preview and row index use
// the same filter, including for nested fields beyond the old eight-row preview.
const PRIVATE_FIELD = /(?:password|passwd|secret|apikey|accesskey|token|credential|privatekey|cookie|authorizationheader|bearer|irjson|irpayload|rawir|sourcecode|testcode|snippet|stacktrace|^raw|^ir$|^authorization$|^prompt$|^source$|^headers?$|^microservices$|^repositories$|^systeminfo$|^requestbody$|^responsebody$)/i;
const MAX_ROWS = 4096;
const MAX_CHARS = 512 * 1024;
const MAX_DEPTH = 10;
const MAX_VISITS = 32768;
const MAX_ROW_CHARS = 1000;
const MAX_PREVIEW_ROWS = 8;
const MAX_PREVIEW_CHARS = 240;

function serviceName(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const name = value.trim();
    // A route (including "GET /path") is searched as an endpoint, never tagged as a service.
    return name && name.length <= 256 && !name.includes("/") ? name : undefined;
}

interface ResultIndex {
    preview: string;
    partial: boolean;
    rows: { path: string; text: string }[];
    postings: Map<string, number[]>;
    related: Map<string, number[]>;
    version: number;
}
interface CardIndex {
    record: ChatbotWorkflowEvidence;
    sources: { name: string; index: ResultIndex }[];
}

// Results are replaced immutably on card completion. A new branch or card run receives its
// own view. Neither index is enumerable, serializable on the request, or retained on disk.
const indexedResults = new WeakMap<object, ResultIndex>();
const indexedBranches = new WeakMap<ChatbotWorkflowEvidence[], CardIndex[]>();
const branchVersions = new WeakMap<ChatbotWorkflowEvidence[], string>();
let nextVersion = 1;

const STOP_WORDS = new Set("a an the and with for how what which did that show me about this of in on to is are".split(" "));
function terms(text: string): Set<string> {
    const tokens = text.toLowerCase().match(/[a-z0-9_./-]+/g) ?? [];
    const result = new Set<string>();
    for (const token of tokens) {
        for (const term of [token, ...token.split(/[_./-]/)]) {
            if (/[a-z0-9]/.test(term) && !STOP_WORDS.has(term)) result.add(term);
        }
    }
    return result;
}

function rowGroup(path: string) {
    return path.match(/^.*?\[\d+\]/)?.[0];
}

function indexResult(result: unknown): ResultIndex {
    const key = result && typeof result === "object" ? result : undefined;
    const existing = key && indexedResults.get(key);
    if (existing) return existing;

    const index: ResultIndex = {
        preview: "", partial: false, rows: [], postings: new Map(), related: new Map(), version: 0,
    };
    let chars = 0;
    let visits = 0;
    const ancestors = new Set<object>();
    const full = () => index.rows.length >= MAX_ROWS || chars >= MAX_CHARS || visits >= MAX_VISITS;
    function add(path: string, text: string) {
        if (full() || text.length > MAX_ROW_CHARS) {
            index.partial = true;
            return;
        }
        const id = index.rows.push({ path, text }) - 1;
        chars += path.length + text.length;
        // An array element may span several rows (e.g. endpoint and nested allowed roles).
        const group = rowGroup(path);
        if (group) {
            const ids = index.related.get(group);
            if (ids) ids.push(id);
            else index.related.set(group, [id]);
        }
        terms(path.replace(/\[\d+\]/g, "") + " " + text).forEach(term => {
            const hits = index.postings.get(term);
            if (hits) hits.push(id);
            else index.postings.set(term, [id]);
        });
    }

    // Retain related scalar fields together (e.g. method, URL, decision). Walk child
    // collections separately, so a match can point to a specific result and array offset.
    function visit(value: unknown, path: string, depth: number): unknown {
        if (full() || depth > MAX_DEPTH || path.length > 320) {
            index.partial = true;
            return undefined;
        }
        visits++;
        if (!value || typeof value !== "object") {
            if (typeof value === "string") {
                const normalized = value.slice(0, 16000).replace(/\s+/g, " ").trim();
                if (normalized.length > MAX_PREVIEW_CHARS || value.length > 16000) index.partial = true;
                for (let i = 0; i < normalized.length && !full(); i += MAX_PREVIEW_CHARS) {
                    add(path + (i ? "@" + i : ""), JSON.stringify(normalized.slice(i, i + MAX_PREVIEW_CHARS)));
                }
                return normalized.slice(0, MAX_PREVIEW_CHARS);
            }
            if (typeof value === "number" || typeof value === "boolean") add(path, JSON.stringify(value));
            return value;
        }
        if (ancestors.has(value)) {
            index.partial = true;
            return undefined;
        }
        ancestors.add(value);
        if (Array.isArray(value)) {
            const preview: unknown[] = [];
            for (let i = 0; i < value.length && !full(); i++) {
                const child = visit(value[i], path + "[" + i + "]", depth + 1);
                if (i < MAX_PREVIEW_ROWS) preview.push(child);
            }
            if (preview.length < value.length) {
                index.partial = true;
                preview.push({ omittedItems: value.length - preview.length });
            }
            ancestors.delete(value);
            return preview;
        }
        const preview: Record<string, unknown> = Object.create(null);
        let fields: string[] = [];
        let length = 2;
        let count = 0;
        const nested: string[] = [];
        const data = value as Record<string, unknown>;
        for (const field of Object.keys(data)) {
            if (full() || count >= 512) {
                index.partial = true;
                break;
            }
            visits++;
            if (isExcludedEvidenceField(field)) continue;
            const child = data[field];
            count++;
            if ((child && typeof child === "object") || (typeof child === "string" && child.length > MAX_PREVIEW_CHARS)) {
                nested.push(field);
                continue;
            }
            if (child !== null && !["string", "number", "boolean"].includes(typeof child)) continue;
            const normalized = typeof child === "string" ? child.replace(/\s+/g, " ").trim() : child;
            const entry = JSON.stringify(field) + ":" + JSON.stringify(normalized);
            if (length + entry.length > MAX_ROW_CHARS && fields.length) {
                add(path, "{" + fields.join(",") + "}");
                fields = [];
                length = 2;
            }
            fields.push(entry);
            length += entry.length + 1;
            if (count <= 16) preview[field] = normalized;
        }
        if (fields.length) add(path, "{" + fields.join(",") + "}");
        for (const field of nested) {
            if (full()) {
                index.partial = true;
                break;
            }
            const child = visit(data[field], path + "." + field, depth + 1);
            if (Object.keys(preview).length < 16) preview[field] = child;
        }
        if (count > 16) {
            preview.omittedFields = count - 16;
            index.partial = true;
        }
        ancestors.delete(value);
        return preview;
    }
    const preview = JSON.stringify(visit(result, "", 0)) ?? "null";
    if (preview.length > MAX_SUMMARY_CHARS) index.partial = true;
    else index.preview = preview;
    // Even changes beyond the local bounds invalidate prior conversation context.
    if (key) {
        index.version = nextVersion++;
        indexedResults.set(key, index);
    }
    return index;
}

interface Hit { path: string; text: string; score: number }

function pack(hits: Hit[]): string {
    const rows: string[] = [];
    let length = 2;
    for (const hit of hits) {
        const row = "{" + JSON.stringify(hit.path) + ":" + hit.text + "}";
        if (length + row.length + 1 > MAX_SUMMARY_CHARS || rows.includes(row)) continue;
        rows.push(row);
        length += row.length + 1;
    }
    return "[" + rows.join(",") + "]";
}

export function deriveWorkflowEvidence(nodes: NodeData[]): ChatbotWorkflowEvidence[] {
    const cards: CardIndex[] = [];
    for (const node of nodes) {
        const paths = RESULT_PATHS[node.type];
        if (node.status !== "completed" || !paths) continue;
        const data = node.data as Record<string, unknown>;
        const sources: CardIndex["sources"] = [];
        const preview: string[] = [];
        for (const path of paths) {
            const result = readPath(data, path);
            if (!hasMaterializedValue(result)) continue;
            const index = indexResult(result);
            if (index.rows.length === 0) continue;
            const name = path.replace(/\./g, "_");
            sources.push({ name, index });
            if (index.preview) preview.push(JSON.stringify(name) + ":" + index.preview);
        }
        if (!sources.length) continue;
        let summary = "{" + preview.join(",") + "}";
        const partial = sources.some(source => source.index.partial) || summary.length > MAX_SUMMARY_CHARS;
        if (preview.length !== sources.length || summary.length > MAX_SUMMARY_CHARS) {
            summary = pack(sources.flatMap(({ name, index }) =>
                index.rows.slice(0, MAX_PREVIEW_ROWS).map(row => ({ ...row, path: name + row.path, score: 0 }))));
        }
        const targets = data.targetedServices;
        const service = serviceName(data.serviceName)
            ?? serviceName(Array.isArray(targets) && targets.length === 1 ? targets[0] : undefined);
        const record = {
            cardId: node.id, cardType: node.type, summary,
            ...(service ? { serviceName: service } : {}),
            ...(partial ? { partial: true } : {}),
        };
        cards.push({ record, sources });
    }
    const records = cards.slice(-MAX_EVIDENCE_RECORDS).map(card => card.record);
    indexedBranches.set(records, cards);
    return records;
}

export function workflowEvidenceVersion(records: ChatbotWorkflowEvidence[] = []): string {
    const existing = branchVersions.get(records);
    if (existing !== undefined) return existing;
    const cards = indexedBranches.get(records);
    let hash = 2166136261;
    const update = (record: ChatbotWorkflowEvidence, sources: CardIndex["sources"]) => {
        const value = JSON.stringify([record.cardId, record.cardType, record.serviceName, record.summary,
            sources.map(source => [source.name, source.index.version])]);
        for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    };
    if (cards) cards.forEach(card => update(card.record, card.sources));
    else records.forEach(record => update(record, []));
    const version = (hash >>> 0).toString(16);
    // Only derived immutable snapshots have a replacement-on-change guarantee.
    if (cards) branchVersions.set(records, version);
    return version;
}

const CARD_TERMS: Record<string, string> = {
    FORMAL_VERIFY: "formal verification findings", AEGIS: "security risk risks assessment", FORMAL_VIZ: "formal verification visualization",
    SECURITY_REGRESSION: "policy drift", SCENARIO_GENERATE: "scenarios", TEST_EXECUTOR: "tests execution failed failures passed",
    TEST_GENERATE: "suite tests generated", COMPONENT_HOLDER: "components extraction extracted",
    VERIFICATION_COMPARISON: "compare formal scenarios",
};

/** Rank across the branch before applying the wire limits. Never include raw card state. */
export function selectWorkflowEvidence(
    records: ChatbotWorkflowEvidence[], question: string, selectedService?: string,
): ChatbotWorkflowEvidence[] {
    const branch = indexedBranches.get(records);
    const cards: CardIndex[] = branch ?? records.map(record => ({ record, sources: [] }));
    const query = terms(question + " " + (serviceName(selectedService) ?? ""));
    const ranked = cards.map(({ record, sources }, position) => {
        const labels = terms([record.cardType, CARD_TERMS[record.cardType], record.serviceName,
            record.cardId, sources.length ? "" : record.summary].join(" "));
        let score = 0;
        query.forEach(term => { if (labels.has(term)) score += 2; });
        const hits: Hit[] = [];
        const headers: Hit[] = [];
        let best = 0;
        let neighbors: Hit[] = [];
        for (const { name, index } of sources) {
            const matches = new Map<number, number>();
            query.forEach(term => {
                const rows = index.postings.get(term);
                if (!rows) return;
                const weight = 1 + Math.log2(index.rows.length / rows.length);
                rows.forEach(id => matches.set(id, (matches.get(id) ?? 0) + weight));
            });
            let topRow = -1;
            matches.forEach((value, id) => {
                if (value > best) {
                    best = value;
                    topRow = id;
                }
                const row = index.rows[id];
                if (record.partial) hits.push({ path: name + row.path, text: row.text, score: value });
            });
            if (record.partial && topRow !== -1) {
                const group = rowGroup(index.rows[topRow].path);
                const ids = group ? index.related.get(group) ?? [] : [];
                neighbors = ids.slice(0, 8).filter(id => id !== topRow).map(id => {
                    const row = index.rows[id];
                    return { path: name + row.path, text: row.text, score: 0 };
                });
            }
            const first = index.rows[0];
            if (first?.path === "") headers.push({ ...first, path: name, score: 0 });
        }
        let result = record;
        if (hits.length) {
            // Drop weak path-prefix matches when an exact endpoint or identifier matched.
            const close = hits.filter(hit => hit.score >= best * 0.65).sort((a, b) => b.score - a.score);
            result = { ...record, summary: pack([close[0], ...headers, ...neighbors, ...close.slice(1)]) };
        }
        return { result, position, score: score + best, strong: score >= 4 || best >= 4 };
    });
    ranked.sort((a, b) => b.score - a.score || (cards.length > MAX_EVIDENCE_RECORDS
        ? b.position - a.position : a.position - b.position));
    // Keep broad and cross-card questions open for server-side routing. For specific lookups
    // avoid uploading the previews of other cards with no matching terms.
    const broad = /\b(compare|comparison|between|versus|across|overall|all|branches|differences?)\b/i.test(question);
    const focused = branch && !broad && ranked.some(item => item.strong);
    const candidates = ranked.filter(item => !focused || item.score > 0);
    // Protect the best candidate for each matching source. A common service name could
    // otherwise fill every slot with a single type and drop a guided question's source.
    const chosen = new Set<string>();
    const types = new Set<string>();
    const clipped = new Set<string>();
    for (const { result } of candidates) {
        if (types.has(result.cardType) || chosen.size === MAX_EVIDENCE_RECORDS) continue;
        if (result.summary.length > MAX_SUMMARY_CHARS) continue;
        chosen.add(result.cardId);
        types.add(result.cardType);
    }
    for (const { result } of candidates) {
        if (chosen.has(result.cardId)) continue;
        if (chosen.size >= MAX_EVIDENCE_RECORDS || result.summary.length > MAX_SUMMARY_CHARS) {
            clipped.add(result.cardType);
        } else chosen.add(result.cardId);
    }
    const selected: ChatbotWorkflowEvidence[] = [];
    for (const { result } of candidates) {
        if (!chosen.delete(result.cardId) || result.summary.length > MAX_SUMMARY_CHARS) continue;
        selected.push(clipped.has(result.cardType) ? { ...result, partial: true } : result);
    }
    return selected;
}
