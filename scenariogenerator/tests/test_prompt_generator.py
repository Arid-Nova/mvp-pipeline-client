import unittest

from app.prompt_generator import generate_prompts

TEMPLATES = (
    "entrypoint_status_matrix",
    "entrypoint_public_sensitive",
    "downstream_consistent_path",
    "downstream_inconsistency_cot",
    "downstream_inconsistency_simple",
)


class InvalidTokenRuleTests(unittest.TestCase):
    def test_every_rule_accepts_the_same_statuses_and_not_just_401(self):
        for template in TEMPLATES:
            for language in ("python", "java", "curl"):
                with self.subTest(template=template, language=language):
                    self.check_rules(template, language)

    def check_rules(self, template, language):
        scenario = {
            "_id": "1",
            "scenario_id": "scn_a",
            "prompt_template_id": template,
            "prompt_context": {"template_id": template},
            "policy_inconsistencies": ["OverPermissiveDownstream"] if "inconsistency" in template else [],
        }

        prompt = generate_prompts([scenario], language=language)[0]["prompt"]

        rules = [line for line in prompt.splitlines() if "INVALID_TOKEN" in line and "expect" in line]
        self.assertTrue(rules)
        for rule in rules:
            for status in ("400", "401", "403", "500", "502", "503"):
                self.assertIn(status, rule)
            self.assertIn("Never accept only 401", rule)


if __name__ == "__main__":
    unittest.main()
