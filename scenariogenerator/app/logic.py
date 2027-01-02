from .models.generatescenarios import GenerateScenariosRequest
from .agents.orchestrator import HybridScenarioOrchestrator
from .services.data_service import DataService
from .ir_feature_extractor import analyze_ir_node

from .scenario_generator import (
    generate_scenarios,
    enrich_from_endpoints,
    enrich_from_components,
    enrich_entity_schema_from_components,
    infer_data_and_sensitivity,
    categorize_scenario,
    select_prompt_template_id,
    build_prompt_context,
    normalize_input_data,
)

async def scenario_generation_pipeline(
    request: GenerateScenariosRequest,
    df_service: DataService,
    orchestrator: HybridScenarioOrchestrator | None = None
):
    
    # Step 1. Retrieve and generate deterministic base scenarios (Agent 1)
    full_data = df_service.fetch_index_data(request)
    base_scenarios = generate_scenarios(full_data.all_vectors)
    enriched_scenarios = []

    # Step 2. Normalize inputs
    endpoints_list = normalize_input_data(full_data.endpoints)
    components_list = normalize_input_data(
        full_data.components["components"]
        if "components" in full_data.components
        else full_data.components
    )

    # Step 3. Deterministic enrichment pipeline
    for s in base_scenarios:
        s["authorization"] = {"required_roles": s.get("allowed_roles", [])}
        s = enrich_from_endpoints(s, endpoints_list)
        s = enrich_from_components(s, components_list)
        s = enrich_entity_schema_from_components(s, components_list)
        s = infer_data_and_sensitivity(s)

        s["scenario_category"] = categorize_scenario(
            s.get("type"),
            s.get("policy_inconsistencies", []),
            s.get("sensitivity_type"),
            s.get("authorization", {}).get("public", False),
        )
        s["prompt_template_id"] = select_prompt_template_id(s)
        s = build_prompt_context(s)

        ir_features = analyze_ir_node(s)
        s.update({
            "handles_pii": ir_features["handles_pii"],
            "pii_evidence": ir_features["pii_evidence"],
            "business_logic_constraints": ir_features["business_logic_constraints"],
        })
        enriched_scenarios.append(s)

    # Step 4. Filter before running agents so we don't waste inference on filtered-out scenarios
    if request.template_id:
        enriched_scenarios = [
            s for s in enriched_scenarios
            if s.get("prompt_template_id") == request.template_id
        ]

    # Step 4.5. Hybrid multi-agent enrichment + deterministic guardrail gate (Agents 2–5)
    active_orchestrator = orchestrator or HybridScenarioOrchestrator()
    enriched_scenarios, agent_stats = await active_orchestrator.enrich_scenarios(
        enriched_scenarios,
        mode=request.mode,
        max_adversarial_scenarios=request.max_adversarial_scenarios,
        force_refresh_cache=request.force_refresh_cache,
    )

    # Step 5. Persist scenarios
    response_list = df_service.add_scenarios(enriched_scenarios)

    return {
        "status": "success",
        "count": len(response_list),
        "agent_stats": agent_stats,
        "scenarios": response_list,
    }
