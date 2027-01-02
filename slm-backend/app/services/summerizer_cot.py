import asyncio
import hashlib
import json
from collections import OrderedDict, defaultdict, deque
from typing import Any, Dict, List, Optional, Tuple

from ..models.schemas import SummaryStep
from .llm_gateway import llm_gateway

SUMMARY_PROMPT_VERSION = "summary-v3-singlepass"
SINGLE_PASS_CHAR_LIMIT = 6500
CACHE_MAX_ENTRIES = 128

PASSTHROUGH_TYPES = {"SYSTEM_INPUT", "IR_HOLDER", "VISUALIZATION", "FORMAL_VIZ"}

STAGE_LABELS = {
    "UPLOAD_IR": "Architecture Snapshot",
    "MULTI_REPO": "Architecture Snapshot Extraction",
    "COMPONENT_GENERATE": "Component & Policy Indexing",
    "COMPONENT_HOLDER": "Component & Policy Indexing",
    "FORMAL_VERIFY": "Formal Policy Verification",
    "SCENARIO_GENERATE": "Authorization Test Scenario Synthesis",
    "VERIFICATION_COMPARISON": "Verification Coverage Comparison",
    "CHANGE_IMPACT": "Change Impact Analysis",
    "SECURITY_REGRESSION": "Security Drift Detection",
    "AEGIS": "Static Security Analysis",
    "PROMPT_GENERATE": "Test Prompt Synthesis",
    "TEST_GENERATE": "Test Suite Generation",
    "TEST_EXECUTOR": "Test Execution",
}

SINGLE_PASS_SYSTEM_PROMPT = (
    "You are an expert Software Architect presenting factual findings from a microservice analysis.\n"
    "You are given `executed_analyses`, `branch_paths`, and `findings` containing verified metrics.\n"
    "Produce a clear, accurate step-by-step summary:\n"
    "- Match step count to the scope: use 2 to 3 concise steps if only 1–2 analysis phases ran, "
    "and 3 to 6 steps for broader multi-branch analyses. Do NOT pad with speculative filler.\n"
    "- STRICT GROUNDING: Report ONLY what is supported by the provided metrics.\n"
    "- SAMPLED LISTS ARE NOT MISSING DATA: If an input provides example/top services alongside a "
    "larger total count (or a `samplingNote`), treat it strictly as a display sample—NEVER claim "
    "the unlisted services are missing, lost, or inconsistent.\n"
    "- SCOPE DISCIPLINE: Only discuss domains listed in `executed_analyses`. NEVER complain that "
    "unrun analyses (such as test coverage, policy verification, or CI/CD checks) were not reported.\n"
    "- STYLE: Write natural architectural prose directly about the analyzed software system. "
    "NEVER quote raw JSON field names (like `microserviceCount`, `repoCount`, `serviceNames`) and "
    "NEVER mention 'nodes', 'cards', 'pipelines', 'executions', or internal tools.\n"
    "- Return ONLY valid JSON matching:\n"
    '{"steps": [{"title": "Short step title", "description": "2-4 factual sentences.", '
    '"branchNames": ["Relevant domain phase label"]}]}'
)

BRANCH_MAP_SYSTEM_PROMPT = (
    "You are an expert Software Architect summarizing one analytical track of a microservice system. "
    "Never mention 'nodes', 'pipelines', or tools; speak only about the software system and its concrete metrics. "
    'Return ONLY valid JSON: {"summary": "2-3 concise sentences of key findings."}'
)


def _clamp_obj(obj: Any, depth: int = 0) -> Any:
    if depth > 4:
        return "[omitted for brevity]"
    if isinstance(obj, dict):
        return {k: _clamp_obj(v, depth + 1) for k, v in list(obj.items())[:20]}
    if isinstance(obj, list):
        items = [_clamp_obj(x, depth + 1) for x in obj[:15]]
        if len(obj) > 15:
            items.append(
                f"[... {len(obj) - 15} additional items omitted for display brevity; not missing]"
            )
        return items
    if isinstance(obj, str):
        return obj[:320] + "…" if len(obj) > 320 else obj
    return obj


def _distill_raw_node(node: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Defensive backend distillation for callers that send raw canvas nodes."""
    card_type = str(node.get("type") or "")
    status = node.get("status", "completed")
    if status != "completed" or card_type in PASSTHROUGH_TYPES:
        return None

    data = node.get("data") or {}
    facts: Dict[str, Any] = {}

    if card_type in ("MULTI_REPO", "UPLOAD_IR"):
        ir = (data.get("payload") or {}).get("irJson") or {}
        ms = ir.get("microservices") or []
        facts = {
            "systemName": (data.get("payload") or {}).get("systemName") or ir.get("name"),
            "microserviceCount": len(ms) if isinstance(ms, list) else 0,
        }
    elif card_type in ("COMPONENT_GENERATE", "COMPONENT_HOLDER"):
        cp = data.get("componentPayload") or {}
        ir = (data.get("payload") or {}).get("irJson") or {}
        endpoints = cp.get("endpoints") or (ir.get("endpointIndex") or {}).get("endpoints") or {}
        components = cp.get("components") or (ir.get("componentIndex") or {}).get("components") or {}
        facts = {
            "componentCount": len(components),
            "endpointCount": len(endpoints),
            "hasAuthorizationVectors": bool(cp.get("authvecid") or (data.get("payload") or {}).get("additional")),
        }
    elif card_type == "FORMAL_VERIFY":
        vr = data.get("verificationResult") or {}
        sugs = vr.get("suggestions") or []
        facts = {
            "status": vr.get("status"),
            "violationCount": len(sugs),
            "topViolations": [s.get("endpoint_name") or s.get("id") for s in sugs[:6] if isinstance(s, dict)],
        }
    elif card_type == "SCENARIO_GENERATE":
        scenarios = (data.get("scenarioPayload") or {}).get("scenarios") or []
        inconsistent = [s for s in scenarios if s.get("policy_inconsistencies")]
        facts = {
            "totalScenarios": len(scenarios),
            "policyInconsistencyCount": len(inconsistent),
            "topRiskEndpoints": [
                f"{s.get('method', '')} {s.get('endpoint', '')}".strip()
                for s in inconsistent[:6]
            ],
        }
    elif card_type == "SECURITY_REGRESSION":
        rp = data.get("regressionPayload") or {}
        facts = {
            "baseIssueCount": rp.get("baseCount"),
            "targetIssueCount": rp.get("targetCount"),
            "introducedCount": len(rp.get("introduced") or []),
            "resolvedCount": len(rp.get("resolved") or []),
            "persistentCount": len(rp.get("persistent") or []),
        }
    elif card_type == "CHANGE_IMPACT":
        ci = data.get("changeImpactPayload") or {}
        facts = {
            "totalChanges": len(ci.get("changes") or []),
            "affectedServices": data.get("targetedServices") or [],
        }
    elif card_type == "VERIFICATION_COMPARISON":
        facts = _clamp_obj(data.get("comparisonResult") or {})
    else:
        facts = _clamp_obj(
            {k: v for k, v in data.items() if k not in ("payload", "timelineIRs", "tests")}
        )

    if not facts:
        return None

    return {
        "id": str(node.get("id") or ""),
        "stage": STAGE_LABELS.get(card_type, card_type),
        "cardType": card_type,
        "facts": facts,
    }


def _contract_edges(
    connections: List[Dict[str, Any]], kept_ids: set
) -> List[Dict[str, str]]:
    adj: Dict[str, List[str]] = defaultdict(list)
    for c in connections:
        src, tgt = str(c.get("source") or ""), str(c.get("target") or "")
        if src and tgt:
            adj[src].append(tgt)

    edges: List[Dict[str, str]] = []
    seen = set()
    for start in kept_ids:
        visited = {start}
        queue = deque(adj.get(start, []))
        while queue:
            curr = queue.popleft()
            if curr in visited:
                continue
            visited.add(curr)
            if curr in kept_ids:
                pair = (start, curr)
                if pair not in seen:
                    seen.add(pair)
                    edges.append({"source": start, "target": curr})
            else:
                queue.extend(adj.get(curr, []))
    return edges


def _analyze_dag(
    distilled_nodes: List[Dict[str, Any]], edges: List[Dict[str, str]]
) -> Tuple[List[Dict[str, Any]], List[List[str]]]:
    """Topologically orders stages and extracts human-readable root-to-leaf branch paths."""
    node_map = {n["id"]: n for n in distilled_nodes}
    outgoing: Dict[str, List[str]] = defaultdict(list)
    indegree: Dict[str, int] = {nid: 0 for nid in node_map}

    for e in edges:
        src, tgt = e["source"], e["target"]
        if src in node_map and tgt in node_map and src != tgt:
            outgoing[src].append(tgt)
            indegree[tgt] += 1

    # Kahn's topological sort
    queue = deque(nid for nid, deg in indegree.items() if deg == 0)
    ordered_ids: List[str] = []
    while queue:
        nid = queue.popleft()
        ordered_ids.append(nid)
        for nxt in outgoing.get(nid, []):
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                queue.append(nxt)

    # Append any cycle/disconnected remainders deterministically
    for nid in node_map:
        if nid not in ordered_ids:
            ordered_ids.append(nid)

    ordered_nodes = [node_map[nid] for nid in ordered_ids]

    # Enumerate root-to-leaf domain branch paths (capped at 8 paths)
    roots = [nid for nid in ordered_ids if all(e["target"] != nid for e in edges)] or ordered_ids[:1]
    branch_paths: List[List[str]] = []

    def _dfs(curr: str, path_ids: List[str]):
        if len(branch_paths) >= 8:
            return
        children = [c for c in outgoing.get(curr, []) if c not in path_ids]
        if not children:
            labels = []
            for pid in path_ids:
                lbl = node_map[pid]["stage"]
                if not labels or labels[-1] != lbl:
                    labels.append(lbl)
            if labels and labels not in branch_paths:
                branch_paths.append(labels)
            return
        for child in children:
            _dfs(child, path_ids + [child])

    for r in roots:
        _dfs(r, [r])

    return ordered_nodes, branch_paths


def _parse_steps(raw: Dict[str, Any], default_branches: List[List[str]]) -> List[SummaryStep]:
    raw_steps = raw.get("steps")
    if not isinstance(raw_steps, list):
        return []

    parsed: List[SummaryStep] = []
    fallback_branch = default_branches[0] if default_branches else []
    for idx, item in enumerate(raw_steps):
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or f"Architectural Insight {idx + 1}").strip()
        description = str(item.get("description") or "").strip()
        if not description:
            continue
        bn = item.get("branchNames")
        branch_names = (
            [str(b).strip() for b in bn if str(b).strip()]
            if isinstance(bn, list)
            else fallback_branch
        )
        parsed.append(SummaryStep(title=title, description=description, branchNames=branch_names))
    return parsed


def _build_deterministic_fallback(
    ordered_nodes: List[Dict[str, Any]], branch_paths: List[List[str]]
) -> List[SummaryStep]:
    """Guarantees a meaningful step-by-step response even if the SLM times out or fails."""
    steps: List[SummaryStep] = []
    for node in ordered_nodes[:6]:
        stage = node.get("stage", "Analysis")
        facts = node.get("facts") or {}
        highlights = [
            f"{k}: {v}"
            for k, v in list(facts.items())[:5]
            if v is not None and v != [] and v != {}
        ]
        matching_branch = next((bp for bp in branch_paths if stage in bp), [stage])
        steps.append(
            SummaryStep(
                title=stage,
                description="; ".join(highlights) if highlights else "Completed with no notable issues.",
                branchNames=matching_branch,
            )
        )
    return steps


class CoTSummarizerService:
    def __init__(self):
        self._cache: "OrderedDict[str, List[SummaryStep]]" = OrderedDict()
        self._inflight: Dict[str, asyncio.Task] = {}

    def _cache_get(self, key: str) -> Optional[List[SummaryStep]]:
        val = self._cache.get(key)
        if val is not None:
            self._cache.move_to_end(key)
        return val

    def _cache_set(self, key: str, steps: List[SummaryStep]) -> None:
        self._cache[key] = steps
        self._cache.move_to_end(key)
        while len(self._cache) > CACHE_MAX_ENTRIES:
            self._cache.popitem(last=False)

    async def summarize(
        self,
        nodes: List[Dict[str, Any]],
        connections: List[Dict[str, Any]],
        distilled: bool = False,
        system_name: Optional[str] = None,
        repositories: Optional[List[Dict[str, Any]]] = None,
    ) -> Tuple[List[SummaryStep], bool]:
        # 1. Normalize / defensively distill input nodes
        if distilled:
            distilled_nodes = [
                {
                    "id": str(n.get("id") or idx),
                    "stage": str(n.get("stage") or STAGE_LABELS.get(str(n.get("cardType")), "Analysis")),
                    "cardType": str(n.get("cardType") or ""),
                    "facts": _clamp_obj(n.get("facts") or {}),
                }
                for idx, n in enumerate(nodes)
                if n.get("facts")
            ]
        else:
            distilled_nodes = [d for n in nodes if (d := _distill_raw_node(n)) is not None]

        if not distilled_nodes:
            return [], False

        kept_ids = {n["id"] for n in distilled_nodes}
        edges = _contract_edges(connections, kept_ids)
        ordered_nodes, branch_paths = _analyze_dag(distilled_nodes, edges)

        compact_payload: Dict[str, Any] = {
            "system_name": system_name,
            "repositories": _clamp_obj(repositories) if repositories else None,
            "executed_analyses": list(dict.fromkeys(n["stage"] for n in ordered_nodes)),
            "branch_paths": branch_paths,
            "findings": [
                {"phase": n["stage"], "metrics": n["facts"]}
                for n in ordered_nodes
            ],
        }
        compact_payload = {k: v for k, v in compact_payload.items() if v is not None}

        # 2. Content-addressed cache lookup (Layer 3)
        cache_key = hashlib.sha256(
            json.dumps(
                {
                    "payload": compact_payload,
                    "provider": llm_gateway.provider,
                    "model": llm_gateway.model_name,
                    "version": SUMMARY_PROMPT_VERSION,
                },
                sort_keys=True,
                default=str,
            ).encode("utf-8")
        ).hexdigest()

        cached_steps = self._cache_get(cache_key)
        if cached_steps is not None:
            return cached_steps, True

        # Coalesce duplicate concurrent clicks for the same canvas state
        existing_task = self._inflight.get(cache_key)
        if existing_task is not None:
            steps = await asyncio.shield(existing_task)
            return steps, True

        async def _generate() -> List[SummaryStep]:
            try:
                serialized = json.dumps(compact_payload, sort_keys=True, default=str)
                if len(serialized) <= SINGLE_PASS_CHAR_LIMIT:
                    # Single-pass synthesis (1 SLM call total)
                    raw = await llm_gateway.complete_json(
                        system_prompt=SINGLE_PASS_SYSTEM_PROMPT,
                        user_payload=compact_payload,
                        max_tokens=900,
                    )
                else:
                    # Rare oversized-canvas fallback: summarize in chunks of 3 phases, then 1 reduce call
                    chunks = [
                        compact_payload["findings"][i : i + 3]
                        for i in range(0, len(compact_payload["findings"]), 3)
                    ]
                    chunk_summaries = await asyncio.gather(
                        *(
                            llm_gateway.complete_json(
                                system_prompt=BRANCH_MAP_SYSTEM_PROMPT,
                                user_payload={"findings": chunk},
                                max_tokens=220,
                            )
                            for chunk in chunks
                        )
                    )
                    reduced_payload = {
                        "system_name": system_name,
                        "branch_paths": branch_paths,
                        "phase_summaries": [
                            c.get("summary", "") for c in chunk_summaries if isinstance(c, dict)
                        ],
                    }
                    raw = await llm_gateway.complete_json(
                        system_prompt=SINGLE_PASS_SYSTEM_PROMPT,
                        user_payload=reduced_payload,
                        max_tokens=900,
                    )

                steps = _parse_steps(raw, branch_paths)
                if steps:
                    self._cache_set(cache_key, steps)
                    return steps
            except Exception as exc:
                print(f"[CoTSummarizerService] SLM synthesis failed, using deterministic fallback: {exc}", flush=True)

            return _build_deterministic_fallback(ordered_nodes, branch_paths)

        task = asyncio.create_task(_generate())
        self._inflight[cache_key] = task
        task.add_done_callback(lambda _: self._inflight.pop(cache_key, None))

        steps = await asyncio.shield(task)
        return steps, False


summarizer_service = CoTSummarizerService()