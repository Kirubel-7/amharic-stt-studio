"""Local-only Gemini settings. Never serialize credential objects or remote errors."""
from typing import Literal

import requests
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, SecretStr, field_validator

from .media import local_only
from .providers import GeminiProvider, ProviderType, credentials, list_providers


class _PrivateRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def private(request: Request) -> Response:
            try:
                response = await handle(request)
            except RequestValidationError:
                # FastAPI's default 422 includes rejected input and field names.
                raise HTTPException(422, "Provide a single nonempty api_key string.") from None
            response.headers["Cache-Control"] = "no-store"
            return response

        return private


router = APIRouter(prefix="/providers/gemini", dependencies=[Depends(local_only)], route_class=_PrivateRoute)


class KeyInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    api_key: SecretStr

    @field_validator("api_key")
    @classmethod
    def validate_key(cls, key: SecretStr) -> SecretStr:
        value = key.get_secret_value().strip()
        if not 1 <= len(value) <= 512 or not all(33 <= ord(c) <= 126 for c in value):
            raise ValueError("Invalid API key")
        return SecretStr(value)


class GeminiConfig(BaseModel):
    configured: bool
    credential_source: credentials.Source
    secure_storage_available: bool
    model_id: str
    provider_type: ProviderType


def _config(credential: credentials.Credential) -> GeminiConfig:
    metadata = next(item for item in list_providers() if item.id == "gemini")
    return GeminiConfig(
        configured=credential.key is not None,
        credential_source=credential.source,
        secure_storage_available=credential.storage_available,
        model_id=metadata.model_id,
        provider_type=metadata.provider_type,
    )


@router.get("/config")
def config() -> GeminiConfig:
    return _config(credentials.resolve())


def _update(key: SecretStr | None) -> GeminiConfig:
    try:
        return _config(credentials.update(key))
    except credentials.StorageUnavailable:
        raise HTTPException(503, "Cannot verify the change. Unlock or enable the system credential store and retry.") from None


@router.put("/credentials", max_body_size=4096)
def save(body: KeyInput) -> GeminiConfig:
    return _update(body.api_key)


@router.delete("/credentials")
def remove() -> GeminiConfig:
    return _update(None)


class ConnectionResult(BaseModel):
    model_id: str
    credential_source: credentials.Source
    check: Literal["model_metadata"] = "model_metadata"
    transcription_verified: Literal[False] = False


@router.post("/test-connection")
def test_connection() -> ConnectionResult:
    credential = credentials.resolve()
    if credential.key is None:
        raise HTTPException(409, "No Gemini credential available. Unlock the store, save a key or set GEMINI_API_KEY.")
    model = GeminiProvider.MODEL_ID
    invalid_key = False
    try:
        response = requests.get(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}",
            headers={"x-goog-api-key": credential.key.get_secret_value()},
            timeout=(5, 10), allow_redirects=False,
        )
        if response.status_code == 400:
            details = response.json().get("error", {}).get("details", [])
            invalid_key = any(item.get("reason") in ("API_KEY_INVALID", "API_KEY_EXPIRED") for item in details)
        if response.status_code == 200:
            data = response.json()
            if isinstance(data, dict) and data.get("name") == f"models/{model}":
                return ConnectionResult(model_id=model, credential_source=credential.source)
    except requests.Timeout:
        raise HTTPException(504, "Gemini timed out. Retry later.") from None
    except requests.ConnectionError:
        raise HTTPException(502, "Cannot reach Gemini. Check network and TLS settings.") from None
    except Exception:
        raise HTTPException(502, "Could not verify Gemini model metadata.") from None

    if invalid_key:
        raise HTTPException(401, "Gemini rejected the API key. Replace it and retry.")
    code, detail = {
        400: (400, "Gemini rejected the request. Check the API key and model."),
        401: (401, "Gemini authentication failed. Check the API key."),
        403: (403, "Gemini denied access. Check key restrictions and API permissions."),
        404: (404, "Model metadata is unavailable. Transcription access is unverified."),
        429: (429, "Gemini quota or rate limit reached. Check quota or retry later."),
        408: (504, "Gemini timed out. Retry later."),
        504: (504, "Gemini timed out. Retry later."),
    }.get(response.status_code, (502, "Could not verify Gemini model metadata."))
    raise HTTPException(code, detail)
