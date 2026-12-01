import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.services.providers.anthropic_provider import AnthropicProvider
from app.services.providers.llama_provider import LlamaProvider
from app.services.providers.openai_provider import OpenAIProvider

PROVIDERS = "app.services.providers"
CHAT_REPLY = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=" code "))])
ANTHROPIC_REPLY = SimpleNamespace(content=[SimpleNamespace(text=" code ")])


class ProviderPromptTests(unittest.IsolatedAsyncioTestCase):
    def assert_follows_the_requested_language(self, system_prompt):
        self.assertIn("the language and framework the prompt asks for", system_prompt)
        self.assertNotIn("java", system_prompt.lower())

    async def check_chat_provider(self, provider_class, client_path):
        with patch(client_path) as client_class:
            create = client_class.return_value.chat.completions.create = AsyncMock(return_value=CHAT_REPLY)
            result = await provider_class("model").generate_test("Write pytest tests")

        system, user = create.await_args.kwargs["messages"]
        self.assertEqual(result, "code")
        self.assertEqual(system["role"], "system")
        self.assert_follows_the_requested_language(system["content"])
        self.assertEqual(user, {"role": "user", "content": "Write pytest tests"})

    async def test_openai(self):
        await self.check_chat_provider(OpenAIProvider, f"{PROVIDERS}.openai_provider.AsyncOpenAI")

    async def test_llama(self):
        await self.check_chat_provider(LlamaProvider, f"{PROVIDERS}.llama_provider.AsyncGroq")

    async def test_anthropic(self):
        with patch(f"{PROVIDERS}.anthropic_provider.AsyncAnthropic") as client_class:
            create = client_class.return_value.messages.create = AsyncMock(return_value=ANTHROPIC_REPLY)
            result = await AnthropicProvider("model").generate_test("Write pytest tests")

        self.assertEqual(result, "code")
        self.assert_follows_the_requested_language(create.await_args.kwargs["system"])
        self.assertEqual(
            create.await_args.kwargs["messages"], [{"role": "user", "content": "Write pytest tests"}]
        )


if __name__ == "__main__":
    unittest.main()
