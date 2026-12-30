import asyncio
import logging
import os
import re
import time
from typing import Any, Dict, List, Optional, Tuple

from .cache import AgentOutputCache
from .clients import RemoteLLMClient, SLMClient
from .guardrails import (
    assert_policy_unchanged,
    fingerprint_policy_truth,
    validate_adversarial_output,
    validate_combined_output,
    validate_fixture_output,
    validate_semantic_output,
)
from .schemas import ExecutionMode, SemanticEnrichmentOutput

logger = logging.getLogger("scenariogenerator.hybrid")
if not logger.handlers:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")

# Keep "hybrid-v1" so existing warm semantic_triage / fixture_synthesizer MongoDB entries remain valid.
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

COMBINED_SYSTEM_PROMPT = (
    "You are a microservice security classifier and API test-data synthesizer. "
    "Given one endpoint, its parameters, entity schema, and call-chain metadata, return ONLY valid JSON: "
    '{"semantic": {"sensitivity_type": "FINANCIAL|PII|INTERNAL|PUBLIC", "handles_pii": bool, '
    '"pii_evidence": [str], "bola_risk": bool, "bola_parameters": [str], '
    '"business_logic_constraints": [str], "risk_score": float(0..1), '
    '"risk_rationale": str, "escalate_to_adversarial": bool}, '
    '"fixtures": {"path_params": {}, "query_params": {}, "request_body": {} or null, '
    '"setup_preconditions": [str], "boundary_variants": [{}]}}. '
    "Distinguish true financial/PII semantics from coincidental substrings (e.g. /payload is not payment). "
    "Use ONLY parameter and entity fields defined in the input."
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
        # 0 means no cap on budget/count; positive values enforce hard CI/UI bounds.
        self.total_budget_s = float(os.getenv("SLM_TOTAL_BUDGET_SECONDS", "180"))
        self.max_consecutive_failures = int(os.getenv("SLM_MAX_CONSECUTIVE_FAILURES", "3"))
        self.max_cold_scenarios = int(os.getenv("SLM_MAX_COLD_SCENARIOS", "0"))
        self._inflight: Dict[str, asyncio.Task] = {}

    async def enrich_scenarios(
        self,
        scenarios: List[Dict[str, Any]],
        mode: ExecutionMode = "deterministic",
        max_adversarial_scenarios: int = 10,
        force_refresh_cache: bool = False,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        run_start = time.monotonic()
        deadline = (run_start + self.total_budget_s) if self.total_budget_s > 0 else float("inf")
        run_state = {"consecutive_slm_failures": 0, "slm_circuit_open": False}

        stats: Dict[str, Any] = {
            "requested_mode": mode,
            "effective_mode": mode,
            "total_scenarios": len(scenarios),
            "slm_available": False,
            "llm_available": False,
            "cache_hits": 0,
            "coalesced_hits": 0,
            "fixtures_skipped_trivial": 0,
            "cold_scenarios_processed": 0,
            "cold_scenarios_deferred": 0,
            "slm_failures": 0,
            "circuit_tripped": False,
            "budget_exhausted": False,
            "adversarial_scenarios_run": 0,
            "guardrail_warnings": 0,
            "elapsed_seconds": 0.0,
        }

        if mode == "deterministic":
            for s in scenarios:
                self._mark_deterministic(s)
            stats["elapsed_seconds"] = round(time.monotonic() - run_start, 2)
            return scenarios, stats

        slm_ok = await self.slm.is_available()
        llm_ok = self.llm.is_available() if mode == "hybrid_full" else False
        stats["slm_available"] = slm_ok
        stats["llm_available"] = llm_ok

        logger.info(
            "Hybrid enrichment start: mode=%s scenarios=%d slm=%s(%s/%s) llm=%s budget=%ss",
            mode, len(scenarios), slm_ok, self.slm.provider, self.slm.model,
            llm_ok, self.total_budget_s or "unbounded",
        )

        if not slm_ok and not llm_ok:
            stats["effective_mode"] = "deterministic"
            for s in scenarios:
                self._mark_deterministic(s, degraded_from=mode, reason="No local SLM or remote LLM available")
            stats["elapsed_seconds"] = round(time.monotonic() - run_start, 2)
            return scenarios, stats

        # 1. Build Stage A plans and bulk-preload all candidate cache keys in ONE MongoDB round-trip
        plans = [self._plan_stage_a(s, mode, slm_ok, llm_ok) for s in scenarios]
        preloaded: Dict[str, Dict[str, Any]] = {}
        if not force_refresh_cache:
            all_keys = [k for p in plans for k in p["lookup_keys"]]
            preloaded = await self.cache.get_many(all_keys)
            logger.info("Bulk cache preload: %d/%d keys hit", len(preloaded), len(set(all_keys)))

        # 2. Separate instant cache hits from cold misses
        cold_plans: List[Dict[str, Any]] = []
        for plan in plans:
            if not force_refresh_cache and self._is_plan_cached(plan, preloaded):
                self._apply_cached_stage_a(plan, preloaded, mode, stats)
            else:
                cold_plans.append(plan)

        cached_count = len(plans) - len(cold_plans)
        logger.info("Stage A split: %d warm-cached, %d cold misses", cached_count, len(cold_plans))

        # 3. Prioritize cold misses (inconsistencies -> depth -> request bodies)
        cold_plans.sort(
            key=lambda p: (
                len(p["scenario"].get("policy_inconsistencies", [])),
                p["scenario"].get("max_depth", 0),
                1 if p["needs_fixtures"] else 0,
            ),
            reverse=True,
        )

        if self.max_cold_scenarios > 0 and len(cold_plans) > self.max_cold_scenarios:
            deferred = cold_plans[self.max_cold_scenarios :]
            cold_plans = cold_plans[: self.max_cold_scenarios]
            stats["cold_scenarios_deferred"] += len(deferred)
            for p in deferred:
                self._mark_deterministic(
                    p["scenario"],
                    degraded_from=mode,
                    reason=f"Deferred beyond SLM_MAX_COLD_SCENARIOS={self.max_cold_scenarios}",
                )

        # 4. Process cold misses with bounded concurrency, live progress, budget & circuit breaker
        completed_cold = 0
        total_cold = len(cold_plans)

        async def _process_cold(plan: Dict[str, Any]) -> None:
            nonlocal completed_cold
            s = plan["scenario"]
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                stats["budget_exhausted"] = True
                stats["cold_scenarios_deferred"] += 1
                self._mark_deterministic(s, degraded_from=mode, reason="total_budget_exhausted")
                return
            if run_state["slm_circuit_open"] and not plan["uses_remote_llm"]:
                stats["circuit_tripped"] = True
                stats["cold_scenarios_deferred"] += 1
                self._mark_deterministic(s, degraded_from=mode, reason="slm_circuit_open")
                return

            try:
                coro = self._execute_cold_stage_a(plan, preloaded, mode, force_refresh_cache, run_state, stats)
                if deadline != float("inf"):
                    await asyncio.wait_for(coro, timeout=max(0.1, remaining))
                else:
                    await coro
                stats["cold_scenarios_processed"] += 1
            except asyncio.TimeoutError:
                stats["budget_exhausted"] = True
                stats["cold_scenarios_deferred"] += 1
                self._mark_deterministic(s, degraded_from=mode, reason="total_budget_exhausted")
            finally:
                completed_cold += 1
                if completed_cold % 10 == 0 or completed_cold == total_cold:
                    rem_str = f"{max(0.0, deadline - time.monotonic()):.0f}s" if deadline != float("inf") else "unbounded"
                    logger.info(
                        "Stage A progress: %d/%d cold done (warm=%d, deferred=%d, remaining=%s)",
                        completed_cold, total_cold, cached_count, stats["cold_scenarios_deferred"], rem_str,
                    )

        if cold_plans:
            await asyncio.gather(*(_process_cold(p) for p in cold_plans))

        # 5. Stage B: Selective Agent 4 (Adversarial Proposer) with bulk preload + remaining budget
        if mode == "hybrid_full" and llm_ok and max_adversarial_scenarios > 0:
            candidates = [s for s in scenarios if self._should_run_adversarial(s)]
            candidates.sort(
                key=lambda s: (
                    len(s.get("policy_inconsistencies", [])),
                    ((s.get("hybrid_enrichment") or {}).get("semantic") or {}).get("risk_score", 0.0),
                    s.get("max_depth", 0),
                ),
                reverse=True,
            )
            selected = candidates[:max_adversarial_scenarios]
            adv_inputs = [self._build_adversarial_context(s) for s in selected]
            adv_keys = [
                self.cache.build_key("adversarial_proposer", inp, self.llm.model, PROMPT_VERSION)
                for inp in adv_inputs
            ]
            adv_preloaded = {} if force_refresh_cache else await self.cache.get_many(adv_keys)

            await asyncio.gather(
                *(
                    self._run_adversarial_agent(s, inp, key, adv_preloaded, deadline, force_refresh_cache, run_state, stats)
                    for s, inp, key in zip(selected, adv_inputs, adv_keys)
                )
            )
            stats["adversarial_scenarios_run"] = len(selected)

        stats["elapsed_seconds"] = round(time.monotonic() - run_start, 2)
        logger.info("Hybrid enrichment complete in %.2fs: %s", stats["elapsed_seconds"], stats)
        return scenarios, stats

    def _plan_stage_a(
        self, scenario: Dict[str, Any], mode: ExecutionMode, slm_ok: bool, llm_ok: bool
    ) -> Dict[str, Any]:
        compact_input = self._build_compact_context(scenario)
        fixture_input = self._build_fixture_context(scenario)
        needs_fixtures = self._needs_fixtures(scenario)

        schema_fields = (scenario.get("entity_schema") or {}).get("fields", [])
        is_complex_dto = len(schema_fields) >= 8 or scenario.get("max_depth", 0) >= 2
        use_llm_for_fixture = bool(mode == "hybrid_full" and llm_ok and needs_fixtures and (is_complex_dto or not slm_ok))

        sem_key = self.cache.build_key("semantic_triage", compact_input, self.slm.model, PROMPT_VERSION) if slm_ok else None
        fix_model = self.llm.model if use_llm_for_fixture else self.slm.model
        fix_key = (
            self.cache.build_key("fixture_synthesizer", fixture_input, fix_model, PROMPT_VERSION)
            if (needs_fixtures and (use_llm_for_fixture or slm_ok))
            else None
        )

        # Merged SLM call applies when both semantic + fixtures run on the local SLM
        use_merged_slm = bool(slm_ok and needs_fixtures and not use_llm_for_fixture)
        combined_input = {**compact_input, "curlExample": scenario.get("curlExample")} if use_merged_slm else None
        comb_key = (
            self.cache.build_key("combined_enrichment", combined_input, self.slm.model, PROMPT_VERSION)
            if use_merged_slm
            else None
        )

        lookup_keys = [k for k in (comb_key, sem_key, fix_key) if k]
        return {
            "scenario": scenario,
            "policy_fp": fingerprint_policy_truth(scenario),
            "compact_input": compact_input,
            "fixture_input": fixture_input,
            "combined_input": combined_input,
            "needs_fixtures": needs_fixtures,
            "slm_ok": slm_ok,
            "use_llm_for_fixture": use_llm_for_fixture,
            "use_merged_slm": use_merged_slm,
            "uses_remote_llm": use_llm_for_fixture,
            "sem_key": sem_key,
            "fix_key": fix_key,
            "comb_key": comb_key,
            "fix_model": fix_model,
            "lookup_keys": lookup_keys,
        }

    @staticmethod
    def _is_plan_cached(plan: Dict[str, Any], preloaded: Dict[str, Dict[str, Any]]) -> bool:
        if plan["use_merged_slm"]:
            # Hit if either the merged v2 entry OR both legacy v1 entries are cached
            if plan["comb_key"] in preloaded:
                return True
            return (plan["sem_key"] in preloaded) and (plan["fix_key"] in preloaded)
        sem_ready = (not plan["slm_ok"]) or (plan["sem_key"] in preloaded)
        fix_ready = (not plan["needs_fixtures"]) or (plan["fix_key"] in preloaded)
        return sem_ready and fix_ready

    def _apply_cached_stage_a(
        self,
        plan: Dict[str, Any],
        preloaded: Dict[str, Dict[str, Any]],
        mode: ExecutionMode,
        stats: Dict[str, Any],
    ) -> None:
        scenario = plan["scenario"]
        agents_run = ["policy_matrix"]
        guardrail_notes: List[str] = []
        cache_hits: List[str] = []
        semantic_result = None
        fixture_result = None

        if not plan["needs_fixtures"]:
            stats["fixtures_skipped_trivial"] += 1

        if plan["use_merged_slm"] and plan["comb_key"] in preloaded:
            semantic_result, fixture_result, notes = validate_combined_output(
                preloaded[plan["comb_key"]], scenario, expect_fixtures=True
            )
            guardrail_notes.extend(notes)
            agents_run.append(f"combined_enrichment:{self.slm.model}")
            cache_hits.append("combined_enrichment")
            stats["cache_hits"] += 1
        else:
            if plan["slm_ok"] and plan["sem_key"] in preloaded:
                semantic_result, sem_notes = validate_semantic_output(preloaded[plan["sem_key"]], scenario)
                guardrail_notes.extend(sem_notes)
                if semantic_result:
                    agents_run.append(f"semantic_triage:{self.slm.model}")
                    cache_hits.append("semantic_triage")
                    stats["cache_hits"] += 1

            if plan["needs_fixtures"] and plan["fix_key"] in preloaded:
                fixture_result, fix_notes = validate_fixture_output(preloaded[plan["fix_key"]], scenario)
                guardrail_notes.extend(fix_notes)
                if fixture_result:
                    agents_run.append(f"fixture_synthesizer:{plan['fix_model']}")
                    cache_hits.append("fixture_synthesizer")
                    stats["cache_hits"] += 1

        self._finalize_stage_a(scenario, plan["policy_fp"], mode, semantic_result, fixture_result, agents_run, cache_hits, guardrail_notes, stats)

    async def _execute_cold_stage_a(
        self,
        plan: Dict[str, Any],
        preloaded: Dict[str, Dict[str, Any]],
        mode: ExecutionMode,
        force_refresh: bool,
        run_state: Dict[str, Any],
        stats: Dict[str, Any],
    ) -> None:
        scenario = plan["scenario"]
        agents_run = ["policy_matrix"]
        guardrail_notes: List[str] = []
        cache_hits: List[str] = []
        semantic_result = None
        fixture_result = None

        if not plan["needs_fixtures"]:
            stats["fixtures_skipped_trivial"] += 1

        if plan["use_merged_slm"]:
            raw_comb, hit_kind = await self._invoke_cached(
                agent_name="combined_enrichment",
                cache_key=plan["comb_key"],
                model_id=self.slm.model,
                caller=lambda: self.slm.complete_json(COMBINED_SYSTEM_PROMPT, plan["combined_input"]),
                preloaded=preloaded,
                force_refresh=force_refresh,
                is_slm=True,
                run_state=run_state,
                stats=stats,
            )
            if raw_comb is not None:
                semantic_result, fixture_result, notes = validate_combined_output(
                    raw_comb, scenario, expect_fixtures=True
                )
                guardrail_notes.extend(notes)
                if semantic_result or fixture_result:
                    agents_run.append(f"combined_enrichment:{self.slm.model}")
                    if hit_kind:
                        cache_hits.append(f"combined_enrichment:{hit_kind}")
        else:
            if plan["slm_ok"]:
                raw_sem, hit_kind = await self._invoke_cached(
                    agent_name="semantic_triage",
                    cache_key=plan["sem_key"],
                    model_id=self.slm.model,
                    caller=lambda: self.slm.complete_json(
                        SEMANTIC_SYSTEM_PROMPT,
                        plan["compact_input"],
                        json_schema=SemanticEnrichmentOutput.model_json_schema(),
                    ),
                    preloaded=preloaded,
                    force_refresh=force_refresh,
                    is_slm=True,
                    run_state=run_state,
                    stats=stats,
                )
                if raw_sem is not None:
                    semantic_result, sem_notes = validate_semantic_output(raw_sem, scenario)
                    guardrail_notes.extend(sem_notes)
                    if semantic_result:
                        agents_run.append(f"semantic_triage:{self.slm.model}")
                        if hit_kind:
                            cache_hits.append(f"semantic_triage:{hit_kind}")

            if plan["needs_fixtures"]:
                is_remote = plan["use_llm_for_fixture"]
                caller = (
                    (lambda: self.llm.complete_json(FIXTURE_SYSTEM_PROMPT, plan["fixture_input"]))
                    if is_remote
                    else (lambda: self.slm.complete_json(FIXTURE_SYSTEM_PROMPT, plan["fixture_input"]))
                )
                raw_fix, hit_kind = await self._invoke_cached(
                    agent_name="fixture_synthesizer",
                    cache_key=plan["fix_key"],
                    model_id=plan["fix_model"],
                    caller=caller,
                    preloaded=preloaded,
                    force_refresh=force_refresh,
                    is_slm=not is_remote,
                    run_state=run_state,
                    stats=stats,
                )
                if raw_fix is not None:
                    fixture_result, fix_notes = validate_fixture_output(raw_fix, scenario)
                    guardrail_notes.extend(fix_notes)
                    if fixture_result:
                        agents_run.append(f"fixture_synthesizer:{plan['fix_model']}")
                        if hit_kind:
                            cache_hits.append(f"fixture_synthesizer:{hit_kind}")

        self._finalize_stage_a(scenario, plan["policy_fp"], mode, semantic_result, fixture_result, agents_run, cache_hits, guardrail_notes, stats)

    async def _run_adversarial_agent(
        self,
        scenario: Dict[str, Any],
        adv_input: Dict[str, Any],
        cache_key: str,
        preloaded: Dict[str, Dict[str, Any]],
        deadline: float,
        force_refresh: bool,
        run_state: Dict[str, Any],
        stats: Dict[str, Any],
    ) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0 and cache_key not in preloaded:
            stats["budget_exhausted"] = True
            return

        enrichment = scenario.setdefault("hybrid_enrichment", {})
        policy_fp = enrichment.get("provenance", {}).get("policy_fingerprint") or fingerprint_policy_truth(scenario)

        coro = self._invoke_cached(
            agent_name="adversarial_proposer",
            cache_key=cache_key,
            model_id=self.llm.model,
            caller=lambda: self.llm.complete_json(ADVERSARIAL_SYSTEM_PROMPT, adv_input),
            preloaded=preloaded,
            force_refresh=force_refresh,
            is_slm=False,
            run_state=run_state,
            stats=stats,
        )
        try:
            raw_adv, hit_kind = (
                await asyncio.wait_for(coro, timeout=max(0.1, remaining))
                if deadline != float("inf") and cache_key not in preloaded
                else await coro
            )
        except asyncio.TimeoutError:
            stats["budget_exhausted"] = True
            return

        if raw_adv is None:
            return

        proposals, adv_notes = validate_adversarial_output(raw_adv, scenario, max_proposals=3)
        assert_policy_unchanged(policy_fp, scenario)

        enrichment["adversarial_proposals"] = proposals
        enrichment.setdefault("guardrail_notes", []).extend(adv_notes)
        enrichment.setdefault("provenance", {}).setdefault("agents_run", []).append(
            f"adversarial_proposer:{self.llm.model}"
        )
        if hit_kind:
            enrichment["provenance"].setdefault("cache_hits", []).append(f"adversarial_proposer:{hit_kind}")
        stats["guardrail_warnings"] += len(adv_notes)

    async def _invoke_cached(
        self,
        agent_name: str,
        cache_key: str,
        model_id: str,
        caller,
        preloaded: Dict[str, Dict[str, Any]],
        force_refresh: bool,
        is_slm: bool,
        run_state: Dict[str, Any],
        stats: Dict[str, Any],
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
        if not force_refresh and cache_key in preloaded:
            stats["cache_hits"] += 1
            return preloaded[cache_key], "mongo"

        if is_slm and run_state["slm_circuit_open"]:
            return None, None

        # In-flight coalescing: identical concurrent requests share one inference call
        existing = self._inflight.get(cache_key)
        if existing is not None:
            result = await asyncio.shield(existing)
            if result is not None:
                stats["coalesced_hits"] += 1
                return result, "coalesced"
            return None, None

        async def _run_and_cache() -> Optional[Dict[str, Any]]:
            t0 = time.monotonic()
            try:
                res = await caller()
                if is_slm:
                    run_state["consecutive_slm_failures"] = 0
                await self.cache.set(cache_key, agent_name, model_id, res)
                preloaded[cache_key] = res
                logger.info("%s (%s) ok in %.1fs", agent_name, model_id, time.monotonic() - t0)
                return res
            except Exception as exc:
                logger.warning("%s (%s) failed after %.1fs: %s", agent_name, model_id, time.monotonic() - t0, exc)
                if is_slm:
                    run_state["consecutive_slm_failures"] += 1
                    stats["slm_failures"] += 1
                    if run_state["consecutive_slm_failures"] >= self.max_consecutive_failures:
                        run_state["slm_circuit_open"] = True
                        stats["circuit_tripped"] = True
                        logger.warning(
                            "SLM circuit breaker opened after %d consecutive failures",
                            run_state["consecutive_slm_failures"],
                        )
                return None

        task = asyncio.create_task(_run_and_cache())
        self._inflight[cache_key] = task
        task.add_done_callback(lambda _: self._inflight.pop(cache_key, None))

        result = await asyncio.shield(task)
        return result, None

    @staticmethod
    def _finalize_stage_a(
        scenario: Dict[str, Any],
        policy_fp: str,
        mode: ExecutionMode,
        semantic_result: Optional[Dict[str, Any]],
        fixture_result: Optional[Dict[str, Any]],
        agents_run: List[str],
        cache_hits: List[str],
        guardrail_notes: List[str],
        stats: Dict[str, Any],
    ) -> None:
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

    @staticmethod
    def _mark_deterministic(
        scenario: Dict[str, Any],
        degraded_from: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> None:
        prov: Dict[str, Any] = {
            "mode": "deterministic",
            "agents_run": ["policy_matrix"],
            "policy_fingerprint": fingerprint_policy_truth(scenario),
        }
        if degraded_from:
            prov["degraded_from"] = degraded_from
        if reason:
            prov["reason"] = reason
        scenario["hybrid_enrichment"] = {"provenance": prov}

    @staticmethod
    def _needs_fixtures(scenario: Dict[str, Any]) -> bool:
        method = str(scenario.get("method") or "GET").upper()
        if method not in ("GET", "HEAD", "OPTIONS"):
            return True
        if scenario.get("max_depth", 0) > 0:
            return True
        if scenario.get("pathParameterDetails") or scenario.get("queryParameterDetails"):
            return True
        uri = str(scenario.get("fullUri") or scenario.get("endpoint") or "")
        return bool(re.search(r"\{[^}]+\}", uri))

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

    @staticmethod
    def _build_fixture_context(scenario: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "method": scenario.get("method"),
            "endpoint": scenario.get("endpoint"),
            "fullUri": scenario.get("fullUri"),
            "pathParameterDetails": scenario.get("pathParameterDetails", []),
            "queryParameterDetails": scenario.get("queryParameterDetails", []),
            "entity_schema": scenario.get("entity_schema"),
            "curlExample": scenario.get("curlExample"),
            "max_depth": scenario.get("max_depth", 0),
        }

    def _build_adversarial_context(self, scenario: Dict[str, Any]) -> Dict[str, Any]:
        return {
            **self._build_compact_context(scenario),
            "allowed_roles": scenario.get("allowed_roles", []),
            "denied_roles": scenario.get("denied_roles", []),
            "unknown_roles": scenario.get("unknown_roles", []),
            "policy_inconsistencies": scenario.get("policy_inconsistencies", []),
            "chain_permissions": scenario.get("chain_permissions", {}),
            "semantic_triage": (scenario.get("hybrid_enrichment") or {}).get("semantic"),
        }