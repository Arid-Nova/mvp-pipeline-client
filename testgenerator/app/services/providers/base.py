from abc import ABC, abstractmethod

# The user prompt names the language and framework, so this must not name one.
SYSTEM_PROMPT = (
    "You are an expert Test Generation Assistant. "
    "Output ONLY valid test code in the language and framework the prompt asks for. "
    "Do not include markdown code fences."
)

class LLMProvider(ABC):
    @abstractmethod
    async def generate_test(self, prompt: str) -> str:
        """Asynchronously generates test code based on the prompt."""
        pass
