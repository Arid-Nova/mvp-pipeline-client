from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field

ExecutionMode = Literal["deterministic", "hybrid_local", "hybrid_full"]
SensitivityType = Literal["FINANCIAL", "PII", "INTERNAL", "PUBLIC"]
AttackVector = Literal[
    "BOLA_IDOR",
    "HEADER_PROPAGATION",
    "CONFUSED_DEPUTY",
    "METHOD_OVERRIDE",
    "TOKEN_REPLAY",
    "MULTI_HOP_STATE_RACE",
    "PRIVILEGE_ESCALATION",
    "OTHER",
]


class SemanticEnrichmentOutput(BaseModel):
    """Agent 2 output: semantic sensitivity, PII, BOLA detection, and risk triage."""
    sensitivity_type: SensitivityType = "PUBLIC"
    handles_pii: bool = False
    pii_evidence: List[str] = Field(default_factory=list)
    bola_risk: bool = False
    bola_parameters: List[str] = Field(default_factory=list)
    business_logic_constraints: List[str] = Field(default_factory=list)
    risk_score: float = Field(default=0.0, ge=0.0, le=1.0)
    risk_rationale: str = ""
    escalate_to_adversarial: bool = False


class FixtureSynthesisOutput(BaseModel):
    """Agent 3 output: valid inputs & preconditions so requests reach downstream PEPs."""
    path_params: Dict[str, Any] = Field(default_factory=dict)
    query_params: Dict[str, Any] = Field(default_factory=dict)
    request_body: Optional[Dict[str, Any]] = None
    setup_preconditions: List[str] = Field(default_factory=list)
    boundary_variants: List[Dict[str, Any]] = Field(default_factory=list)


class AdversarialProposal(BaseModel):
    """Single non-matrix security test hypothesis from Agent 4."""
    title: str
    attack_vector: AttackVector = "OTHER"
    target_role: str
    description: str
    mutated_request_hints: Dict[str, Any] = Field(default_factory=dict)
    expected_security_property: str
    requires_oracle_review: bool = True


class AdversarialAgentOutput(BaseModel):
    """Agent 4 output: bounded list of non-matrix adversarial proposals."""
    proposals: List[AdversarialProposal] = Field(default_factory=list)


class CombinedEnrichmentOutput(BaseModel):
    """Merging Agent 2 + Agent 3 output for a single SLM pass."""
    semantic: SemanticEnrichmentOutput
    fixtures: Optional[FixtureSynthesisOutput] = None