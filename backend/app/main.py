from fastapi import FastAPI

app = FastAPI(
    title="Amharic STT Studio",
    version="0.1.0"
)


@app.get("/health")
def health():
    return {"status": "ok"}