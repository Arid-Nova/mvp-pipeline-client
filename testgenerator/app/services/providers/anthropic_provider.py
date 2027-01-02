from anthropic import AsyncAnthropic
from .base import SYSTEM_PROMPT, LLMProvider
from .errors import TestGenerationError
import os

class AnthropicProvider(LLMProvider):
    def __init__(self, model_name: str):
        self.model_name = model_name
        self.client = AsyncAnthropic(api_key=os.getenv("ANTHROPIC_API_KEY"))
        self.temperature = float(os.getenv("LLM_TEMPERATURE", 0.2))

    async def generate_test(self, prompt: str) -> str:
        try:
            response = await self.client.messages.create(
                model=self.model_name,
                max_tokens=4000,
                system=SYSTEM_PROMPT,
                messages=[
                    {"role": "user", "content": prompt}
                ],
                temperature=self.temperature,
            )
            return response.content[0].text.strip()
        except Exception as e:
            raise TestGenerationError(str(e)) from e