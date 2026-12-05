// Bake PDF annotations into the page drawing ("flatten"), so viewers that ignore annotations
// (Android's PDF renderer) still show them. Runs in the browser with pdf-lib (js/vendor/, loaded on first use).
//
// Each visible annotation that carries its own drawing (appearance stream, /AP /N) is drawn into its
// page, then removed from the page. Links, form fields, hidden annotations and annotations without
// a drawing are left as they are. A popup is removed with the note it belongs to.

let libPromise = null;
const lib = () => (libPromise ||= import('./vendor/pdf-lib.esm.min.js'));

const HIDDEN = 2, NO_VIEW = 32;          // annotation flags (PDF 32000, 12.5.3)
const KEEP = new Set(['Link', 'Widget', 'Popup']);

/**
 * bytes: the PDF (Uint8Array). Returns { bytes, count } with the new PDF and the number of annotations
 * baked, or null when there is nothing to bake (the file should then be left untouched).
 * Throws on a PDF that cannot be read or is encrypted.
 */
export async function bakeAnnotations(bytes) {
  const P = await lib();
  const { PDFName, PDFDict, PDFArray, PDFNumber, PDFRef } = P;
  let doc;
  try {
    doc = await P.PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (e instanceof P.EncryptedPDFError) throw new Error('PDF protégé (chiffré)');
    throw new Error('PDF illisible : ' + e.message);
  }
  const ctx = doc.context;
  const N = s => PDFName.of(s);
  const num = o => (ctx.lookup(o) instanceof PDFNumber ? ctx.lookup(o).asNumber() : NaN);
  const nums = (arr, n) => {
    const a = ctx.lookup(arr);
    if (!(a instanceof PDFArray) || a.size() < n) return null;
    const out = [];
    for (let i = 0; i < n; i++) out.push(num(a.get(i)));
    return out.every(Number.isFinite) ? out : null;
  };
  const nameOf = o => { const v = ctx.lookup(o); return v instanceof PDFName ? v.decodeText() : null; };

  /** The appearance stream to draw, as a reference, or null. */
  function appearance(annot) {
    const ap = annot.lookupMaybe(N('AP'), PDFDict);
    if (!ap) return null;
    const n = ap.get(N('N'));
    if (!(n instanceof PDFRef)) {
      // A dictionary of states (check boxes, some stamps): pick the current state /AS.
      const states = ctx.lookup(n);
      const as = annot.get(N('AS'));
      if (!(states instanceof PDFDict) || !(as instanceof PDFName)) return null;
      const ref = states.get(as);
      return ref instanceof PDFRef ? ref : null;
    }
    return n;
  }

  let count = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots || !annots.size()) continue;
    const entries = annots.asArray();
    const baked = new Set();          // refs (or objects) of annotations drawn into the page
    const draws = [];
    for (const entry of entries) {
      const annot = ctx.lookup(entry);
      if (!(annot instanceof PDFDict)) continue;
      const type = nameOf(annot.get(N('Subtype')));
      if (!type || KEEP.has(type)) continue;
      const flags = num(annot.get(N('F'))) || 0;
      if (flags & (HIDDEN | NO_VIEW)) continue;
      const ref = appearance(annot);
      const rect = nums(annot.get(N('Rect')), 4);
      if (!ref || !rect) continue;
      const form = ctx.lookup(ref);
      const dict = form?.dict;
      if (!dict) continue;
      const bbox = nums(dict.get(N('BBox')), 4);
      if (!bbox) continue;
      const m = nums(dict.get(N('Matrix')), 6) || [1, 0, 0, 1, 0, 0];
      // PDF 32000, 12.5.5: transform the BBox by the form's Matrix, then map that box onto Rect.
      const pts = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[0], bbox[3]], [bbox[2], bbox[3]]]
        .map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const [bx0, by0, bx1, by1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const [rx0, ry0, rx1, ry1] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
      if (bx1 - bx0 <= 0 || by1 - by0 <= 0) { baked.add(entry); count++; continue; }   // empty drawing: just remove
      const sx = (rx1 - rx0) / (bx1 - bx0), sy = (ry1 - ry0) / (by1 - by0);
      if (!dict.get(N('Type'))) dict.set(N('Type'), N('XObject'));
      if (!dict.get(N('Subtype'))) dict.set(N('Subtype'), N('Form'));
      draws.push({ ref, cm: [sx, 0, 0, sy, rx0 - bx0 * sx, ry0 - by0 * sy] });
      baked.add(entry);
      count++;
    }
    if (!baked.size) continue;
    for (const { ref, cm } of draws) {
      const key = page.node.newXObject('Annot', ref);
      page.pushOperators(P.pushGraphicsState(), P.concatTransformationMatrix(...cm), P.drawObject(key), P.popGraphicsState());
    }
    // Remove what was baked, and the popups of baked notes.
    const bakedDicts = new Set([...baked].map(e => ctx.lookup(e)));
    const kept = entries.filter(e => {
      if (baked.has(e)) return false;
      const a = ctx.lookup(e);
      return !(a instanceof PDFDict && nameOf(a.get(N('Subtype'))) === 'Popup' && bakedDicts.has(ctx.lookup(a.get(N('Parent')))));
    });
    if (kept.length) page.node.set(N('Annots'), ctx.obj(kept));
    else page.node.delete(N('Annots'));
  }
  if (!count) return null;
  return { bytes: await doc.save({ updateFieldAppearances: false }), count };
}
