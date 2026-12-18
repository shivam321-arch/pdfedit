# PDFEdit — edit text inside any PDF or photo (free)

Upload a PDF, click a word to change or delete it, or click anywhere to add new text,
then download the edited PDF. Text keeps its position, size and colour, and re-uses the
PDF's own embedded font whenever that font contains the needed letters (otherwise the
closest standard font: Helvetica / Times / Courier, regular or bold).

## Photo editor
JPG / PNG / WEBP photos are edited entirely in the browser: text is read with
tesseract.js (English, or Hindi + English), words can be changed, deleted or added,
and the rest of the line closes up. Download as JPG, PNG, PDF or Word.

## Downloads
PDF, Word (.docx, via pdf2docx — slow on the free server for long files),
JPG or PNG (a zip with one image per page for multi-page PDFs).

## Files
- `app.py` – FastAPI server (upload, page images, edit, add, undo, download)
- `engine.py` – PDF editing logic (PyMuPDF)
- `static/index.html`, `style.css`, `app.js` – home page + PDF editor
- `static/photo.js` – photo editor (runs in the browser)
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
- Scanned PDF pages: click "Make this page editable"; the page text is read in the browser (tesseract.js) and edited like a photo. The edited page is saved back into the PDF as a picture.
- Some PDFs (e.g. ones printed from a browser) use "Type3" fonts that can't be re-used;
  new text then uses the closest standard font.
- "Auto-fix spacing" slides the rest of the same line left/right after an edit or delete. Text does not yet flow onto the next line.
- Uploaded files live in server memory for 1 hour; Render free plan sleeps when idle.
