from contextlib import asynccontextmanager

from fastapi import FastAPI

from .media import clean_staging, router as media_router
from .transcriptions import router as transcription_router


@asynccontextmanager
async def lifespan(app: FastAPI):
    clean_staging()
    yield


app = FastAPI(
    title="Amharic STT Studio",
    version="0.1.0",
    lifespan=lifespan,
)
app.include_router(media_router)
app.include_router(transcription_router)


@app.get("/health")
def health():
    return {"status": "ok"}
