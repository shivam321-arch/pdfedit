"""PDF Editor web app — FastAPI backend.

Run locally:  uvicorn app:app --reload   then open http://127.0.0.1:8000
"""
import io
import time
import uuid
from pathlib import Path

import pymupdf
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

import engine

app = FastAPI(title="PDF Editor")
STATIC = Path(__file__).parent / "static"
MAX_MB = 20
SESSION_TTL = 60 * 60  # uploaded files are forgotten after 1 hour

# in-memory sessions: id -> {"name", "history": [bytes...], "touched": ts}
SESSIONS: dict[str, dict] = {}


def _cleanup():
    now = time.time()
    for k in [k for k, v in SESSIONS.items() if now - v["touched"] > SESSION_TTL]:
        SESSIONS.pop(k, None)


def _get(doc_id: str):
    s = SESSIONS.get(doc_id)
    if not s:
        raise HTTPException(404, "File expired. Please upload again.")
    s["touched"] = time.time()
    return s


def _open(s):
    return pymupdf.open(stream=s["history"][-1], filetype="pdf")


def _commit(s, doc):
    s["history"].append(doc.tobytes(garbage=3, deflate=True))
    s["history"] = s["history"][-30:]  # keep last 30 versions for undo


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    _cleanup()
    data = await file.read()
    if len(data) > MAX_MB * 1024 * 1024:
        raise HTTPException(413, f"File is larger than {MAX_MB} MB")
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception:
        raise HTTPException(400, "This does not look like a valid PDF")
    if doc.needs_pass:
        raise HTTPException(400, "This PDF is password-protected")
    has_text = any(p.get_text("text").strip() for p in doc)
    doc_id = uuid.uuid4().hex
    SESSIONS[doc_id] = {"name": file.filename or "document.pdf", "history": [data], "touched": time.time()}
    return {"id": doc_id, "pages": doc.page_count, "has_text": has_text,
            "sizes": [[p.rect.width, p.rect.height] for p in doc]}


@app.get("/api/doc/{doc_id}/page/{n}.png")
def page_png(doc_id: str, n: int, v: int = 0, scale: float = 2.0):
    doc = _open(_get(doc_id))
    if not 0 <= n < doc.page_count:
        raise HTTPException(404, "No such page")
    pix = doc[n].get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
    return Response(pix.tobytes("png"), media_type="image/png", headers={"Cache-Control": "no-store"})


@app.get("/api/doc/{doc_id}/page/{n}/words")
def page_words(doc_id: str, n: int):
    doc = _open(_get(doc_id))
    return {"words": engine.words_json(doc[n])}


class EditReq(BaseModel):
    page: int
    word_ids: list[int]
    text: str
    reflow: bool = True


@app.post("/api/doc/{doc_id}/edit")
def edit(doc_id: str, req: EditReq):
    s = _get(doc_id)
    doc = _open(s)
    try:
        info = engine.replace_words(doc, engine.FontCache(doc), req.page, req.word_ids, req.text, reflow=req.reflow)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _commit(s, doc)
    return {"ok": True, **info, "versions": len(s["history"])}


class AddReq(BaseModel):
    page: int
    x: float
    y: float  # baseline position in PDF points
    text: str
    size: float | None = None
    color: str | None = None
    match_nearby: bool = True


@app.post("/api/doc/{doc_id}/add")
def add(doc_id: str, req: AddReq):
    s = _get(doc_id)
    doc = _open(s)
    page = doc[req.page]
    style = engine.nearby_style(page, req.x, req.y) if req.match_nearby else None
    if style:
        style = dict(style)
        if req.size:
            style["size"] = req.size
        if req.color:
            style["color"] = int(req.color.lstrip("#"), 16)
        info = engine.write_text(page, engine.FontCache(doc), style, req.text, (req.x, req.y))
    else:
        info = engine.add_text(doc, req.page, req.x, req.y, req.text,
                               size=req.size or 11, color=req.color or "#000000")
    _commit(s, doc)
    return {"ok": True, **info, "versions": len(s["history"])}


@app.post("/api/doc/{doc_id}/undo")
def undo(doc_id: str):
    s = _get(doc_id)
    if len(s["history"]) > 1:
        s["history"].pop()
    return {"ok": True, "versions": len(s["history"])}


@app.get("/api/doc/{doc_id}/download")
def download(doc_id: str):
    s = _get(doc_id)
    name = s["name"].rsplit(".", 1)[0] + "_edited.pdf"
    return StreamingResponse(io.BytesIO(s["history"][-1]), media_type="application/pdf",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})
