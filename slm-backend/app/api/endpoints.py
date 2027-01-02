from fastapi import APIRouter, HTTPException
from ..models.schemas import (
    JsonInferenceRequest,
    JsonInferenceResponse,
    PipelineSummaryRequest,
    PipelineSummaryResponse,
)
from ..services.llm_gateway import llm_gateway
from ..services.summerizer_cot import summarizer_service
import traceback

import time
import gzip
import json
from fastapi import APIRouter, Request, HTTPException
from pydantic import ValidationError

router = APIRouter()

@router.post("/summaries", response_model=PipelineSummaryResponse,
             responses={500: {"description": "Internal server error"}})
async def create_summary(request: Request):
    t0 = time.monotonic()
    try:
        raw_body = await request.body()

        try:
            decompressed_bytes = gzip.decompress(raw_body)
        except Exception:
            decompressed_bytes = raw_body

        json_data = json.loads(decompressed_bytes)
        payload = PipelineSummaryRequest(**json_data)
        result_steps, cached = await summarizer_service.summarize(
            payload.nodes,
            payload.connections,
            distilled=payload.distilled,
            system_name=payload.system_name,
            repositories=payload.repositories,
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        print(
            f"[summaries] steps={len(result_steps)} cached={cached} "
            f"distilled={payload.distilled} elapsed={elapsed_ms}ms",
            flush=True,
        )
        return PipelineSummaryResponse(steps=result_steps, cached=cached, elapsed_ms=elapsed_ms)

    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Payload could not be parsed as valid JSON.")
    except ValidationError as e:
        raise HTTPException(status_code=422, detail=e.errors())
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/infer/json", response_model=JsonInferenceResponse,
             responses={500: {"description": "Internal server error"}})
async def infer_json(payload: JsonInferenceRequest):
    try:
        data = await llm_gateway.complete_json(
            system_prompt=payload.system_prompt,
            user_payload=payload.user_payload,
            json_schema=payload.json_schema,
        )
        return JsonInferenceResponse(
            data=data,
            model=llm_gateway.model_name,
            provider=llm_gateway.provider,
        )
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=f"Model returned invalid JSON: {exc}")
    except Exception as exc:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))