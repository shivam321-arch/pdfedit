"""PDFEdit web app — FastAPI backend.

Run locally:  uvicorn app:app --reload   then open http://127.0.0.1:8000
"""
import io
import mimetypes
import os
import tempfile
import threading
import time
import uuid
import zipfile
from pathlib import Path

import pymupdf
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import engine

mimetypes.add_type("text/javascript", ".mjs")
app = FastAPI(title="PDFEdit")
STATIC = Path(__file__).parent / "static"
MAX_MB = 50
SESSION_TTL = 60 * 60            # uploaded files are forgotten after 1 hour
HISTORY_MAX_STEPS = 30

# id -> {"name", "doc": Document, "undo": [(page_no, one-page PDF bytes)], "lock": Lock, "touched": ts}
SESSIONS: dict[str, dict] = {}
_global_lock = threading.Lock()


def _cleanup():
    now = time.time()
    with _global_lock:
        for k in [k for k, v in SESSIONS.items() if now - v["touched"] > SESSION_TTL]:
            SESSIONS.pop(k, None)


def _get(doc_id: str):
    s = SESSIONS.get(doc_id)
    if not s:
        raise HTTPException(404, "This file has expired. Please upload it again.")
    s["touched"] = time.time()
    return s


def _doc(s):
    """The open document (callers must hold s['lock'])."""
    return s["doc"]


def _page_pdf(doc, n) -> bytes:
    one = pymupdf.open()
    one.insert_pdf(doc, from_page=n, to_page=n)
    return one.tobytes(garbage=3, deflate=True)


def _remember(s, n):
    """Save a copy of page n before it is changed, for undo (only that page, so it is fast)."""
    s["undo"].append((n, _page_pdf(s["doc"], n)))
    del s["undo"][:-HISTORY_MAX_STEPS]


def _safe(name: str, default: str) -> str:
    base = name.rsplit(".", 1)[0]
    base = "".join(c if (c.isascii() and (c.isalnum() or c in "-_ ")) else "_" for c in base).strip()
    return base[:80] or default


def _base(s):
    return _safe(s["name"], "document")


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


# ---------------------------------------------------------------- PDF editing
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
    # look at up to 5 pages to decide whether the PDF has real text
    has_text = any(doc[i].get_text("text").strip() for i in range(min(5, doc.page_count)))
    doc_id = uuid.uuid4().hex
    SESSIONS[doc_id] = {"name": file.filename or "document.pdf", "doc": doc, "undo": [],
                        "lock": threading.Lock(), "touched": time.time()}
    return {"id": doc_id, "pages": doc.page_count, "has_text": has_text,
            "sizes": [[p.rect.width, p.rect.height] for p in doc]}


@app.get("/api/doc/{doc_id}/page/{n}.jpg")
def page_image(doc_id: str, n: int, scale: float = 1.6):
    s = _get(doc_id)
    with s["lock"]:
        doc = _doc(s)
        if not 0 <= n < doc.page_count:
            raise HTTPException(404, "No such page")
        page = doc[n]
        # keep very large pages from using too much memory
        scale = max(0.5, min(scale, 2.5, 3000 / max(page.rect.width, page.rect.height)))
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        data = pix.tobytes("jpeg", jpg_quality=88)
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/api/doc/{doc_id}/page/{n}/words")
def page_words(doc_id: str, n: int):
    s = _get(doc_id)
    with s["lock"]:
        return {"words": engine.words_json(_doc(s)[n])}


class EditReq(BaseModel):
    page: int
    word_ids: list[int]
    text: str
    reflow: bool = True


@app.post("/api/doc/{doc_id}/edit")
def edit(doc_id: str, req: EditReq):
    s = _get(doc_id)
    with s["lock"]:
        doc = _doc(s)
        _remember(s, req.page)
        try:
            info = engine.replace_words(doc, engine.FontCache(doc), req.page, req.word_ids, req.text,
                                        reflow=req.reflow)
        except ValueError as e:
            s["undo"].pop()
            raise HTTPException(400, str(e))
        return {"ok": True, **info, "page": req.page, "can_undo": bool(s["undo"])}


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
    with s["lock"]:
        doc = _doc(s)
        _remember(s, req.page)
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
        return {"ok": True, **info, "page": req.page, "can_undo": bool(s["undo"])}


@app.post("/api/doc/{doc_id}/undo")
def undo(doc_id: str):
    s = _get(doc_id)
    with s["lock"]:
        if not s["undo"]:
            return {"ok": True, "page": None, "can_undo": False}
        n, data = s["undo"].pop()
        doc = s["doc"]
        doc.delete_page(n)
        doc.insert_pdf(pymupdf.open(stream=data, filetype="pdf"), start_at=n)
        return {"ok": True, "page": n, "can_undo": bool(s["undo"])}


@app.post("/api/doc/{doc_id}/page/{n}/image")
def replace_page_with_image(doc_id: str, n: int, file: UploadFile = File(...)):
    """Scanned pages are edited as pictures in the browser; this puts the edited picture back in the PDF."""
    s = _get(doc_id)
    data = file.file.read()
    if len(data) > MAX_MB * 1024 * 1024:
        raise HTTPException(413, "Image is too large")
    try:
        pymupdf.Pixmap(data)
    except Exception:
        raise HTTPException(400, "Could not read the page picture")
    with s["lock"]:
        doc = _doc(s)
        if not 0 <= n < doc.page_count:
            raise HTTPException(404, "No such page")
        _remember(s, n)
        w, h = doc[n].rect.width, doc[n].rect.height
        doc.delete_page(n)
        page = doc.new_page(pno=n, width=w, height=h)
        page.insert_image(page.rect, stream=data)
        return {"ok": True, "page": n, "can_undo": bool(s["undo"])}


@app.get("/api/doc/{doc_id}/page/{n}.pdf")
def page_pdf(doc_id: str, n: int):
    """One page as its own small PDF, so the browser can redraw it after an edit."""
    s = _get(doc_id)
    with s["lock"]:
        doc = _doc(s)
        if not 0 <= n < doc.page_count:
            raise HTTPException(404, "No such page")
        data = _page_pdf(doc, n)
    return Response(data, media_type="application/pdf", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------- downloads
def _pdf_to_images_response(pdf_bytes: bytes, base: str, fmt: str, dpi: int = 150):
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    ext = "jpg" if fmt == "jpg" else "png"
    mime = "image/jpeg" if ext == "jpg" else "image/png"

    def render(p):
        pix = p.get_pixmap(dpi=dpi, alpha=False)
        return pix.tobytes("jpeg", jpg_quality=92) if ext == "jpg" else pix.tobytes("png")

    if doc.page_count == 1:
        return Response(render(doc[0]), media_type=mime,
                        headers={"Content-Disposition": f'attachment; filename="{base}.{ext}"'})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as z:
        for i, p in enumerate(doc):
            z.writestr(f"{base}_page{i + 1:02d}.{ext}", render(p))
    buf.seek(0)
    return StreamingResponse(buf, media_type="application/zip",
                             headers={"Content-Disposition": f'attachment; filename="{base}_{ext}.zip"'})


def _pdf_to_docx(pdf_bytes: bytes) -> bytes:
    from pdf2docx import Converter  # imported lazily: heavy

    with tempfile.TemporaryDirectory() as td:
        src, dst = os.path.join(td, "in.pdf"), os.path.join(td, "out.docx")
        with open(src, "wb") as f:
            f.write(pdf_bytes)
        cv = Converter(src)
        try:
            cv.convert(dst)
        finally:
            cv.close()
        with open(dst, "rb") as f:
            return f.read()


DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


@app.get("/api/doc/{doc_id}/download")
def download(doc_id: str, format: str = Query("pdf", pattern="^(pdf|jpg|png|docx)$")):
    s = _get(doc_id)
    base = _base(s) + "_edited"
    with s["lock"]:
        data = s["doc"].tobytes(garbage=3, deflate=True)
    if format == "pdf":
        return Response(data, media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{base}.pdf"'})
    if format in ("jpg", "png"):
        return _pdf_to_images_response(data, base, format)
    with s["lock"]:
        out = _pdf_to_docx(data)
    return Response(out, media_type=DOCX_MIME,
                    headers={"Content-Disposition": f'attachment; filename="{base}.docx"'})


@app.post("/api/convert-image")
async def convert_image(file: UploadFile = File(...),
                        format: str = Query(..., pattern="^(pdf|docx)$"),
                        name: str = "photo"):
    """Turn an edited photo (sent from the browser) into a PDF or Word file."""
    data = await file.read()
    if len(data) > MAX_MB * 1024 * 1024:
        raise HTTPException(413, "Image is too large")
    base = _safe(name, "photo") + "_edited"
    try:
        img = pymupdf.Pixmap(data)
    except Exception:
        raise HTTPException(400, "Could not read this image")
    w_pt, h_pt = img.width * 72 / 150, img.height * 72 / 150  # treat photo as 150 dpi
    if format == "pdf":
        doc = pymupdf.open()
        page = doc.new_page(width=w_pt, height=h_pt)
        page.insert_image(page.rect, stream=data)
        return Response(doc.tobytes(deflate=True), media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{base}.pdf"'})
    from docx import Document
    from docx.shared import Inches

    d = Document()
    sec = d.sections[0]
    usable_w = sec.page_width - sec.left_margin - sec.right_margin
    usable_h = sec.page_height - sec.top_margin - sec.bottom_margin
    ratio = min(usable_w / Inches(w_pt / 72), usable_h / Inches(h_pt / 72), 1.0)
    d.add_picture(io.BytesIO(data), width=int(Inches(w_pt / 72) * ratio))
    out = io.BytesIO()
    d.save(out)
    return Response(out.getvalue(), media_type=DOCX_MIME,
                    headers={"Content-Disposition": f'attachment; filename="{base}.docx"'})
