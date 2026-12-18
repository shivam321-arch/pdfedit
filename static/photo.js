/* PDFEdit: editing text inside pictures (photos and scanned PDF pages).
   Runs fully in the browser; text is read with tesseract.js. */
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
const MAX_SIDE = 4000;

function loadScript(src) {
  return new Promise((res, rej) => {
    if ([...document.scripts].some(s => s.src === src)) return res();
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("Could not load the text reader. Check your internet connection."));
    document.head.appendChild(s);
  });
}

/* one text-reader worker, reused for every page/photo (much faster than starting a new one) */
const OCR = {
  worker: null, lang: null, onProgress: null,
  async read(canvas, lang, onProgress) {
    await loadScript(TESSERACT_URL);
    this.onProgress = onProgress;
    if (!this.worker || this.lang !== lang) {
      if (this.worker) await this.worker.terminate();
      this.worker = await Tesseract.createWorker(lang, 1, {
        logger: m => { if (m.status === "recognizing text" && this.onProgress) this.onProgress(m.progress); },
      });
      this.lang = lang;
    }
    const { data } = await this.worker.recognize(canvas);
    return data;
  },
};

function maskBox(m, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (m[y * W + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/* A canvas whose words can be clicked, changed, deleted or added to. */
class ScanSurface {
  constructor({ canvas, div, layer, onChange }) {
    this.canvas = canvas; this.ctx = canvas.getContext("2d", { willReadFrequently: true });
    this.div = div; this.layer = layer; this.onChange = onChange || (() => {});
    this.words = []; this.history = []; this.sel = null;
  }

  async read(lang, label = "Reading text…") {
    UI.busy("Loading text reader…", 0);
    try {
      const data = await OCR.read(this.canvas, lang, p => UI.busy(label, p));
      this.words = this.buildWords(data);
      this.drawBoxes();
    } finally { UI.busy(false); }
    return this.words.length;
  }

  buildWords(data) {
    let raw = [];
    const lines = data.lines && data.lines.length ? data.lines
      : (data.blocks || []).flatMap(b => (b.paragraphs || []).flatMap(p => p.lines || []));
    if (lines.length && lines[0].words) lines.forEach((ln, li) => ln.words.forEach(w => raw.push({ w, li, ln })));
    else (data.words || []).forEach(w => raw.push({ w, li: null, ln: null }));
    raw = raw.filter(r => r.w.text && r.w.text.trim() && r.w.confidence > 25);
    if (raw.some(r => r.li === null)) {
      raw.sort((a, b) => a.w.bbox.y0 - b.w.bbox.y0);
      let li = -1, lastMid = -1e9;
      raw.forEach(r => {
        const b = r.w.bbox, mid = (b.y0 + b.y1) / 2, h = b.y1 - b.y0;
        if (Math.abs(mid - lastMid) > h * 0.6) li++;
        r.li = li; lastMid = mid;
      });
    }
    const words = raw.map((r, i) => {
      const b = r.w.bbox;
      return { id: i, text: r.w.text.trim(), x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, line: r.li,
               baseline: r.w.baseline && r.w.baseline.has_baseline !== false ? r.w.baseline : (r.ln && r.ln.baseline) || null };
    });
    const byLine = {};
    words.forEach(w => (byLine[w.line] = byLine[w.line] || []).push(w));
    Object.values(byLine).forEach(ws => {
      ws.sort((a, b) => a.x0 - b.x0);
      const top = Math.min(...ws.map(w => w.y0)), bot = Math.max(...ws.map(w => w.y1));
      const text = ws.map(w => w.text).join(" ");
      const hasDesc = /[gjpqyQ,;()]/.test(text);
      const hSize = (bot - top) / (hasDesc ? 0.95 : 0.74);
      const span = ws[ws.length - 1].x1 - ws[0].x0;
      const styles = ws.map(w => this.sampleStyle(w));
      const inks = styles.map(st => st.ink).sort((a, b) => a - b);
      const style = { color: styles[0].color, bold: inks[inks.length >> 1] > 0.34 };
      const ctx = this.ctx;
      ctx.font = `${style.bold ? 700 : 400} 100px ${this.fontFamily(text)}`;
      const wSize = 100 * span / Math.max(1, ctx.measureText(text).width);
      const size = Math.max(hSize * 0.7, Math.min(hSize * 1.35, wSize));
      let baseY = bot - (hasDesc ? size * 0.21 : 0);
      const bl = ws[0].baseline;
      if (bl && isFinite(bl.y0) && isFinite(bl.y1) && bl.y0 > top && bl.y0 <= bot + 1) {
        const t = (ws[0].x0 - bl.x0) / Math.max(1, bl.x1 - bl.x0);
        baseY = bl.y0 + (bl.y1 - bl.y0) * Math.max(0, Math.min(1, t));
      }
      const family = this.detectFamily(ws, size, style.bold, baseY);
      ws.forEach(w => { w.top = top; w.bot = bot; w.size = size; w.baseY = baseY; w.bold = style.bold; w.color = style.color; w.family = family; });
    });
    return words;
  }

  /* Which font style looks most like the original? Draw the longest words in each style
     and compare the shapes with the real letters (overlap of the ink). */
  detectFamily(ws, size, bold, baseY) {
    const cand = [...ws].filter(w => w.text.length >= 3 && !/[\u0900-\u097F]/.test(w.text))
      .sort((a, b) => b.text.length - a.text.length).slice(0, 3);
    if (!cand.length) return "sans";
    const scores = { sans: 0, serif: 0, mono: 0 };
    const big = document.createElement("canvas"), bc = big.getContext("2d", { willReadFrequently: true });
    for (const w of cand) {
      const x0 = Math.floor(w.x0), y0 = Math.floor(w.y0), W = Math.ceil(w.x1) - x0, H = Math.ceil(w.y1) - y0;
      if (W < 8 || H < 6 || W * H > 400000) continue;
      const real = this.inkMask(x0, y0, W, H);
      const rb = maskBox(real, W, H);
      if (!rb) continue;
      const out = document.createElement("canvas"); out.width = W; out.height = H;
      const oc = out.getContext("2d", { willReadFrequently: true });
      for (const fam of Object.keys(scores)) {
        // draw the word large, find its ink box, then squeeze that box onto the real ink box
        bc.font = `${bold ? 700 : 400} 100px ${this.fontFamily(w.text, fam)}`;
        big.width = Math.ceil(bc.measureText(w.text).width) + 40; big.height = 170;
        bc.font = `${bold ? 700 : 400} 100px ${this.fontFamily(w.text, fam)}`;
        bc.fillStyle = "#000"; bc.fillText(w.text, 20, 125);
        const bd = bc.getImageData(0, 0, big.width, big.height).data;
        const bm = new Uint8Array(big.width * big.height);
        for (let i = 0; i < bm.length; i++) bm[i] = bd[i * 4 + 3] > 110 ? 1 : 0;
        const fb = maskBox(bm, big.width, big.height);
        if (!fb) continue;
        oc.clearRect(0, 0, W, H);
        oc.drawImage(big, fb.x0, fb.y0, fb.w, fb.h, rb.x0, rb.y0, rb.w, rb.h);
        const a = oc.getImageData(0, 0, W, H).data;
        let inter = 0, uni = 0;
        for (let i = 0, j = 3; i < real.length; i++, j += 4) {
          const r = real[i], f = a[j] > 110;
          if (r && f) inter++;
          if (r || f) uni++;
        }
        scores[fam] += uni ? inter / uni : 0;
      }
    }
    const pick = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
    return pick[1] > 0 ? pick[0] : "sans";
  }

  inkMask(x0, y0, W, H) {
    const d = this.ctx.getImageData(x0, y0, W, H).data, n = W * H;
    // background = median of the border pixels
    const ring = [];
    for (let x = 0; x < W; x++) { ring.push(x * 4, ((H - 1) * W + x) * 4); }
    for (let y = 0; y < H; y++) { ring.push(y * W * 4, (y * W + W - 1) * 4); }
    const med = k => { const v = ring.map(i => d[i + k]).sort((a, b) => a - b); return v[v.length >> 1]; };
    const bg = [med(0), med(1), med(2)];
    const dist = new Float32Array(n); let mx = 0;
    for (let i = 0; i < n; i++) { const q = i * 4; dist[i] = Math.abs(d[q] - bg[0]) + Math.abs(d[q + 1] - bg[1]) + Math.abs(d[q + 2] - bg[2]); if (dist[i] > mx) mx = dist[i]; }
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = dist[i] > mx * 0.45 ? 1 : 0;
    return m;
  }

  fontFamily(text, family) {
    if (/[\u0900-\u097F]/.test(text)) return '"Noto Sans Devanagari", Arial, sans-serif';
    if (family === "serif") return '"Times New Roman", Times, "Liberation Serif", serif';
    if (family === "mono") return '"Courier New", Courier, monospace';
    return "Arial, Helvetica, sans-serif";
  }

  sampleStyle(w) {
    const c = this.canvas, pad = 3;
    const x0 = Math.max(0, Math.floor(w.x0) - pad), y0 = Math.max(0, Math.floor(w.y0) - pad);
    const x1 = Math.min(c.width, Math.ceil(w.x1) + pad), y1 = Math.min(c.height, Math.ceil(w.y1) + pad);
    const W = x1 - x0, H = y1 - y0;
    if (W < 2 || H < 2) return { bg: [255, 255, 255], color: "#000000", ink: 0 };
    const d = this.ctx.getImageData(x0, y0, W, H).data;
    const ring = [], inner = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, px = [d[i], d[i + 1], d[i + 2]];
      (x < 2 || y < 2 || x >= W - 2 || y >= H - 2 ? ring : inner).push(px);
    }
    const med = k => { const v = ring.map(p => p[k]).sort((a, b) => a - b); return v[v.length >> 1]; };
    const bg = [med(0), med(1), med(2)];
    const dist = p => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
    const sorted = inner.map(p => [dist(p), p]).sort((a, b) => b[0] - a[0]);
    const top = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.12)));
    const avg = k => Math.round(top.reduce((s, t) => s + t[1][k], 0) / top.length);
    const color = "#" + [avg(0), avg(1), avg(2)].map(v => v.toString(16).padStart(2, "0")).join("");
    const maxD = sorted.length ? sorted[0][0] : 0;
    const ink = sorted.filter(t => t[0] > maxD * 0.5).length / Math.max(1, inner.length);
    return { bg, color, ink };
  }

  drawBoxes() {
    addWordBoxes(this.layer, this.words, this.canvas.width, this.canvas.height, (e, w) => this.wordClick(e, w));
  }

  wordClick(e, w) {
    if (UI.mode !== "edit") return;
    const ids = pickWords(this.words, w, e.shiftKey && this.sel, this.sel);
    this.sel = ids;
    paintSel(this.layer, ids);
    const ws = this.selected();
    if (!ws.length) return closePop();
    const c = this.canvas;
    openPop(this.div, ws[0].x0 / c.width, Math.max(...ws.map(x => x.y1)) / c.height, {
      canDelete: true,
      photo: { size: ws[0].size, bold: ws[0].bold, color: ws[0].color, family: ws[0].family },
      hint: "Size, bold and colour were matched automatically. Adjust them if needed.",
      apply: (text, o) => this.replace(ws, text.trim(), o),
      onClose: () => { this.sel = null; paintSel(null, []); },
    }, ws.map(x => x.text).join(" "));
  }

  selected() {
    return this.words.filter(x => this.sel && this.sel.has(x.id)).sort((a, b) => a.line - b.line || a.x0 - b.x0);
  }

  followers(ws) {
    const first = ws[0], last = ws[ws.length - 1], ids = new Set(ws.map(w => w.id));
    const h = first.bot - first.top;
    const c = this.words.filter(w => !ids.has(w.id) && w.line === first.line && w.x0 >= last.x1 - 1).sort((a, b) => a.x0 - b.x0);
    const out = []; let prev = last.x1;
    for (const w of c) { if (w.x0 - prev > Math.max(2.2 * h, 3 * first.size)) break; out.push(w); prev = w.x1; }
    return out;
  }

  /* clear a rectangle by blending the colours just left and right of it, row by row */
  clearRect(x0, y0, x1, y1) {
    const c = this.canvas;
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(c.width, Math.ceil(x1)); y1 = Math.min(c.height, Math.ceil(y1));
    const W = x1 - x0, H = y1 - y0;
    if (W <= 0 || H <= 0) return;
    const L = Math.max(0, x0 - 2), R = Math.min(c.width - 1, x1 + 1);
    const left = this.ctx.getImageData(L, y0, 1, H).data, right = this.ctx.getImageData(R, y0, 1, H).data;
    const img = this.ctx.getImageData(x0, y0, W, H), d = img.data;
    for (let y = 0; y < H; y++) {
      const li = y * 4;
      for (let x = 0; x < W; x++) {
        const t = W > 1 ? x / (W - 1) : 0.5, i = (y * W + x) * 4;
        d[i] = left[li] * (1 - t) + right[li] * t;
        d[i + 1] = left[li + 1] * (1 - t) + right[li + 1] * t;
        d[i + 2] = left[li + 2] * (1 - t) + right[li + 2] * t;
        d[i + 3] = 255;
      }
    }
    this.ctx.putImageData(img, x0, y0);
  }

  snapshot() {
    this.history.push({ img: this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height), words: JSON.parse(JSON.stringify(this.words)) });
    if (this.history.length > 15) this.history.shift();
  }

  undoLocal() {
    const h = this.history.pop();
    if (!h) return false;
    this.ctx.putImageData(h.img, 0, 0);
    this.words = h.words; this.drawBoxes();
    return true;
  }

  drawText(text, x, baseY, o) {
    const ctx = this.ctx;
    ctx.save();
    ctx.font = `${o.bold ? 700 : 400} ${o.size}px ${this.fontFamily(text, o.family)}`;
    ctx.fillStyle = o.color; ctx.textBaseline = "alphabetic";
    ctx.fillText(text, x, baseY);
    const width = ctx.measureText(text).width;
    ctx.restore();
    return width;
  }

  async replace(ws, text, o) {
    this.snapshot();
    const first = ws[0], last = ws[ws.length - 1];
    const pad = Math.max(2, (first.bot - first.top) * 0.12);
    const top = first.top - pad, bot = first.bot + pad;
    const follow = UI.reflow() ? this.followers(ws) : [];
    const ctx = this.ctx;
    ctx.font = `${o.bold ? 700 : 400} ${o.size}px ${this.fontFamily(text, o.family)}`;
    const newW = text ? ctx.measureText(text).width : 0;

    let shift = 0, strip = null, stripX = 0;
    if (follow.length) {
      const gap = follow[0].x0 - last.x1;
      const target = text ? first.x0 + newW + gap : first.x0;
      shift = target - follow[0].x0;
      if (Math.abs(shift) > 0.5) {
        stripX = Math.floor(follow[0].x0 - 1);
        strip = ctx.getImageData(stripX, Math.floor(top), Math.ceil(follow[follow.length - 1].x1 + 1) - stripX, Math.ceil(bot - top));
      } else follow.length = 0;
    }
    const wipeX1 = follow.length ? follow[follow.length - 1].x1 + 1 : last.x1 + 1;
    this.clearRect(first.x0 - 1, top, wipeX1, bot);
    if (text) this.drawText(text, first.x0, first.baseY, o);
    if (strip) this.putBlend(strip, stripX + Math.round(shift), Math.floor(top));

    const ids = new Set(ws.map(w => w.id));
    this.words = this.words.filter(w => !ids.has(w.id));
    follow.forEach(w => { w.x0 += Math.round(shift); w.x1 += Math.round(shift); });
    if (text) {
      this.words.push({ ...first, id: Math.max(-1, ...this.words.map(w => w.id), ...ws.map(w => w.id)) + 1,
        text, x1: first.x0 + newW, size: o.size, bold: o.bold, color: o.color, family: o.family });
    }
    this.sel = null;
    this.drawBoxes();
    await this.onChange();
    UI.toast(text ? "Updated ✓" : "Deleted ✓", 1300);
  }

  /* paste a strip back; only its "ink" pixels are copied so the background stays smooth */
  putBlend(strip, x, y) {
    const c = this.canvas, W = strip.width, H = strip.height;
    const X0 = Math.max(0, x), X1 = Math.min(c.width, x + W);
    if (X1 <= X0) return;
    const dst = this.ctx.getImageData(X0, y, X1 - X0, H), d = dst.data, s = strip.data;
    for (let yy = 0; yy < H; yy++) for (let xx = X0; xx < X1; xx++) {
      const si = (yy * W + (xx - x)) * 4, di = (yy * (X1 - X0) + (xx - X0)) * 4;
      const diff = Math.abs(s[si] - d[di]) + Math.abs(s[si + 1] - d[di + 1]) + Math.abs(s[si + 2] - d[di + 2]);
      const a = Math.min(1, diff / 60);
      d[di] = d[di] * (1 - a) + s[si] * a;
      d[di + 1] = d[di + 1] * (1 - a) + s[si + 1] * a;
      d[di + 2] = d[di + 2] * (1 - a) + s[si + 2] * a;
    }
    this.ctx.putImageData(dst, X0, y);
  }

  layerClick(e) {
    if (UI.mode !== "add") { closePop(); return; }
    const r = this.layer.getBoundingClientRect(), c = this.canvas;
    const x = (e.clientX - r.left) / r.width * c.width, y = (e.clientY - r.top) / r.height * c.height;
    let near = null, bd = 1e9;
    this.words.forEach(w => { const d = Math.abs((w.top + w.bot) / 2 - y) + 0.2 * Math.min(Math.abs(w.x0 - x), Math.abs(w.x1 - x)); if (d < bd) { bd = d; near = w; } });
    const style = near ? { size: near.size, bold: near.bold, color: near.color, family: near.family } : { size: Math.max(14, c.height / 60), bold: false, color: "#111111" };
    openPop(this.div, x / c.width, y / c.height, {
      canDelete: false, photo: style,
      hint: "The text's bottom line goes where you clicked.",
      apply: async (text, o) => {
        if (!text.trim()) return;
        this.snapshot();
        const w = this.drawText(text.trim(), x, y, o);
        this.words.push({ id: Math.max(-1, ...this.words.map(w => w.id)) + 1, text: text.trim(), x0: x, x1: x + w,
          y0: y - o.size * 0.75, y1: y + o.size * 0.2, top: y - o.size * 0.75, bot: y + o.size * 0.2, baseY: y,
          line: "add" + Date.now(), size: o.size, bold: o.bold, color: o.color });
        this.drawBoxes();
        await this.onChange();
        UI.toast("Text added ✓", 1300);
      },
    }, "");
  }
}

/* ================================================================ PHOTO EDITOR */
const PhotoEditor = {
  file: null, surface: null, lang: "eng",

  async open(file) {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i); i.onerror = () => rej(new Error("Could not open this image"));
      i.src = URL.createObjectURL(file);
    }).catch(e => { UI.toast(e.message); return null; });
    if (!img) return;
    UI.cur = this; this.file = file;
    const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);

    showEditor("img", file.name, `${c.width} × ${c.height} px`);
    const wrap = $("#pages"); wrap.innerHTML = "";
    const div = document.createElement("div");
    div.className = "page"; div.style.width = `min(${Math.max(320, c.width)}px, 100%)`;
    div.appendChild(c);
    const layer = document.createElement("div"); layer.className = "layer";
    div.appendChild(layer);
    wrap.appendChild(div);
    this.surface = new ScanSurface({ canvas: c, div, layer, onChange: () => UI.setUndo(true) });
    layer.addEventListener("click", e => this.surface.layerClick(e));
    await this.readText();
  },

  async readText() {
    try {
      const n = await this.surface.read(this.lang, "Reading text in the photo…");
      if (!n) UI.toast("No text found in this photo. You can still add new text.", 5000);
      else UI.toast(`Found ${n} words. Click one to edit it.`, 2500);
    } catch (e) { UI.toast(e.message || "Could not read the text", 6000); }
  },

  undo() {
    closePop();
    if (this.surface.undoLocal()) UI.toast("Undone", 1200);
    UI.setUndo(this.surface.history.length > 0);
  },

  async download(fmt) {
    const canvas = this.surface.canvas;
    const base = (this.file.name.replace(/\.[^.]+$/, "") || "photo") + "_edited";
    if (fmt === "jpg" || fmt === "png") {
      const blob = await new Promise(r => canvas.toBlob(r, fmt === "jpg" ? "image/jpeg" : "image/png", 0.93));
      return saveBlob(blob, `${base}.${fmt}`);
    }
    UI.busy(fmt === "pdf" ? "Making PDF…" : "Making Word file…");
    try {
      const blob = await new Promise(r => canvas.toBlob(r, "image/jpeg", 0.93));
      const fd = new FormData(); fd.append("file", blob, "photo.jpg");
      const r = await fetch(`/api/convert-image?format=${fmt}&name=${encodeURIComponent(this.file.name)}`, { method: "POST", body: fd });
      if (!r.ok) { let m = "Download failed"; try { m = (await r.json()).detail; } catch {} throw new Error(m); }
      saveBlob(await r.blob(), fileNameFrom(r, `${base}.${fmt}`));
    } finally { UI.busy(false); }
  },
};

$("#ocrLang").addEventListener("change", e => {
  PhotoEditor.lang = e.target.value;
  if (UI.cur === PhotoEditor) PhotoEditor.readText();
});
