import re
from typing import Any, Dict, List, Optional, Tuple
from pydantic import ValidationError
from .cache import stable_hash
from .schemas import (
    AdversarialAgentOutput,
    AdversarialProposal,
    FixtureSynthesisOutput,
    SemanticEnrichmentOutput,
)

IMMUTABLE_POLICY_FIELDS = (
    "scenario_id",
    "type",
    "service_name",
    "endpoint",
    "method",
    "allowed_roles",
    "denied_roles",
    "unknown_roles",
    "expected_status_by_role",
    "chain_permissions",
    "policy_inconsistencies",
    "policy_inconsistency_roles",
)


def fingerprint_policy_truth(scenario: Dict[str, Any]) -> str:
    """SHA-256 lock over deterministic Agent 1 policy fields."""
    snapshot = {k: scenario.get(k) for k in IMMUTABLE_POLICY_FIELDS}
    return stable_hash(snapshot)


def assert_policy_unchanged(original_fingerprint: str, scenario: Dict[str, Any]) -> None:
    if fingerprint_policy_truth(scenario) != original_fingerprint:
        raise RuntimeError(
            f"Guardrail violation: immutable policy fields mutated for {scenario.get('scenario_id')}"
        )


def validate_semantic_output(
    raw: Dict[str, Any], scenario: Dict[str, Any]
) -> Tuple[Optional[Dict[str, Any]], List[str]]:
    notes: List[str] = []
    try:
        parsed = SemanticEnrichmentOutput.model_validate(raw)
    except ValidationError as exc:
        return None, [f"semantic_agent_rejected: {exc.error_count()} validation error(s)"]

    # Verify BOLA parameter references against known path/query/schema names when present
    known_params = _collect_known_param_names(scenario)
    if known_params and parsed.bola_parameters:
        filtered = [p for p in parsed.bola_parameters if p in known_params]
        dropped = set(parsed.bola_parameters) - set(filtered)
        if dropped:
            notes.append(f"Dropped unverified bola_parameters: {sorted(dropped)}")
        parsed.bola_parameters = filtered
        if not filtered:
            parsed.bola_risk = False

    return parsed.model_dump(), notes


def validate_fixture_output(
    raw: Dict[str, Any], scenario: Dict[str, Any]
) -> Tuple[Optional[Dict[str, Any]], List[str]]:
    notes: List[str] = []
    try:
        parsed = FixtureSynthesisOutput.model_validate(raw)
    except ValidationError as exc:
        return None, [f"fixture_agent_rejected: {exc.error_count()} validation error(s)"]

    # Prune hallucinated path params not present in URI placeholders or pathParameterDetails
    allowed_path_params = _collect_path_param_names(scenario)
    if parsed.path_params:
        valid_path = {k: v for k, v in parsed.path_params.items() if k in allowed_path_params}
        dropped = set(parsed.path_params.keys()) - set(valid_path.keys())
        if dropped:
            notes.append(f"Dropped unknown path_params: {sorted(dropped)}")
        parsed.path_params = valid_path

    # Prune hallucinated request_body fields when entity_schema is known
    schema_fields = {
        f.get("name")
        for f in (scenario.get("entity_schema") or {}).get("fields", [])
        if f.get("name")
    }
    if parsed.request_body is not None:
        if scenario.get("method", "").upper() in ("GET", "HEAD", "OPTIONS"):
            notes.append("Cleared request_body for bodyless HTTP method")
            parsed.request_body = None
        elif schema_fields:
            valid_body = {k: v for k, v in parsed.request_body.items() if k in schema_fields}
            dropped = set(parsed.request_body.keys()) - set(valid_body.keys())
            if dropped:
                notes.append(f"Dropped unknown request_body fields: {sorted(dropped)}")
            parsed.request_body = valid_body or None

    return parsed.model_dump(), notes


def validate_adversarial_output(
    raw: Dict[str, Any], scenario: Dict[str, Any], max_proposals: int = 3
) -> Tuple[List[Dict[str, Any]], List[str]]:
    notes: List[str] = []
    try:
        parsed = AdversarialAgentOutput.model_validate(raw)
    except ValidationError as exc:
        return [], [f"adversarial_agent_rejected: {exc.error_count()} validation error(s)"]

    known_roles = (
        set(scenario.get("allowed_roles", []))
        | set(scenario.get("denied_roles", []))
        | set(scenario.get("unknown_roles", []))
        | {"ANONYMOUS", "INVALID_TOKEN"}
    )

    accepted: List[Dict[str, Any]] = []
    seen = set()

    for proposal in parsed.proposals:
        # Always enforce review flag; adversarial outputs are hypotheses, never proven verdicts
        proposal.requires_oracle_review = True

        dedup_key = (proposal.attack_vector, proposal.target_role, proposal.title.strip().lower())
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        item = proposal.model_dump()
        item["origin"] = "llm_proposed"
        if proposal.target_role not in known_roles:
            item["synthetic_role"] = True
            notes.append(f"Flagged synthetic target_role '{proposal.target_role}' on '{proposal.title}'")

        accepted.append(item)
        if len(accepted) >= max_proposals:
            break

    return accepted, notes


def _collect_path_param_names(scenario: Dict[str, Any]) -> set[str]:
    names = set()
    for uri in (scenario.get("fullUri"), scenario.get("endpoint")):
        if isinstance(uri, str):
            names.update(re.findall(r"\{([^}]+)\}", uri))
    for item in scenario.get("pathParameterDetails") or []:
        if isinstance(item, dict) and item.get("name"):
            names.add(str(item["name"]))
    return names


def _collect_known_param_names(scenario: Dict[str, Any]) -> set[str]:
    names = _collect_path_param_names(scenario)
    for item in scenario.get("queryParameterDetails") or []:
        if isinstance(item, dict) and item.get("name"):
            names.add(str(item["name"]))
    for field in (scenario.get("entity_schema") or {}).get("fields", []):
        if isinstance(field, dict) and field.get("name"):
            names.add(str(field["name"]))
    return names


def validate_combined_output(
    raw: Dict[str, Any], scenario: Dict[str, Any], expect_fixtures: bool = True
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], List[str]]:
    notes: List[str] = []
    if not isinstance(raw, dict):
        return None, None, ["combined_agent_rejected: response was not a JSON object"]

    raw_sem = raw.get("semantic") if isinstance(raw.get("semantic"), dict) else raw
    raw_fix = None
    if isinstance(raw.get("fixtures"), dict):
        raw_fix = raw.get("fixtures")
    elif any(
        k in raw
        for k in ("path_params", "query_params", "request_body", "setup_preconditions", "boundary_variants")
    ):
        raw_fix = raw

    semantic_result, sem_notes = validate_semantic_output(raw_sem, scenario)
    notes.extend(sem_notes)

    fixture_result = None
    if expect_fixtures and raw_fix is not None:
        fixture_result, fix_notes = validate_fixture_output(raw_fix, scenario)
        notes.extend(fix_notes)

    return semantic_result, fixture_result, notes