from pydantic import BaseModel, Field
from typing import List, Dict, Any, Optional

class SummaryStep(BaseModel):
    title: str = Field(..., description="The title of the execution step or phase.")
    description: str = Field(..., description="The detailed summary of the architectural findings.")
    branchNames: Optional[List[str]] = Field(
        default=[],
        description="Architectural phase path labels involved in this step."
    )


class PipelineSummaryRequest(BaseModel):
    nodes: List[Dict[str, Any]] = Field(..., description="Distilled or raw pipeline nodes containing execution results.")
    connections: List[Dict[str, Any]] = Field(..., description="Directed edges representing execution flow.")
    distilled: bool = Field(default=False, description="True when the client already distilled node fact sheets.")
    system_name: Optional[str] = Field(default=None, description="Analyzed software system name.")
    repositories: Optional[List[Dict[str, Any]]] = Field(default=None, description="Repository metadata.")


class PipelineSummaryResponse(BaseModel):
    steps: List[SummaryStep] = Field(..., description="Stepped architectural summary across pipeline branches.")
    cached: bool = Field(default=False, description="Whether the summary was served from cache.")
    elapsed_ms: Optional[int] = Field(default=None, description="Server-side generation latency in milliseconds.")


class JsonInferenceRequest(BaseModel):
    system_prompt: str = Field(..., description="System instructions for the model.")
    user_payload: Any = Field(..., description="JSON object or text prompt for the user turn.")
    json_schema: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Optional JSON Schema enforced natively when running on Ollama."
    )


class JsonInferenceResponse(BaseModel):
    data: Dict[str, Any]
    model: str
    provider: str