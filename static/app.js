/* PDFEdit: shared UI + PDF editor */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const UI = {
  mode: "edit",               // "edit" | "add"
  cur: null,                  // active editor: PdfEditor or PhotoEditor
  toast(msg, ms = 2800) {
    const t = $("#toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), ms);
  },
  busy(text, pct) {
    if (text === false) return $("#busy").hidden = true;
    $("#busy").hidden = false; $("#busyText").textContent = text || "Working…";
    $(".bar").hidden = pct == null;
    if (pct != null) $("#busyBar").style.width = Math.round(pct * 100) + "%";
  },
  setUndo(on) { $("#undoBtn").disabled = !on; },
  reflow() { return $("#reflow").checked; },
  lineMode() { return $("#lineMode").checked; },
};

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const isJson = (r.headers.get("content-type") || "").includes("json");
  const data = isJson ? await r.json() : null;
  if (!r.ok) throw new Error((data && data.detail) || `Something went wrong (${r.status})`);
  return data;
}

function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function fileNameFrom(resp, fallback) {
  const cd = resp.headers.get("content-disposition") || "";
  const m = cd.match(/filename="([^"]+)"/);
  return m ? m[1] : fallback;
}

// ---------------------------------------------------------------- home / file picking
function openFile(file) {
  if (!file) return;
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const isImg = /^image\/(jpeg|png|webp)$/.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name);
  if (isPdf) PdfEditor.open(file);
  else if (isImg) PhotoEditor.open(file);
  else UI.toast("Please choose a PDF, JPG, PNG or WEBP file.");
}

$$(".card").forEach(card => {
  const input = card.querySelector("input");
  input.addEventListener("change", e => { openFile(e.target.files[0]); e.target.value = ""; });
  card.addEventListener("dragover", e => { e.preventDefault(); card.classList.add("over"); });
  card.addEventListener("dragleave", () => card.classList.remove("over"));
  card.addEventListener("drop", e => { e.preventDefault(); e.stopPropagation(); card.classList.remove("over"); $("#dropShade").hidden = true; openFile(e.dataTransfer.files[0]); });
});
// drop anywhere on the page
let dragDepth = 0;
window.addEventListener("dragenter", e => { if (e.dataTransfer.types.includes("Files")) { dragDepth++; $("#dropShade").hidden = false; } });
window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#dropShade").hidden = true; } });
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", e => { e.preventDefault(); dragDepth = 0; $("#dropShade").hidden = true; openFile(e.dataTransfer.files[0]); });

function showEditor(kind, name, meta) {
  $("#home").hidden = true; $("#editorView").hidden = false;
  $("#fname").textContent = name; $("#fmeta").textContent = meta || "";
  $("#langWrap").hidden = false;
  $("#pager").hidden = kind !== "pdf";
  $("#jpgNote").textContent = $("#pngNote").textContent = "";
  UI.setUndo(false); setMode("edit"); closePop();
  window.scrollTo(0, 0);
}
$("#backBtn").onclick = () => { if (confirm("Leave this file? Download it first if you need your changes.")) location.href = "/"; };

// ---------------------------------------------------------------- toolbar
function setMode(m) {
  UI.mode = m;
  $$("#modes button").forEach(b => b.classList.toggle("on", b.dataset.mode === m));
  document.body.classList.toggle("add", m === "add");
  $("#hintbar").textContent = m === "add"
    ? "Click where the new text should go. It sits on the line you click and copies the nearby style."
    : "Click any word to change or delete it. Shift+click selects more words.";
  closePop();
}
$$("#modes button").forEach(b => b.onclick = () => setMode(b.dataset.mode));
$("#undoBtn").onclick = () => UI.cur && UI.cur.undo();
document.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && UI.cur && document.activeElement !== $("#popText")) {
    e.preventDefault(); if (!$("#undoBtn").disabled) UI.cur.undo();
  }
});

$("#dlBtn").onclick = e => { e.stopPropagation(); $("#dlMenu").hidden = !$("#dlMenu").hidden; };
document.addEventListener("click", e => { if (!e.target.closest(".dl")) $("#dlMenu").hidden = true; });
$$("#dlMenu button").forEach(b => b.onclick = async () => {
  $("#dlMenu").hidden = true;
  try { await UI.cur.download(b.dataset.fmt); } catch (err) { UI.busy(false); UI.toast(err.message, 5000); }
});

// ---------------------------------------------------------------- floating editor (shared)
const pop = $("#pop"), popText = $("#popText");
let popCtx = null;   // {apply(text, opts), canDelete, photo:{size,bold,color}}

function openPop(anchorEl, xFrac, yFrac, ctx, initialText) {
  popCtx = ctx;
  popText.value = initialText || "";
  $("#popDelete").hidden = !ctx.canDelete;
  $(".pop-photo").hidden = !ctx.photo;
  if (ctx.photo) {
    $("#popSize").value = Math.round(ctx.photo.size);
    $("#popBold").checked = !!ctx.photo.bold;
    $("#popColor").value = ctx.photo.color;
    $("#popFont").value = ctx.photo.family || UI.lastFamily || "sans";
  }
  $("#popHint").textContent = ctx.hint || "Enter = apply · Esc = cancel";
  pop.hidden = false;
  const r = anchorEl.getBoundingClientRect();
  let left = window.scrollX + r.left + xFrac * r.width;
  const top = window.scrollY + r.top + yFrac * r.height + 10;
  left = Math.max(8, Math.min(left, window.scrollX + document.documentElement.clientWidth - pop.offsetWidth - 8));
  pop.style.left = left + "px"; pop.style.top = top + "px";
  popText.focus(); popText.select();
}
function closePop() {
  pop.hidden = true;
  if (popCtx && popCtx.onClose) popCtx.onClose();
  popCtx = null;
}
async function popApply(text) {
  if (!popCtx) return;
  const ctx = popCtx;
  const opts = ctx.photo ? { size: +$("#popSize").value || ctx.photo.size, bold: $("#popBold").checked, color: $("#popColor").value, family: $("#popFont").value } : {};
  if (ctx.photo) UI.lastFamily = opts.family;   // remember the choice for the next edit
  pop.hidden = true; popCtx = null;
  try { await ctx.apply(text, opts); } catch (e) { UI.toast(e.message, 4500); }
  if (ctx.onClose) ctx.onClose();
}
popText.addEventListener("keydown", e => {
  if (e.key === "Enter") popApply(popText.value);
  if (e.key === "Escape") closePop();
});
$("#popApply").onclick = () => popApply(popText.value);
$("#popDelete").onclick = () => popApply("");
$("#popCancel").onclick = closePop;

// shared helper: select words (with shift / whole-line) from a list
function pickWords(words, w, shift, current) {
  const ids = UI.lineMode() ? words.filter(x => x.line === w.line).map(x => x.id) : [w.id];
  if (shift && current) {
    const s = new Set(current);
    ids.forEach(id => (s.has(id) && !UI.lineMode()) ? s.delete(id) : s.add(id));
    return s;
  }
  return new Set(ids);
}

function addWordBoxes(layer, words, pw, ph, onClick) {
  layer.querySelectorAll(".w").forEach(el => el.remove());
  const frag = document.createDocumentFragment();
  for (const w of words) {
    const el = document.createElement("div");
    el.className = "w"; el.dataset.id = w.id;
    el.style.left = (w.x0 / pw * 100) + "%";
    el.style.top = (w.y0 / ph * 100) + "%";
    el.style.width = ((w.x1 - w.x0) / pw * 100) + "%";
    el.style.height = ((w.y1 - w.y0) / ph * 100) + "%";
    el.addEventListener("click", e => { e.stopPropagation(); onClick(e, w); });
    frag.appendChild(el);
  }
  layer.appendChild(frag);
}

function paintSel(layer, ids) {
  $$(".w.sel").forEach(el => el.classList.remove("sel"));
  if (!layer) return;
  ids.forEach(id => layer.querySelector(`.w[data-id="${id}"]`)?.classList.add("sel"));
}

// ================================================================ PDF EDITOR
let _pdfjs = null;
async function loadPdfJs() {
  if (_pdfjs) return _pdfjs;
  const lib = await import("/static/vendor/pdf.min.mjs");
  lib.GlobalWorkerOptions.workerSrc = "/static/vendor/pdf.worker.min.mjs";
  return (_pdfjs = lib);
}

const PdfEditor = {
  doc: null, words: {}, loaded: new Set(), observer: null, sel: null,

  async open(file) {
    UI.busy(`Opening ${file.name}…`);
    const buf = await file.arrayBuffer();
    const fd = new FormData(); fd.append("file", file);
    this.uploading = api("/api/upload", { method: "POST", body: fd });   // runs in the background
    this.pdfjs = null; this.local = null; this.override = {};
    try {
      this.pdfjs = await loadPdfJs();
      this.local = await this.pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
    } catch (e) { console.warn("pdf.js not available, using server pictures", e); }

    if (this.local) {
      const sizes = [];
      for (let i = 1; i <= this.local.numPages; i++) {
        const vp = (await this.local.getPage(i)).getViewport({ scale: 1 });
        sizes.push([vp.width, vp.height]);
        if (this.local.numPages > 60 && i === 1) { // very long files: assume same size, fix up later
          for (let j = 2; j <= this.local.numPages; j++) sizes.push([vp.width, vp.height]);
          break;
        }
      }
      this.doc = { id: null, pages: this.local.numPages, sizes, has_text: true };
    } else {
      try { this.doc = await this.uploading; } catch (e) { UI.busy(false); return UI.toast(e.message, 5000); }
    }
    UI.busy(false);
    UI.cur = this; this.words = {}; this.loaded = new Set(); this.sel = null; this.pending = []; this.running = 0; this.surfaces = {};
    const n = this.doc.pages;
    showEditor("pdf", file.name, `${n} page${n > 1 ? "s" : ""} · ${(file.size / 1048576).toFixed(1)} MB`);
    $("#pageCount").textContent = n; $("#pageNo").max = n;
    if (n > 1) { $("#jpgNote").textContent = "zip, 1 per page"; $("#pngNote").textContent = "zip, 1 per page"; }
    this.build();

    // when the upload finishes, words become clickable
    try {
      const info = await this.uploading;
      this.doc.id = info.id; this.doc.sizes = info.sizes; this.doc.has_text = info.has_text;
      if (!info.has_text) UI.toast("This PDF is scanned. Click “Make this page editable” on a page and the app will read its text.", 7000);
      for (const p of this.loaded) this.loadWords(p);
    } catch (e) { UI.toast(e.message, 6000); }
  },

  build() {
    const wrap = $("#pages"); wrap.innerHTML = "";
    this.observer?.disconnect();
    this.observer = new IntersectionObserver(entries => {
      for (const en of entries) if (en.isIntersecting) this.queue(+en.target.dataset.page);
    }, { rootMargin: "800px 0px" });
    for (let n = 0; n < this.doc.pages; n++) {
      const [w, h] = this.doc.sizes[n];
      const div = document.createElement("div");
      div.className = "page"; div.dataset.page = n;
      div.style.aspectRatio = `${w} / ${h}`;
      div.innerHTML = `<div class="ph">Page ${n + 1}</div><img alt="" hidden><canvas hidden></canvas><div class="layer"></div><span class="pnum">${n + 1}</span>`;
      div.querySelector(".layer").addEventListener("click", e => this.layerClick(e, n));
      wrap.appendChild(div);
      this.observer.observe(div);
    }
  },

  pageDiv(n) { return $(`.page[data-page="${n}"]`); },

  // load pages a few at a time, skipping ones the user has already scrolled past
  pending: [], running: 0,
  queue(n) {
    if (this.loaded.has(n) || this.pending.includes(n)) return;
    this.pending.push(n); this.pump();
  },
  near(n) {
    const r = this.pageDiv(n)?.getBoundingClientRect();
    return r && r.bottom > -900 && r.top < innerHeight + 900;
  },
  pump() {
    while (this.running < 3 && this.pending.length) {
      const n = this.pending.shift();
      if (this.loaded.has(n) || !this.near(n)) continue;
      this.running++;
      this.load(n).finally(() => { this.running--; this.pump(); });
    }
  },

  async load(n, force) {
    if (this.loaded.has(n) && !force) return;
    this.loaded.add(n);
    try {
      if (this.local) await this.renderLocal(n);
      else await this.renderServer(n);
    } catch (e) { this.loaded.delete(n); console.warn(e); return; }
    if (!this.surfaces[n] && (force || !this.words[n])) await this.loadWords(n);
    this.trim();
  },

  // free memory: drop the pictures of pages far away from the screen (they redraw when you come back)
  trim() {
    if (!this.local) return;
    for (const n of [...this.loaded]) {
      const r = this.pageDiv(n).getBoundingClientRect();
      if (!this.surfaces[n] && (r.bottom < -3000 || r.top > innerHeight + 3000)) {
        const c = this.pageDiv(n).querySelector("canvas");
        c.width = c.height = 0; c.hidden = true;
        this.loaded.delete(n);
      }
    }
  },

  async renderLocal(n) {
    if (this.surfaces[n]) return;
    const div = this.pageDiv(n), canvas = div.querySelector("canvas");
    const src = this.override[n] || this.local;
    const page = await src.getPage(this.override[n] ? 1 : n + 1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, (div.clientWidth * (window.devicePixelRatio || 1)) / base.width);
    const vp = page.getViewport({ scale });
    const off = document.createElement("canvas");
    off.width = Math.round(vp.width); off.height = Math.round(vp.height);
    await page.render({ canvasContext: off.getContext("2d"), viewport: vp }).promise;
    canvas.width = off.width; canvas.height = off.height;
    canvas.getContext("2d").drawImage(off, 0, 0);
    canvas.hidden = false; div.querySelector(".ph")?.remove();
  },

  async renderServer(n) {
    const div = this.pageDiv(n), img = div.querySelector("img");
    const scale = Math.min(2.2, Math.max(1.2, (div.clientWidth * (window.devicePixelRatio || 1)) / this.doc.sizes[n][0]));
    await new Promise((res, rej) => {
      const tmp = new Image();
      tmp.onload = () => { img.src = tmp.src; img.hidden = false; div.querySelector(".ph")?.remove(); res(); };
      tmp.onerror = rej;
      tmp.src = `/api/doc/${this.doc.id}/page/${n}.jpg?scale=${scale.toFixed(2)}&t=${Date.now()}`;
    });
  },

  async loadWords(n) {
    if (!this.doc.id) return;            // upload still running; called again when done
    try {
      const { words } = await api(`/api/doc/${this.doc.id}/page/${n}/words`);
      this.words[n] = words;
      const [pw, ph] = this.doc.sizes[n];
      addWordBoxes(this.pageDiv(n).querySelector(".layer"), words, pw, ph, (e, w) => this.wordClick(e, n, w));
      this.scanButton(n, !words.length && !this.surfaces[n]);
    } catch (e) { UI.toast(e.message); }
  },

  // after an edit: get just that page back from the server and redraw it
  async refresh(n) {
    if (this.local) {
      const bytes = await (await fetch(`/api/doc/${this.doc.id}/page/${n}.pdf?t=${Date.now()}`)).arrayBuffer();
      this.override[n] = await this.pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
    }
    await this.load(n, true);
  },

  // ---------- scanned pages: read the text from the picture and edit it like a photo
  scanButton(n, show) {
    const div = this.pageDiv(n);
    let b = div.querySelector(".scan-btn");
    if (!show) { b?.remove(); return; }
    if (b) return;
    b = document.createElement("button");
    b.className = "scan-btn";
    b.innerHTML = "<b>Scanned page</b><span>Make this page editable</span>";
    b.onclick = e => { e.stopPropagation(); this.makeEditable(n); };
    div.appendChild(b);
  },

  async makeEditable(n) {
    if (!this.local) return UI.toast("Your browser could not open this PDF for scanned editing.", 5000);
    const div = this.pageDiv(n);
    UI.busy("Preparing page…");
    let surface;
    try {
      const page = await (this.override[n] || this.local).getPage(this.override[n] ? 1 : n + 1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(4, Math.max(2, 2200 / base.width));   // about 200 dpi, good for reading text
      const vp = page.getViewport({ scale });
      const c = document.createElement("canvas");
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      div.querySelector("canvas").replaceWith(c);
      div.querySelector(".ph")?.remove();
      surface = new ScanSurface({ canvas: c, div, layer: div.querySelector(".layer"), onChange: () => this.saveScan(n) });
      this.surfaces[n] = surface;
      this.scanButton(n, false);
    } catch (e) { UI.busy(false); return UI.toast(e.message || "Could not prepare this page", 5000); }
    try {
      const count = await surface.read($("#ocrLang").value, `Reading text on page ${n + 1}…`);
      UI.toast(count ? `Found ${count} words on page ${n + 1}. Click one to edit it.` : "No text found on this page. You can still add text.", 3000);
    } catch (e) { UI.toast(e.message || "Could not read the text", 6000); }
  },

  // send the edited picture of a scanned page to the server so downloads include it
  async saveScan(n) {
    const c = this.surfaces[n].canvas;
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.92));
    const fd = new FormData(); fd.append("file", blob, "page.jpg");
    try {
      const res = await api(`/api/doc/${this.doc.id}/page/${n}/image`, { method: "POST", body: fd });
      UI.setUndo(res.can_undo);
    } catch (e) {
      this.surfaces[n].undoLocal();
      UI.toast("Could not save this change: " + e.message, 5000);
      throw e;
    }
  },

  wordClick(e, n, w) {
    if (UI.mode !== "edit" || !this.doc.id) return;
    const same = this.sel && this.sel.page === n;
    const ids = pickWords(this.words[n], w, e.shiftKey && same, same ? this.sel.ids : null);
    this.sel = { page: n, ids };
    const layer = this.pageDiv(n).querySelector(".layer");
    paintSel(layer, ids);
    const ws = this.words[n].filter(x => ids.has(x.id)).sort((a, b) => a.line - b.line || a.x0 - b.x0);
    if (!ws.length) return closePop();
    const [pw, ph] = this.doc.sizes[n];
    openPop(this.pageDiv(n), ws[0].x0 / pw, Math.max(...ws.map(x => x.y1)) / ph, {
      canDelete: true,
      hint: "Enter = apply · Esc = cancel · Shift+click to select more words",
      apply: text => this.applyEdit(n, [...ids], text),
      onClose: () => { this.sel = null; paintSel(null, []); },
    }, ws.map(x => x.text).join(" "));
  },

  layerClick(e, n) {
    if (this.surfaces[n]) return this.surfaces[n].layerClick(e);
    if (UI.mode !== "add") { closePop(); return; }
    if (!this.doc.id) return UI.toast("Still uploading, one moment…", 1500);
    const r = e.currentTarget.getBoundingClientRect();
    const [pw, ph] = this.doc.sizes[n];
    const x = (e.clientX - r.left) / r.width * pw, y = (e.clientY - r.top) / r.height * ph;
    openPop(this.pageDiv(n), x / pw, y / ph, {
      canDelete: false, hint: "Text sits on the line you clicked and copies the style of the nearest text.",
      apply: async text => {
        if (!text.trim()) return;
        UI.busy("Adding text…");
        try {
          const res = await api(`/api/doc/${this.doc.id}/add`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ page: n, x, y, text }) });
          UI.setUndo(res.can_undo); await this.refresh(n); UI.toast("Text added ✓", 1500);
        } finally { UI.busy(false); }
      },
    }, "");
  },

  async applyEdit(n, ids, text) {
    UI.busy(text.trim() ? "Updating text…" : "Deleting…");
    try {
      const res = await api(`/api/doc/${this.doc.id}/edit`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page: n, word_ids: ids, text, reflow: UI.reflow() }),
      });
      UI.setUndo(res.can_undo);
      await this.refresh(n);
      if (text.trim() && res.same_font === false) UI.toast("Done. The original font couldn't be reused here, so the closest standard font was used.", 4200);
      else if (res.overflow > 1) UI.toast("Done, but the line now runs close to the page edge. Check it.", 4200);
      else UI.toast(text.trim() ? "Updated ✓" : "Deleted ✓", 1400);
    } finally { UI.busy(false); }
  },

  async undo() {
    closePop();
    UI.busy("Undoing…");
    try {
      const res = await api(`/api/doc/${this.doc.id}/undo`, { method: "POST" });
      UI.setUndo(res.can_undo);
      if (res.page != null) {
        if (this.surfaces[res.page]) this.surfaces[res.page].undoLocal();
        else await this.refresh(res.page);
      }
      UI.toast("Undone", 1200);
    } finally { UI.busy(false); }
  },

  async download(fmt) {
    if (!this.doc.id) await this.uploading.catch(() => {});
    const label = { pdf: "PDF", docx: "Word file", jpg: "JPG images", png: "PNG images" }[fmt];
    UI.busy(`Preparing ${label}…${fmt === "docx" ? " (this can take a minute for long files)" : ""}`);
    try {
      const r = await fetch(`/api/doc/${this.doc.id}/download?format=${fmt}`);
      if (!r.ok) { let m = "Download failed"; try { m = (await r.json()).detail; } catch {} throw new Error(m); }
      saveBlob(await r.blob(), fileNameFrom(r, "document." + fmt));
    } finally { UI.busy(false); }
  },
};

// page counter
let pagerTick = null;
window.addEventListener("scroll", () => {
  if (UI.cur !== PdfEditor || pagerTick) return;
  pagerTick = requestAnimationFrame(() => {
    pagerTick = null;
    const mid = innerHeight / 2;
    let best = 0, bd = 1e9;
    $$(".page").forEach(p => { const r = p.getBoundingClientRect(); const d = Math.abs((r.top + r.bottom) / 2 - mid); if (d < bd) { bd = d; best = +p.dataset.page; } });
    if (document.activeElement !== $("#pageNo")) $("#pageNo").value = best + 1;
  });
});
$("#pageNo").addEventListener("change", e => {
  const n = Math.max(1, Math.min(PdfEditor.doc.pages, +e.target.value || 1)) - 1;
  PdfEditor.pageDiv(n)?.scrollIntoView({ block: "start" });
});
