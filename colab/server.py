from __future__ import annotations

import asyncio
import gc
import json
import logging
import os
import subprocess
import tempfile
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import ctranslate2
import httpx
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("colab-whisper")

ALLOWED_WHISPER_MODELS: tuple[str, ...] = (
    "large-v3-turbo",
    "large-v3",
    "medium",
    "small",
    "base",
)

DEFAULT_WHISPER_MODEL = os.getenv("WHISPER_MODEL", "large-v3-turbo").strip() or "large-v3-turbo"
if DEFAULT_WHISPER_MODEL not in ALLOWED_WHISPER_MODELS:
    DEFAULT_WHISPER_MODEL = "large-v3-turbo"

REQUESTED_DEVICE = os.getenv("WHISPER_DEVICE", "auto").strip().lower() or "auto"
REQUESTED_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "").strip()
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434").strip().rstrip("/")
DEFAULT_OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5:7b").strip() or "qwen2.5:7b"

SAMPLE_RATE = 16000
SILENCE_RMS_THRESHOLD = 0.012
SILENCE_TIMEOUT_SEC = 0.9
MIN_UTTERANCE_SEC = 0.6
MAX_UTTERANCE_SEC = 18.0
INTERIM_INTERVAL_SEC = 1.5
INITIAL_ID_PROMPT = "Transkripsi percakapan bahasa Indonesia yang jelas."


def detect_hardware() -> tuple[str, str, str | None, int | None]:
    """Detects CUDA GPU via CTranslate2 and nvidia-smi, falling back cleanly to CPU if absent."""
    cuda_count = 0
    try:
        cuda_count = ctranslate2.get_cuda_device_count()
    except Exception as exc:
        logger.warning("CTranslate2 CUDA check failed: %s", exc)

    if REQUESTED_DEVICE == "cpu":
        device = "cpu"
    elif REQUESTED_DEVICE == "cuda":
        if cuda_count > 0:
            device = "cuda"
        else:
            logger.warning("WHISPER_DEVICE=cuda requested but no CUDA GPU detected; falling back to CPU.")
            device = "cpu"
    else:
        device = "cuda" if cuda_count > 0 else "cpu"

    compute_type = REQUESTED_COMPUTE_TYPE or ("float16" if device == "cuda" else "int8")

    gpu_name: str | None = None
    vram_total_mb: int | None = None
    try:
        res = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            first_line = res.stdout.strip().splitlines()[0]
            parts = [p.strip() for p in first_line.split(",")]
            if parts:
                gpu_name = parts[0]
            if len(parts) > 1 and parts[1].isdigit():
                vram_total_mb = int(parts[1])
    except Exception:
        pass

    return device, compute_type, gpu_name, vram_total_mb


DEVICE, COMPUTE_TYPE, GPU_NAME, VRAM_TOTAL_MB = detect_hardware()

_model_lock = threading.Lock()
_loaded_model: WhisperModel | None = None
_loaded_model_name: str | None = None
_actual_model_id: str | None = None


def _instantiate_whisper_model(model_name: str) -> tuple[WhisperModel, str]:
    candidates = [model_name]
    if model_name == "large-v3-turbo":
        candidates.extend(["mobiuslabsgmbh/faster-whisper-large-v3-turbo", "large-v3"])

    last_exc: Exception | None = None
    for candidate in candidates:
        try:
            logger.info(
                "Loading faster-whisper model '%s' on device=%s compute_type=%s...",
                candidate,
                DEVICE,
                COMPUTE_TYPE,
            )
            instance = WhisperModel(candidate, device=DEVICE, compute_type=COMPUTE_TYPE)
            logger.info("Loaded model '%s' successfully.", candidate)
            return instance, candidate
        except Exception as exc:
            last_exc = exc
            logger.warning("Failed to load model '%s': %s", candidate, exc)

    raise RuntimeError(f"Unable to load Whisper model '{model_name}': {last_exc}")


def get_whisper_model(model_name: str = DEFAULT_WHISPER_MODEL) -> WhisperModel:
    """Thread-safe lazy loader / switcher for WhisperModel."""
    global _loaded_model, _loaded_model_name, _actual_model_id
    requested = model_name if model_name in ALLOWED_WHISPER_MODELS else DEFAULT_WHISPER_MODEL

    with _model_lock:
        if _loaded_model is not None and _loaded_model_name == requested:
            return _loaded_model

        if _loaded_model is not None:
            logger.info("Unloading previous model '%s' to switch to '%s'...", _loaded_model_name, requested)
            _loaded_model = None
            _loaded_model_name = None
            _actual_model_id = None
            gc.collect()

        instance, actual_id = _instantiate_whisper_model(requested)
        _loaded_model = instance
        _loaded_model_name = requested
        _actual_model_id = actual_id
        return _loaded_model


def _transcribe_file_sync(
    file_path: str,
    model_name: str,
    language: str | None,
    prompt: str | None,
    temperature: float,
) -> dict[str, Any]:
    with _model_lock:
        global _loaded_model, _loaded_model_name, _actual_model_id
        if _loaded_model is None or _loaded_model_name != model_name:
            if _loaded_model is not None:
                _loaded_model = None
                gc.collect()
            _loaded_model, _actual_model_id = _instantiate_whisper_model(model_name)
            _loaded_model_name = model_name

        segments_iter, info = _loaded_model.transcribe(
            file_path,
            language=language or None,
            beam_size=5,
            temperature=temperature,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            initial_prompt=prompt or None,
            condition_on_previous_text=False,
        )
        segments_raw = list(segments_iter)

    segment_list: list[dict[str, Any]] = []
    texts: list[str] = []
    for idx, seg in enumerate(segments_raw):
        txt = (seg.text or "").strip()
        if not txt:
            continue
        segment_list.append(
            {
                "id": idx,
                "start": round(float(seg.start), 2),
                "end": round(float(seg.end), 2),
                "text": txt,
            }
        )
        texts.append(txt)

    full_text = " ".join(texts).strip()
    return {
        "task": "transcribe",
        "language": getattr(info, "language", None) or language or "id",
        "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
        "text": full_text,
        "segments": segment_list,
    }


def _transcribe_pcm_sync(
    audio_f32: np.ndarray,
    model_name: str,
    language: str,
    beam_size: int,
) -> str:
    with _model_lock:
        global _loaded_model, _loaded_model_name, _actual_model_id
        if _loaded_model is None or _loaded_model_name != model_name:
            if _loaded_model is not None:
                _loaded_model = None
                gc.collect()
            _loaded_model, _actual_model_id = _instantiate_whisper_model(model_name)
            _loaded_model_name = model_name

        segments_iter, _ = _loaded_model.transcribe(
            audio_f32,
            language=language,
            beam_size=beam_size,
            vad_filter=False,
            condition_on_previous_text=False,
            initial_prompt=INITIAL_ID_PROMPT if language == "id" else None,
        )
        texts = [(seg.text or "").strip() for seg in segments_iter if seg.text and seg.text.strip()]

    result = " ".join(texts).strip()
    if result.startswith(INITIAL_ID_PROMPT):
        result = result[len(INITIAL_ID_PROMPT) :].strip()
    return result


async def _fetch_ollama_models() -> tuple[bool, list[str]]:
    try:
        async with httpx.AsyncClient(timeout=1.5) as client:
            resp = await client.get(f"{OLLAMA_URL}/api/tags")
            if resp.status_code == 200:
                payload = resp.json()
                models = [
                    m["name"]
                    for m in payload.get("models", [])
                    if isinstance(m, dict) and m.get("name")
                ]
                return True, models
    except Exception:
        pass
    return False, []


@asynccontextmanager
async def lifespan(_app: FastAPI):
    logger.info(
        "Colab Whisper server starting | device=%s compute_type=%s gpu=%s vram=%sMB default_model=%s",
        DEVICE,
        COMPUTE_TYPE,
        GPU_NAME or "CPU",
        VRAM_TOTAL_MB or 0,
        DEFAULT_WHISPER_MODEL,
    )
    try:
        await asyncio.to_thread(get_whisper_model, DEFAULT_WHISPER_MODEL)
    except Exception as exc:
        logger.error("Failed to warm-load default Whisper model on startup: %s", exc)
    yield


app = FastAPI(title="Transkrip Kilat - Colab GPU Server", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, Any]:
    ollama_available, ollama_models = await _fetch_ollama_models()
    return {
        "status": "ok",
        "provider": "colab",
        "device": DEVICE,
        "compute_type": COMPUTE_TYPE,
        "gpu_name": GPU_NAME,
        "vram_total_mb": VRAM_TOTAL_MB,
        "whisper_model": _loaded_model_name or DEFAULT_WHISPER_MODEL,
        "actual_model_id": _actual_model_id,
        "model_loaded": _loaded_model is not None,
        "ollama_available": ollama_available,
        "ollama_models": ollama_models,
    }


@app.get("/v1/models")
async def list_models() -> dict[str, Any]:
    data: list[dict[str, Any]] = [
        {"id": m, "object": "model", "owned_by": "colab-whisper"}
        for m in ALLOWED_WHISPER_MODELS
    ]
    ollama_available, ollama_models = await _fetch_ollama_models()
    if ollama_available:
        for m in ollama_models:
            data.append({"id": m, "object": "model", "owned_by": "colab-ollama"})
    return {"object": "list", "data": data}


@app.post("/v1/audio/transcriptions")
async def create_transcription(
    file: UploadFile = File(...),
    model: str = Form(DEFAULT_WHISPER_MODEL),
    language: str | None = Form(None),
    response_format: str = Form("verbose_json"),
    prompt: str | None = Form(None),
    temperature: float = Form(0.0),
):
    requested_model = model.strip() if model else DEFAULT_WHISPER_MODEL
    if requested_model not in ALLOWED_WHISPER_MODELS:
        raise HTTPException(
            status_code=400,
            detail=f"Model '{requested_model}' tidak didukung. Pilih: {', '.join(ALLOWED_WHISPER_MODELS)}",
        )

    lang_code = language.split("-")[0].strip().lower() if language else None
    suffix = Path(file.filename or "audio.webm").suffix or ".webm"

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="File audio kosong.")

    tmp_path = ""
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(raw_bytes)
            tmp_path = tmp.name

        result = await asyncio.to_thread(
            _transcribe_file_sync,
            tmp_path,
            requested_model,
            lang_code,
            prompt,
            float(temperature),
        )
    except Exception as exc:
        logger.exception("Transcription error: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    fmt = (response_format or "verbose_json").strip().lower()
    if fmt == "text":
        return PlainTextResponse(result["text"])
    if fmt == "json":
        return JSONResponse({"text": result["text"]})
    return JSONResponse(result)


@app.websocket("/ws/transcribe")
async def ws_transcribe(
    websocket: WebSocket,
    language: str = "id",
    model: str = DEFAULT_WHISPER_MODEL,
):
    await websocket.accept()
    lang_code = (language or "id").split("-")[0].strip().lower() or "id"
    target_model = model.strip() if model and model.strip() in ALLOWED_WHISPER_MODELS else DEFAULT_WHISPER_MODEL

    try:
        await asyncio.to_thread(get_whisper_model, target_model)
    except Exception as exc:
        await websocket.send_json({"type": "error", "message": f"Gagal memuat model Whisper: {exc}"})
        await websocket.close(code=1011)
        return

    await websocket.send_json(
        {
            "type": "ready",
            "device": DEVICE,
            "compute_type": COMPUTE_TYPE,
            "gpu_name": GPU_NAME,
            "model": _loaded_model_name or target_model,
        }
    )

    speech_chunks: list[np.ndarray] = []
    speech_samples = 0
    total_active_samples = 0
    utterance_start_sec: float | None = None
    silence_accum_sec = 0.0
    last_interim_samples = 0
    is_paused = False

    def clear_utterance() -> None:
        nonlocal speech_chunks, speech_samples, utterance_start_sec, silence_accum_sec, last_interim_samples
        speech_chunks = []
        speech_samples = 0
        utterance_start_sec = None
        silence_accum_sec = 0.0
        last_interim_samples = 0

    async def finalize_utterance(min_sec: float = MIN_UTTERANCE_SEC) -> None:
        if speech_samples <= 0 or not speech_chunks:
            clear_utterance()
            return

        voiced_sec = (speech_samples / SAMPLE_RATE) - silence_accum_sec
        total_sec = speech_samples / SAMPLE_RATE
        if max(voiced_sec, 0.0) < min_sec and total_sec < min_sec:
            clear_utterance()
            return

        audio_f32 = np.concatenate(speech_chunks)
        start_sec = utterance_start_sec if utterance_start_sec is not None else max(
            0.0, (total_active_samples / SAMPLE_RATE) - total_sec
        )
        end_sec = max(start_sec + 0.5, total_active_samples / SAMPLE_RATE)
        clear_utterance()

        try:
            final_text = await asyncio.to_thread(
                _transcribe_pcm_sync, audio_f32, target_model, lang_code, 3
            )
        except Exception as exc:
            logger.exception("WS final decode failed: %s", exc)
            await websocket.send_json({"type": "error", "message": str(exc)})
            return
        finally:
            del audio_f32

        if final_text:
            await websocket.send_json(
                {
                    "type": "final",
                    "text": final_text,
                    "start": round(start_sec, 1),
                    "end": round(end_sec, 1),
                }
            )

    try:
        while True:
            message = await websocket.receive()
            msg_type = message.get("type")
            if msg_type == "websocket.disconnect":
                break

            raw_bytes = message.get("bytes")
            if raw_bytes is not None:
                if is_paused or len(raw_bytes) < 2:
                    continue

                usable_len = len(raw_bytes) - (len(raw_bytes) % 2)
                if usable_len <= 0:
                    continue

                pcm = np.frombuffer(raw_bytes[:usable_len], dtype="<i2").astype(np.float32) / 32768.0
                chunk_sec = len(pcm) / SAMPLE_RATE
                rms = float(np.sqrt(np.mean(pcm * pcm)))

                total_active_samples += len(pcm)
                current_sec = total_active_samples / SAMPLE_RATE

                if rms >= SILENCE_RMS_THRESHOLD:
                    if utterance_start_sec is None:
                        utterance_start_sec = max(0.0, current_sec - chunk_sec)
                    speech_chunks.append(pcm)
                    speech_samples += len(pcm)
                    silence_accum_sec = 0.0

                    if (
                        (speech_samples - last_interim_samples) / SAMPLE_RATE >= INTERIM_INTERVAL_SEC
                        and speech_samples / SAMPLE_RATE >= MIN_UTTERANCE_SEC
                    ):
                        audio_snapshot = np.concatenate(speech_chunks)
                        last_interim_samples = speech_samples
                        try:
                            interim_text = await asyncio.to_thread(
                                _transcribe_pcm_sync, audio_snapshot, target_model, lang_code, 1
                            )
                            if interim_text:
                                await websocket.send_json({"type": "interim", "text": interim_text})
                        except Exception as exc:
                            logger.warning("WS interim decode error: %s", exc)
                        finally:
                            del audio_snapshot

                    if speech_samples / SAMPLE_RATE >= MAX_UTTERANCE_SEC:
                        await finalize_utterance()
                else:
                    if speech_samples > 0:
                        silence_accum_sec += chunk_sec
                        speech_chunks.append(pcm)
                        speech_samples += len(pcm)
                        if silence_accum_sec >= SILENCE_TIMEOUT_SEC:
                            await finalize_utterance()
                continue

            raw_text = message.get("text")
            if raw_text:
                try:
                    ctrl = json.loads(raw_text)
                except json.JSONDecodeError:
                    continue

                action = ctrl.get("type")
                if action == "pause":
                    await finalize_utterance(min_sec=0.3)
                    is_paused = True
                elif action == "resume":
                    is_paused = False
                    silence_accum_sec = 0.0
                elif action == "flush":
                    await finalize_utterance(min_sec=0.3)
                    await websocket.send_json({"type": "flushed"})
                elif action == "keepalive":
                    await websocket.send_json({"type": "pong"})

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning("WebSocket session ended with error: %s", exc)
    finally:
        clear_utterance()


@app.post("/v1/chat/completions")
async def proxy_chat_completions(request: Request):
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Payload JSON tidak valid.") from exc

    ollama_available, ollama_models = await _fetch_ollama_models()
    if not ollama_available:
        return JSONResponse(
            status_code=503,
            content={
                "error": {
                    "message": (
                        "Ollama LLM belum aktif di Google Colab. Jalankan ulang dengan "
                        "`bash colab/start_colab.sh --with-llm`, atau gunakan API Key "
                        "Gemini/Groq/OpenAI di Pengaturan."
                    )
                }
            },
        )

    requested_model = str(body.get("model") or "").strip()
    if not requested_model or requested_model in ALLOWED_WHISPER_MODELS:
        if DEFAULT_OLLAMA_MODEL in ollama_models:
            body["model"] = DEFAULT_OLLAMA_MODEL
        elif ollama_models:
            body["model"] = ollama_models[0]
        else:
            body["model"] = DEFAULT_OLLAMA_MODEL

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            resp = await client.post(f"{OLLAMA_URL}/v1/chat/completions", json=body)
            content_type = resp.headers.get("content-type", "")
            if "application/json" in content_type:
                return JSONResponse(status_code=resp.status_code, content=resp.json())
            return PlainTextResponse(status_code=resp.status_code, content=resp.text)
    except httpx.RequestError:
        return JSONResponse(
            status_code=503,
            content={
                "error": {
                    "message": (
                        "Ollama LLM belum aktif di Google Colab. Jalankan ulang dengan "
                        "`bash colab/start_colab.sh --with-llm`, atau gunakan API Key "
                        "Gemini/Groq/OpenAI di Pengaturan."
                    )
                }
            },
        )


# Static React SPA serving (must be registered AFTER all API & WS routes)
ROOT_DIR = Path(__file__).resolve().parent.parent
DIST_DIR = ROOT_DIR / "dist"
INDEX_HTML = DIST_DIR / "index.html"

if INDEX_HTML.is_file():
    ASSETS_DIR = DIST_DIR / "assets"
    if ASSETS_DIR.is_dir():
        app.mount("/assets", StaticFiles(directory=str(ASSETS_DIR)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        dist_resolved = DIST_DIR.resolve()
        if full_path:
            candidate = (DIST_DIR / full_path).resolve()
            if candidate.is_file() and candidate.is_relative_to(dist_resolved):
                return FileResponse(candidate)
        return FileResponse(INDEX_HTML)
