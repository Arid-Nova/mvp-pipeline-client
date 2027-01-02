import asyncio
import hashlib
import json
import os
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional
from pymongo import MongoClient


def stable_hash(payload: Any) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class AgentOutputCache:
    """Content-addressed MongoDB cache with bulk preload and incremental writes."""

    def __init__(self, collection_name: str = "scenario_agent_cache"):
        self._collection = None
        mongo_uri = os.getenv("MONGO_URI")
        if not mongo_uri:
            return

        try:
            user = os.getenv("MONGO_USER")
            password = os.getenv("MONGO_PASSWORD")
            db_name = os.getenv("MONGO_DB", "aridnova-testing")
            auth_source = os.getenv("MONGO_AUTH_SOURCE", "admin")

            kwargs: Dict[str, Any] = {"serverSelectionTimeoutMS": 3000}
            if user and password:
                kwargs.update({"username": user, "password": password, "authSource": auth_source})

            client = MongoClient(mongo_uri, **kwargs)
            self._collection = client[db_name][collection_name]
            self._collection.create_index("cache_key", unique=True)
        except Exception as exc:
            print(f"[AgentOutputCache] MongoDB cache unavailable, continuing without cache: {exc}", flush=True)
            self._collection = None

    @staticmethod
    def build_key(agent_name: str, input_payload: Any, model_id: str, prompt_version: str) -> str:
        return stable_hash({
            "agent": agent_name,
            "input": input_payload,
            "model": model_id,
            "prompt_version": prompt_version,
        })

    async def get_many(self, cache_keys: Iterable[str], chunk_size: int = 500) -> Dict[str, Dict[str, Any]]:
        if self._collection is None:
            return {}
        unique_keys: List[str] = list(dict.fromkeys(k for k in cache_keys if k))
        if not unique_keys:
            return {}

        def _query() -> Dict[str, Dict[str, Any]]:
            found: Dict[str, Dict[str, Any]] = {}
            for i in range(0, len(unique_keys), chunk_size):
                batch = unique_keys[i : i + chunk_size]
                cursor = self._collection.find(
                    {"cache_key": {"$in": batch}},
                    {"_id": 0, "cache_key": 1, "output": 1},
                )
                for doc in cursor:
                    if "cache_key" in doc and "output" in doc:
                        found[doc["cache_key"]] = doc["output"]
            return found

        try:
            return await asyncio.to_thread(_query)
        except Exception:
            return {}

    async def get(self, cache_key: str) -> Optional[Dict[str, Any]]:
        if self._collection is None:
            return None
        try:
            doc = await asyncio.to_thread(
                self._collection.find_one, {"cache_key": cache_key}, {"_id": 0, "output": 1}
            )
            return doc["output"] if doc else None
        except Exception:
            return None

    async def set(self, cache_key: str, agent_name: str, model_id: str, output: Dict[str, Any]) -> None:
        if self._collection is None:
            return
        try:
            await asyncio.to_thread(
                self._collection.update_one,
                {"cache_key": cache_key},
                {
                    "$set": {
                        "cache_key": cache_key,
                        "agent": agent_name,
                        "model": model_id,
                        "output": output,
                        "updated_at": datetime.now(timezone.utc),
                    }
                },
                upsert=True,
            )
        except Exception:
            return