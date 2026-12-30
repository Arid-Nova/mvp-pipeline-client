import asyncio
from typing import Any, Dict, List, Tuple
from .cache import AgentOutputCache
from .clients import RemoteLLMClient, SLMClient
from .guardrails import (
    assert_policy_unchanged,
    fingerprint_policy_truth,
    validate_adversarial_output,
    validate_fixture_output,
    validate_semantic_output,
)
from .schemas import ExecutionMode, FixtureSynthesisOutput, SemanticEnrichmentOutput

PROMPT_VERSION = "hybrid-v1"

SEMANTIC_SYSTEM_PROMPT = (
    "You are a microservice security classifier. Given one API endpoint, its DTO fields, "
    "and call-chain metadata, return ONLY valid JSON matching: "
    '{"sensitivity_type": "FINANCIAL|PII|INTERNAL|PUBLIC", "handles_pii": bool, '
    '"pii_evidence": [str], "bola_risk": bool, "bola_parameters": [str], '
    '"business_logic_constraints": [str], "risk_score": float(0..1), '
    '"risk_rationale": str, "escalate_to_adversarial": bool}. '
    "Distinguish true financial/PII semantics from coincidental substrings (e.g. /payload is not payment). "
    "Only cite parameter or field names present in the input."
)

FIXTURE_SYSTEM_PROMPT = (
    "You are an API test-data synthesizer for microservice authorization testing. "
    "Given an endpoint's HTTP method, URI, parameter details, and entity schema, return ONLY valid JSON: "
    '{"path_params": {}, "query_params": {}, "request_body": {} or null, '
    '"setup_preconditions": [str], "boundary_variants": [{}]}. '
    "Produce realistic, clearly fake values (UUIDs, valid amounts, emails) so requests pass input "
    "validation and reach downstream policy enforcement points. Use ONLY fields defined in the input schema."
)

ADVERSARIAL_SYSTEM_PROMPT = (
    "You are a microservice authorization security researcher. Given a high-risk endpoint, "
    "its call chain, and detected policy inconsistencies, propose up to 3 concrete non-matrix "
    "authorization test hypotheses (e.g., BOLA/IDOR across tenant/owner IDs, confused-deputy header "
    "propagation drops, method override, multi-hop state races). Return ONLY valid JSON: "
    '{"proposals": [{"title": str, "attack_vector": '
    '"BOLA_IDOR|HEADER_PROPAGATION|CONFUSED_DEPUTY|METHOD_OVERRIDE|TOKEN_REPLAY|MULTI_HOP_STATE_RACE|PRIVILEGE_ESCALATION|OTHER", '
    '"target_role": str, "description": str, "mutated_request_hints": {}, '
    '"expected_security_property": str, "requires_oracle_review": true}]}. '
    "Do NOT invent new endpoints or contradict the provided permission matrix."
)


class HybridScenarioOrchestrator:
    def __init__(
        self,
        slm_client: SLMClient | None = None,
        llm_client: RemoteLLMClient | None = None,
        cache: AgentOutputCache | None = None,
    ):
        self.slm = slm_client or SLMClient()
        self.llm = llm_client or RemoteLLMClient()
        self.cache = cache or AgentOutputCache()

    async def enrich_scenarios(
        self,
        scenarios: List[Dict[str, Any]],
        mode: ExecutionMode = "deterministic",
        max_adversarial_scenarios: int = 10,
        force_refresh_cache: bool = False,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        stats: Dict[str, Any] = {
            "requested_mode": mode,
            "effective_mode": mode,
            "slm_available": False,
            "llm_available": False,
            "cache_hits": 0,
            "adversarial_scenarios_run": 0,
            "guardrail_warnings": 0,
        }

        if mode == "deterministic":
            for s in scenarios:
                s["hybrid_enrichment"] = {
                    "provenance": {
                        "mode": "deterministic",
                        "agents_run": ["policy_matrix"],
                        "policy_fingerprint": fingerprint_policy_truth(s),
                    }
                }
            return scenarios, stats

        slm_ok = await self.slm.is_available()
        llm_ok = self.llm.is_available() if mode == "hybrid_full" else False
        stats["slm_available"] = slm_ok
        stats["llm_available"] = llm_ok

        if not slm_ok and not llm_ok:
            stats["effective_mode"] = "deterministic"
            for s in scenarios:
                s["hybrid_enrichment"] = {
                    "provenance": {
                        "mode": "deterministic",
                        "degraded_from": mode,
                        "reason": "No local SLM or remote LLM available",
                        "agents_run": ["policy_matrix"],
                        "policy_fingerprint": fingerprint_policy_truth(s),
                    }
                }
            return scenarios, stats

        # Stage A: Run Agents 2 & 3 across scenarios (bounded by client semaphores)
        await asyncio.gather(
            *(
                self._run_enrichment_agents(s, mode, slm_ok, llm_ok, force_refresh_cache, stats)
                for s in scenarios
            )
        )

        # Stage B: Selective Agent 4 (Adversarial Proposer) for highest-risk subset only
        if mode == "hybrid_full" and llm_ok and max_adversarial_scenarios > 0:
            candidates = [s for s in scenarios if self._should_run_adversarial(s)]
            candidates.sort(
                key=lambda s: (
                    len(s.get("policy_inconsistencies", [])),
                    s.get("hybrid_enrichment", {}).get("semantic", {}).get("risk_score", 0.0),
                    s.get("max_depth", 0),
                ),
                reverse=True,
            )
            selected = candidates[:max_adversarial_scenarios]
            await asyncio.gather(
                *(self._run_adversarial_agent(s, force_refresh_cache, stats) for s in selected)
            )
            stats["adversarial_scenarios_run"] = len(selected)

        return scenarios, stats

    async def _run_enrichment_agents(
        self,
        scenario: Dict[str, Any],
        mode: ExecutionMode,
        slm_ok: bool,
        llm_ok: bool,
        force_refresh: bool,
        stats: Dict[str, Any],
    ) -> None:
        policy_fp = fingerprint_policy_truth(scenario)
        agents_run = ["policy_matrix"]
        guardrail_notes: List[str] = []
        cache_hits: List[str] = []

        compact_input = self._build_compact_context(scenario)
        semantic_result = None
        fixture_result = None

        # Agent 2: Semantic Enrichment & Triage (prefers local SLM)
        if slm_ok:
            raw_sem, hit = await self._invoke_cached(
                agent_name="semantic_triage",
                payload=compact_input,
                model_id=self.slm.model,
                caller=lambda: self.slm.complete_json(
                    SEMANTIC_SYSTEM_PROMPT,
                    compact_input,
                    json_schema=SemanticEnrichmentOutput.model_json_schema(),
                ),
                force_refresh=force_refresh,
            )
            if raw_sem is not None:
                semantic_result, sem_notes = validate_semantic_output(raw_sem, scenario)
                guardrail_notes.extend(sem_notes)
                if semantic_result:
                    agents_run.append(f"semantic_triage:{self.slm.model}")
                    if hit:
                        cache_hits.append("semantic_triage")
                        stats["cache_hits"] += 1

        # Agent 3: Test-Data & Precondition Synthesizer (SLM default, LLM for complex DTOs)
        schema_fields = (scenario.get("entity_schema") or {}).get("fields", [])
        is_complex_dto = len(schema_fields) >= 8 or scenario.get("max_depth", 0) >= 2
        use_llm_for_fixture = mode == "hybrid_full" and llm_ok and (is_complex_dto or not slm_ok)

        fixture_input = {
            "method": scenario.get("method"),
            "endpoint": scenario.get("endpoint"),
            "fullUri": scenario.get("fullUri"),
            "pathParameterDetails": scenario.get("pathParameterDetails", []),
            "queryParameterDetails": scenario.get("queryParameterDetails", []),
            "entity_schema": scenario.get("entity_schema"),
            "curlExample": scenario.get("curlExample"),
            "max_depth": scenario.get("max_depth", 0),
        }

        if use_llm_for_fixture:
            raw_fix, hit = await self._invoke_cached(
                agent_name="fixture_synthesizer",
                payload=fixture_input,
                model_id=self.llm.model,
                caller=lambda: self.llm.complete_json(FIXTURE_SYSTEM_PROMPT, fixture_input),
                force_refresh=force_refresh,
            )
            fix_model = self.llm.model
        elif slm_ok:
            raw_fix, hit = await self._invoke_cached(
                agent_name="fixture_synthesizer",
                payload=fixture_input,
                model_id=self.slm.model,
                caller=lambda: self.slm.complete_json(
                    FIXTURE_SYSTEM_PROMPT,
                    fixture_input,
                    json_schema=FixtureSynthesisOutput.model_json_schema(),
                ),
                force_refresh=force_refresh,
            )
            fix_model = self.slm.model
        else:
            raw_fix, hit, fix_model = None, False, ""

        if raw_fix is not None:
            fixture_result, fix_notes = validate_fixture_output(raw_fix, scenario)
            guardrail_notes.extend(fix_notes)
            if fixture_result:
                agents_run.append(f"fixture_synthesizer:{fix_model}")
                if hit:
                    cache_hits.append("fixture_synthesizer")
                    stats["cache_hits"] += 1

        # Agent 5 immutability verification
        assert_policy_unchanged(policy_fp, scenario)
        stats["guardrail_warnings"] += len(guardrail_notes)

        scenario["hybrid_enrichment"] = {
            "semantic": semantic_result,
            "fixtures": fixture_result,
            "adversarial_proposals": [],
            "guardrail_notes": guardrail_notes,
            "provenance": {
                "mode": mode,
                "agents_run": agents_run,
                "cache_hits": cache_hits,
                "prompt_version": PROMPT_VERSION,
                "policy_fingerprint": policy_fp,
            },
        }

    async def _run_adversarial_agent(
        self,
        scenario: Dict[str, Any],
        force_refresh: bool,
        stats: Dict[str, Any],
    ) -> None:
        enrichment = scenario.setdefault("hybrid_enrichment", {})
        policy_fp = enrichment.get("provenance", {}).get("policy_fingerprint") or fingerprint_policy_truth(scenario)

        adv_input = {
            **self._build_compact_context(scenario),
            "allowed_roles": scenario.get("allowed_roles", []),
            "denied_roles": scenario.get("denied_roles", []),
            "unknown_roles": scenario.get("unknown_roles", []),
            "policy_inconsistencies": scenario.get("policy_inconsistencies", []),
            "chain_permissions": scenario.get("chain_permissions", {}),
            "semantic_triage": enrichment.get("semantic"),
        }

        raw_adv, hit = await self._invoke_cached(
            agent_name="adversarial_proposer",
            payload=adv_input,
            model_id=self.llm.model,
            caller=lambda: self.llm.complete_json(ADVERSARIAL_SYSTEM_PROMPT, adv_input),
            force_refresh=force_refresh,
        )
        if raw_adv is None:
            return

        proposals, adv_notes = validate_adversarial_output(raw_adv, scenario, max_proposals=3)
        assert_policy_unchanged(policy_fp, scenario)

        enrichment["adversarial_proposals"] = proposals
        enrichment.setdefault("guardrail_notes", []).extend(adv_notes)
        enrichment.setdefault("provenance", {}).setdefault("agents_run", []).append(
            f"adversarial_proposer:{self.llm.model}"
        )
        if hit:
            enrichment["provenance"].setdefault("cache_hits", []).append("adversarial_proposer")
            stats["cache_hits"] += 1
        stats["guardrail_warnings"] += len(adv_notes)

    async def _invoke_cached(
        self,
        agent_name: str,
        payload: Dict[str, Any],
        model_id: str,
        caller,
        force_refresh: bool,
    ) -> Tuple[Dict[str, Any] | None, bool]:
        cache_key = self.cache.build_key(agent_name, payload, model_id, PROMPT_VERSION)
        if not force_refresh:
            cached = await self.cache.get(cache_key)
            if cached is not None:
                return cached, True

        try:
            result = await caller()
            await self.cache.set(cache_key, agent_name, model_id, result)
            return result, False
        except Exception as exc:
            print(f"[HybridOrchestrator] {agent_name} ({model_id}) failed; falling back: {exc}")
            return None, False

    @staticmethod
    def _should_run_adversarial(scenario: Dict[str, Any]) -> bool:
        semantic = (scenario.get("hybrid_enrichment") or {}).get("semantic") or {}
        return bool(
            scenario.get("policy_inconsistencies")
            or scenario.get("max_depth", 0) >= 2
            or scenario.get("sensitivity_type") in ("FINANCIAL", "PII")
            or semantic.get("sensitivity_type") in ("FINANCIAL", "PII")
            or semantic.get("bola_risk")
            or semantic.get("escalate_to_adversarial")
        )

    @staticmethod
    def _build_compact_context(scenario: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "scenario_id": scenario.get("scenario_id"),
            "service_name": scenario.get("service_name"),
            "method": scenario.get("method"),
            "endpoint": scenario.get("endpoint"),
            "fullUri": scenario.get("fullUri"),
            "type": scenario.get("type"),
            "max_depth": scenario.get("max_depth", 0),
            "total_calls": scenario.get("total_calls", 0),
            "public": (scenario.get("authorization") or {}).get("public", False),
            "deterministic_sensitivity": scenario.get("sensitivity_type"),
            "pathParameterDetails": scenario.get("pathParameterDetails", []),
            "queryParameterDetails": scenario.get("queryParameterDetails", []),
            "entity_schema": scenario.get("entity_schema"),
        }