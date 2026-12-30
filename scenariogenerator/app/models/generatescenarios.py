import os
from pydantic import BaseModel, Field
from typing import Any, Literal, Optional

ExecutionMode = Literal["deterministic", "hybrid_local", "hybrid_full"]


class GenerateScenariosRequest(BaseModel):
    vectors_id: str
    index_id: str
    template_id: Optional[str] = None
    mode: ExecutionMode = Field(
        default_factory=lambda: os.getenv("SCENARIO_DEFAULT_MODE", "deterministic")
    )
    max_adversarial_scenarios: int = Field(default=10, ge=0, le=50)
    force_refresh_cache: bool = False

class FullGenerateScenariosRequest():
    all_vectors: Any
    endpoints: Any 
    components: Any 

    def __init__(self, all_vectors: Any, endpoints: Any, components: Any):
        self.all_vectors = all_vectors
        self.endpoints = endpoints
        self.components = components