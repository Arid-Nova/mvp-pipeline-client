import asyncio
import json
import random
import re
from typing import Any, Dict, Optional

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_ollama import ChatOllama
from langchain_openai import AzureChatOpenAI

from ..core.config import settings


def _extract_json_object(raw_text: str) -> Dict[str, Any]:
    text = raw_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    match = re.search(r"\{.*\}", text, flags=re.DOTALL)
    if match:
        parsed = json.loads(match.group(0))
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("Model response did not contain a valid JSON object")


class SLMGateway:
    def __init__(self):
        if settings.use_external_slm:
            azure_kwargs: Dict[str, Any] = {
                "azure_endpoint": settings.external_api_base,
                "api_key": settings.external_api_key,
                "azure_deployment": settings.external_model_name,
                "api_version": settings.external_model_api_version,
                "max_retries": 2, #max 2 retries for rate limit errors 
                "model_kwargs": {"response_format": {"type": "json_object"}},
            }
            model_lower = settings.external_model_name.lower()
            azure_kwargs["temperature"] = (
                1 if ("gpt-5" in model_lower or "o1" in model_lower) else settings.temperature
            )
            self.llm = AzureChatOpenAI(**azure_kwargs)
            self.provider = "azure"
            self.model_name = settings.external_model_name
        else:
            self.llm = ChatOllama(
                base_url=settings.ollama_base_url,
                model=settings.model_name,
                temperature=settings.temperature,
                format="json",
            )
            self.provider = "ollama"
            self.model_name = settings.model_name

        self.semaphore = asyncio.Semaphore(settings.semaphores)
        self.call_timeout_s = settings.call_timeout_s

    async def run_with_retry(self, coro_factory, max_attempts: int = 3, base_wait_time: int = 2):
        async with self.semaphore:
            for attempt in range(max_attempts):
                try:
                    return await asyncio.wait_for(coro_factory(), timeout=self.call_timeout_s)
                except asyncio.TimeoutError:
                    if attempt == max_attempts - 1:
                        raise TimeoutError(f"SLM call timed out after {self.call_timeout_s}s")
                except Exception as exc:
                    err = str(exc).lower()
                    is_rate_limit = any(k in err for k in ("429", "rate_limit", "too_many_requests"))
                    if not is_rate_limit or attempt == max_attempts - 1:
                        raise
                    wait_time = base_wait_time * (2 ** attempt) + random.uniform(0.5, 2.0)
                    print(f"[SLMGateway Rate Limit] Waiting {wait_time:.1f}s before retry {attempt + 2}...", flush=True)
                    await asyncio.sleep(wait_time)

    async def complete_json(
        self,
        system_prompt: str,
        user_payload: Any,
        json_schema: Optional[Dict[str, Any]] = None,
        max_tokens: Optional[int] = None,
    ) -> Dict[str, Any]:
        user_content = (
            user_payload
            if isinstance(user_payload, str)
            else json.dumps(user_payload, sort_keys=True, default=str)
        )
        messages = [
            SystemMessage(content=system_prompt),
            HumanMessage(content=user_content),
        ]

        model = (
            self.llm.bind(num_predict=max_tokens)
            if (self.provider == "ollama" and max_tokens)
            else self.llm
        )

        # Open-ended dict fields (additionalProperties) can stall Ollama's grammar sampler;
        # use native schema enforcement only for flat/closed schemas.
        use_native_schema = bool(
            self.provider == "ollama"
            and json_schema
            and "additionalProperties" not in json.dumps(json_schema)
        )

        async def _invoke():
            if use_native_schema:
                try:
                    structured = model.with_structured_output(schema=json_schema, method="json_schema")
                    result = await structured.ainvoke(messages)
                    if isinstance(result, dict):
                        return result
                except TypeError:
                    pass

            response = await model.ainvoke(messages)
            content = response.content if isinstance(response.content, str) else json.dumps(response.content)
            return _extract_json_object(content)

        return await self.run_with_retry(_invoke)


llm_gateway = SLMGateway()