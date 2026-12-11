"""PDF text-editing engine built on PyMuPDF.

Words are extracted with their exact position, size, colour and font.
Editing removes the original glyphs (no white box is painted) and writes the
new text on the same baseline, reusing the PDF's own embedded font whenever it
contains every glyph needed, otherwise the closest standard font.
"""
import re
import pymupdf

SERIF_HINTS = ("times", "serif", "georgia", "garamond", "cambria", "roman", "book", "minion", "palatino")
MONO_HINTS = ("courier", "mono", "consolas", "code")


def _clean_name(name: str) -> str:
    # "ABCDEF+Poppins-Bold" -> "Poppins-Bold"
    return name.split("+", 1)[1] if "+" in name else name


class FontCache:
    """Per-document cache of embedded fonts that can be re-used for new text."""

    def __init__(self, doc: pymupdf.Document):
        self.doc = doc
        self._by_xref = {}

    def get(self, xref: int):
        if xref in self._by_xref:
            return self._by_xref[xref]
        entry = None
        try:
            name, ext, ftype, buf = self.doc.extract_font(xref)
            if buf and ext in ("ttf", "otf", "cff", "pfa", "pfb", "cid"):
                entry = (buf, pymupdf.Font(fontbuffer=buf))
        except Exception:
            entry = None
        self._by_xref[xref] = entry
        return entry


def page_font_map(page: pymupdf.Page):
    """Map span font names -> (xref, type)."""
    out = {}
    for xref, ext, ftype, basefont, refname, enc in page.get_fonts(full=False):
        out[_clean_name(basefont)] = (xref, ftype)
    return out


def _span_font_xref(span_font: str, fmap):
    m = re.match(r"Type3 \((\d+) 0 R\)", span_font)
    if m:
        return int(m.group(1)), "Type3"
    hit = fmap.get(_clean_name(span_font))
    return hit if hit else (None, None)


def extract_words(page: pymupdf.Page):
    """Return words with geometry + style. Coordinates are PDF points (top-left origin)."""
    fmap = page_font_map(page)
    raw = page.get_text("rawdict", flags=pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_MEDIABOX_CLIP)
    words, line_no = [], 0
    for block in raw["blocks"]:
        if block.get("type") != 0:
            continue
        for line in block["lines"]:
            line_no += 1
            cur = None
            for span in line["spans"]:
                xref, ftype = _span_font_xref(span["font"], fmap)
                for ch in span["chars"]:
                    c = ch["c"]
                    if c.isspace():
                        if cur:
                            words.append(cur)
                            cur = None
                        continue
                    r = pymupdf.Rect(ch["bbox"])
                    if cur is None:
                        cur = {
                            "text": c,
                            "bbox": r,
                            "origin": ch["origin"],
                            "size": span["size"],
                            "color": span["color"],
                            "font": span["font"],
                            "flags": span["flags"],
                            "font_xref": xref,
                            "font_type": ftype,
                            "line": line_no,
                            "dir": line["dir"],
                        }
                    else:
                        cur["text"] += c
                        cur["bbox"] = cur["bbox"] | r
            if cur:
                words.append(cur)
    for i, w in enumerate(words):
        w["id"] = i
    return words


def words_json(page):
    out = []
    for w in extract_words(page):
        if abs(w["dir"][1]) > 0.01:  # skip rotated text for now
            continue
        b = w["bbox"]
        out.append({
            "id": w["id"], "text": w["text"], "line": w["line"],
            "x0": b.x0, "y0": b.y0, "x1": b.x1, "y1": b.y1,
            "size": round(w["size"], 2), "color": "#%06x" % w["color"],
            "font": _clean_name(w["font"]),
        })
    return out


def _is_bold(w):
    return bool(w["flags"] & 16) or "bold" in w["font"].lower() or "black" in w["font"].lower()


def _is_italic(w):
    return bool(w["flags"] & 2) or "italic" in w["font"].lower() or "oblique" in w["font"].lower()


def fallback_font(font_name: str, bold: bool, italic: bool) -> str:
    n = font_name.lower()
    if any(h in n for h in MONO_HINTS):
        base = ["cour", "cobo", "coit", "cobi"]
    elif any(h in n for h in SERIF_HINTS):
        base = ["tiro", "tibo", "tiit", "tibi"]
    else:
        base = ["helv", "hebo", "heit", "hebi"]
    return base[(1 if bold else 0) + (2 if italic else 0)]


def _rgb(color_int):
    return ((color_int >> 16) & 255) / 255, ((color_int >> 8) & 255) / 255, (color_int & 255) / 255


def _choose_font(page, fonts: FontCache, style_word, text):
    """Return (fontname, fontbuffer_or_None, Font) able to draw `text`."""
    xref, ftype = style_word["font_xref"], style_word["font_type"]
    if xref and ftype != "Type3":
        entry = fonts.get(xref)
        if entry:
            buf, f = entry
            if all(f.has_glyph(ord(c)) for c in text if not c.isspace()) and (" " not in text or f.has_glyph(32)):
                return f"Fe{xref}", buf, f, True
    name = fallback_font(_clean_name(style_word["font"]), _is_bold(style_word), _is_italic(style_word))
    return name, None, pymupdf.Font(name), False


def remove_words(page, word_list):
    """Delete glyphs of the given words without painting anything over them."""
    for w in word_list:
        b = pymupdf.Rect(w["bbox"])
        # shrink vertically a bit so neighbouring lines are never touched
        h = b.height
        r = pymupdf.Rect(b.x0 + 0.2, b.y0 + h * 0.2, b.x1 - 0.2, b.y1 - h * 0.2)
        page.add_redact_annot(r, fill=False)
    page.apply_redactions(
        images=pymupdf.PDF_REDACT_IMAGE_NONE,
        graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
        text=pymupdf.PDF_REDACT_TEXT_REMOVE,
    )


def write_text(page, fonts, style_word, text, origin):
    fontname, buf, font, same = _choose_font(page, fonts, style_word, text)
    kw = dict(fontsize=style_word["size"], color=_rgb(style_word["color"]), fontname=fontname)
    if buf is not None:
        page.insert_font(fontname=fontname, fontbuffer=buf)
    page.insert_text(pymupdf.Point(origin), text, **kw)
    width = font.text_length(text, fontsize=style_word["size"])
    return {"font_used": fontname, "same_font": same, "width": width}


def replace_words(doc, fonts, page_no, word_ids, new_text):
    page = doc[page_no]
    words = {w["id"]: w for w in extract_words(page)}
    sel = sorted((words[i] for i in word_ids if i in words), key=lambda w: (w["line"], w["bbox"].x0))
    if not sel:
        raise ValueError("No words selected")
    first = sel[0]
    span_x1 = max(w["bbox"].x1 for w in sel)
    remove_words(page, sel)
    info = {"same_font": True, "font_used": None, "overflow": 0.0}
    if new_text.strip():
        info = write_text(page, fonts, first, new_text, first["origin"])
        # how far the new text runs past the removed area (may overlap what follows)
        info["overflow"] = max(0.0, first["origin"][0] + info["width"] - span_x1)
    return info


def add_text(doc, page_no, x, y, text, size=11, color="#000000", bold=False, serif=False):
    page = doc[page_no]
    c = int(color.lstrip("#"), 16)
    style = {"font": "Times" if serif else "Helvetica", "flags": 16 if bold else 0,
             "font_xref": None, "font_type": None, "size": size, "color": c}
    return write_text(page, None, style, text, (x, y))


def nearby_style(page, x, y):
    """Style of the text nearest to a point, so added text can match it."""
    best, bd = None, 1e9
    for w in extract_words(page):
        b = w["bbox"]
        d = abs((b.y0 + b.y1) / 2 - y) + 0.2 * min(abs(b.x0 - x), abs(b.x1 - x))
        if d < bd:
            best, bd = w, d
    return best
