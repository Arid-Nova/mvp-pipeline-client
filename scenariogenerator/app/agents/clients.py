import asyncio
import json
import os
import re
import httpx
from openai import AsyncOpenAI
from typing import Any, Dict, Optional

def _extract_json_object(raw_text: str) -> Dict[str, Any]:
    """Extract a JSON object even if a small model wraps it in markdown fences."""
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


class SLMClient:
    """Async client for slm-backend (/infer/json) with fallback to direct Ollama."""

    def __init__(self):
        self.provider = os.getenv("SLM_PROVIDER", "slm-backend").lower()
        self.slm_backend_url = os.getenv("SLM_BACKEND_URL", "http://slm-backend:8071").rstrip("/")
        self.slm_backend_path = os.getenv("SLM_BACKEND_GENERATE_PATH", "/infer/json")
        self.ollama_url = os.getenv("OLLAMA_BASE_URL", "http://ollama:11434").rstrip("/")
        self.model = os.getenv("OLLAMA_MODEL", "llama3.2")
        self.timeout = float(os.getenv("SLM_TIMEOUT_SECONDS", "90"))
        self._semaphore = asyncio.Semaphore(int(os.getenv("SLM_CONCURRENCY", "2")))

    async def is_available(self) -> bool:
        if self.provider == "slm-backend":
            try:
                async with httpx.AsyncClient(timeout=2.5) as client:
                    resp = await client.get(f"{self.slm_backend_url}/health")
                    if resp.status_code < 400:
                        body = resp.json()
                        # Keep MongoDB cache keys accurate if slm-backend toggles use_external_slm
                        if isinstance(body, dict) and body.get("model"):
                            self.model = str(body["model"])
                        return True
            except Exception:
                pass

        try:
            async with httpx.AsyncClient(timeout=2.5) as client:
                resp = await client.get(f"{self.ollama_url}/")
                if resp.status_code < 400:
                    self.provider = "ollama"
                    return True
        except Exception:
            return False
        return False

    async def complete_json(
        self,
        system_prompt: str,
        user_payload: Dict[str, Any],
        json_schema: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        async with self._semaphore:
            if self.provider == "slm-backend":
                return await self._call_slm_backend(system_prompt, user_payload, json_schema)
            return await self._call_ollama(system_prompt, user_payload, json_schema)

    async def _call_slm_backend(
        self,
        system_prompt: str,
        user_payload: Dict[str, Any],
        json_schema: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        body = {
            "system_prompt": system_prompt,
            "user_payload": user_payload,
            "json_schema": json_schema,
        }
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            resp = await client.post(f"{self.slm_backend_url}{self.slm_backend_path}", json=body)
            resp.raise_for_status()
            payload = resp.json()

        if payload.get("model"):
            self.model = str(payload["model"])
        data = payload.get("data")
        if isinstance(data, dict):
            return data
        return _extract_json_object(str(data))

    async def _call_ollama(
        self,
        system_prompt: str,
        user_payload: Dict[str, Any],
        json_schema: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        body = {
            "model": self.model,
            "stream": False,
            "format": json_schema or "json",
            "options": {"temperature": 0.1},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(user_payload, sort_keys=True)},
            ],
        }
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            resp = await client.post(f"{self.ollama_url}/api/chat", json=body)
            resp.raise_for_status()
            content = resp.json()["message"]["content"]
        return _extract_json_object(content)


class RemoteLLMClient:
    """Async OpenAI-compatible client for selective complex fixture & adversarial synthesis."""

    def __init__(self):
        self.api_key = os.getenv("OPENAI_API_KEY", "").strip()
        self.base_url = os.getenv("OPENAI_BASE_URL") or None
        self.model = os.getenv("OPENAI_API_MODEL", "gpt-5-mini")
        self.temperature = float(os.getenv("LLM_TEMPERATURE", "1"))
        self._semaphore = asyncio.Semaphore(int(os.getenv("LLM_CONCURRENCY", "3")))
        self._client: Optional[AsyncOpenAI] = (
            AsyncOpenAI(api_key=self.api_key, base_url=self.base_url) if self.api_key else None
        )

    def is_available(self) -> bool:
        return self._client is not None

    async def complete_json(self, system_prompt: str, user_payload: Dict[str, Any]) -> Dict[str, Any]:
        if not self._client:
            raise RuntimeError("OPENAI_API_KEY is not configured")

        kwargs: Dict[str, Any] = {
            "model": self.model,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(user_payload, sort_keys=True)},
            ],
        }
        # GPT-5 / reasoning models only accept default temperature (1); omit to avoid 400 errors.
        if not self.model.lower().startswith(("gpt-5", "o1", "o3", "o4")):
            kwargs["temperature"] = self.temperature

        async with self._semaphore:
            response = await self._client.chat.completions.create(**kwargs)
        content = response.choices[0].message.content or "{}"
        return _extract_json_object(content)