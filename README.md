# PDFEdit — edit text inside any PDF (free)

Upload a PDF, click a word to change or delete it, or click anywhere to add new text,
then download the edited PDF. Text keeps its position, size and colour, and re-uses the
PDF's own embedded font whenever that font contains the needed letters (otherwise the
closest standard font: Helvetica / Times / Courier, regular or bold).

## Files
- `app.py` – FastAPI server (upload, page images, edit, add, undo, download)
- `engine.py` – PDF editing logic (PyMuPDF)
- `static/index.html` – the editor page
- `render.yaml` – one-click deploy settings for Render

## Run on your computer
```
pip install -r requirements.txt
uvicorn app:app --reload
```
Open http://127.0.0.1:8000

## Put it online (GitHub + Render, free)
1. Create a new GitHub repo (e.g. `pdfedit`) and upload all these files.
2. On render.com: New → Web Service → pick the repo.
   - Build command: `pip install -r requirements.txt`
   - Start command: `uvicorn app:app --host 0.0.0.0 --port $PORT`
3. Deploy. Your site is live at `https://pdfedit-xxxx.onrender.com`.

## Known limits (version 1)
- Scanned PDFs (photos of paper) have no real text, so words can't be edited (needs OCR — future).
- Some PDFs (e.g. ones printed from a browser) use "Type3" fonts that can't be re-used;
  new text then uses the closest standard font.
- "Auto-fix spacing" slides the rest of the same line left/right after an edit or delete. Text does not yet flow onto the next line.
- Uploaded files live in server memory for 1 hour; Render free plan sleeps when idle.
