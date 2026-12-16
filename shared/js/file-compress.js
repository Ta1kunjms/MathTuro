/*
  File: shared/js/file-compress.js
  Purpose: Shrink files in the browser BEFORE they are uploaded, so only the
  compressed copy ever reaches Supabase Storage.

  MathTuroCompress.compress(file) -> { file, originalSize, size, changed, note }

  - PDF: pictures inside the PDF are resized/re-encoded; text and vector
    drawings are untouched (still sharp, selectable and searchable).
  - PPTX / DOCX / XLSX: pictures inside the file are resized/re-encoded.
  - JPG / PNG: resized/re-encoded.
  - Anything else, and any file that fails or does not get smaller, is returned
    unchanged. compress() never throws.

  Libraries (vendored, loaded only when needed): pdf-lib 1.17.1 (MIT),
  JSZip 3.10.1 (MIT).
*/
(function () {
  const MAX_EDGE = 1600;        // longest side of a picture, in pixels
  const JPEG_QUALITY = 0.75;
  const MIN_IMAGE_BYTES = 20 * 1024;   // smaller pictures are not worth touching
  const MAX_IMAGE_PIXELS = 80e6;       // avoid exhausting memory on weak laptops
  const KEEP_RATIO = 0.9;       // a picture must shrink by 10% to be replaced
  const FILE_KEEP_RATIO = 0.97; // a file must shrink by 3% to be replaced

  const SCRIPT_BASE = new URL('.', document.currentScript.src).href;
  const scriptLoads = {};

  function loadScript(path) {
    if (!scriptLoads[path]) {
      scriptLoads[path] = new Promise((resolve, reject) => {
        const el = document.createElement('script');
        el.src = SCRIPT_BASE + path;
        el.onload = resolve;
        el.onerror = () => {
          delete scriptLoads[path];
          reject(new Error('Could not load ' + path));
        };
        document.head.appendChild(el);
      });
    }
    return scriptLoads[path];
  }

  const extensionOf = (name) => (String(name || '').match(/\.([^.]+)$/) || ['', ''])[1].toLowerCase();

  // ─── Pictures ──────────────────────────────────────────────────────────
  function canvasToBytes(canvas, type) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(async (blob) => {
        if (!blob) { reject(new Error('Image encoding failed')); return; }
        resolve(new Uint8Array(await blob.arrayBuffer()));
      }, type, JPEG_QUALITY);
    });
  }

  function drawScaled(source, width, height, opaque) {
    const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d', { alpha: !opaque });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function isOpaque(canvas) {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
    return true;
  }

  // EXIF orientation (1 = upright) from the body of an APP1 segment.
  function exifOrientation(segment) {
    if (String.fromCharCode(...segment.subarray(0, 4)) !== 'Exif') return 1;
    const view = new DataView(segment.buffer, segment.byteOffset + 6, segment.length - 6);
    const little = view.getUint16(0) === 0x4949;
    const dir = view.getUint32(4, little);
    const count = view.getUint16(dir, little);
    for (let i = 0; i < count; i++) {
      const at = dir + 2 + i * 12;
      if (view.getUint16(at, little) === 0x0112) return view.getUint16(at + 8, little);
    }
    return 1;
  }

  // Reads JPEG headers: channel count and orientation.
  function readJpeg(bytes) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    const info = { components: 0, orientation: 1 };
    let i = 2;
    while (i + 4 < bytes.length) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        info.components = bytes[i + 9];
        return info;
      }
      if (marker === 0xda) return null;
      if (marker === 0xe1) {
        try { info.orientation = exifOrientation(bytes.subarray(i + 4, i + 2 + length)); } catch (e) { info.orientation = 0; }
      }
      i += 2 + length;
    }
    return null;
  }

  // Removes EXIF/ICC segments. PDF viewers ignore both, but browsers apply them
  // when decoding, which would rotate or recolour the picture.
  function stripJpegMetadata(bytes) {
    const parts = [bytes.subarray(0, 2)];
    let i = 2;
    while (i + 4 < bytes.length && bytes[i] === 0xff) {
      const marker = bytes[i + 1];
      if (marker === 0xda) break;
      if (marker === 0xff) { i += 1; continue; }
      const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
      if (marker !== 0xe1 && marker !== 0xe2) parts.push(bytes.subarray(i, end));
      i = end;
    }
    parts.push(bytes.subarray(i));
    return new Blob(parts, { type: 'image/jpeg' });
  }

  // ─── PDF ───────────────────────────────────────────────────────────────
  async function compressPdf(file) {
    await loadScript('vendor/pdf-lib-1.17.1.min.js');
    const L = window.PDFLib;
    const name = (text) => L.PDFName.of(text);
    const doc = await L.PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
    const pdf = doc.context;
    const entries = pdf.enumerateIndirectObjects();
    const get = (dict, key) => pdf.lookup(dict.get(name(key)));

    // Any rewrite would break a digital signature: leave signed files alone.
    const signed = entries.some(([, obj]) => obj instanceof L.PDFDict && obj.has(name('ByteRange')));
    if (signed) return { bytes: null, note: 'The PDF is digitally signed, so it was kept as is.' };

    const maskRefs = new Set();
    entries.forEach(([, obj]) => {
      const mask = obj instanceof L.PDFRawStream && obj.dict.get(name('SMask'));
      if (mask instanceof L.PDFRef) maskRefs.add(mask.toString());
    });

    function channels(colorSpace) {
      const cs = pdf.lookup(colorSpace);
      if (cs instanceof L.PDFName) {
        return { '/DeviceRGB': 3, '/DeviceGray': 1 }[cs.toString()] || 0;
      }
      if (!(cs instanceof L.PDFArray) || cs.size() < 2) return 0;
      const kind = pdf.lookup(cs.get(0)).toString();
      if (kind === '/CalRGB') return 3;
      if (kind === '/CalGray') return 1;
      if (kind === '/ICCBased') {
        const n = get(pdf.lookup(cs.get(1)).dict, 'N');
        return n && [1, 3].includes(n.asNumber()) ? n.asNumber() : 0;
      }
      return 0;
    }

    function singleFilter(dict) {
      const filter = get(dict, 'Filter');
      if (!filter) return '';
      if (filter instanceof L.PDFName) return filter.toString();
      return filter.size() === 1 ? pdf.lookup(filter.get(0)).toString() : 'multiple';
    }

    // Undo the PNG/TIFF row predictors that FlateDecode pictures often use.
    function unpredict(data, dict, width, height, colors) {
      let parms = get(dict, 'DecodeParms');
      if (parms instanceof L.PDFArray) parms = pdf.lookup(parms.get(0));
      const number = (key, fallback) => {
        const value = parms instanceof L.PDFDict ? get(parms, key) : null;
        return value ? value.asNumber() : fallback;
      };
      const predictor = number('Predictor', 1);
      const rowBytes = width * colors;
      if (predictor === 1) return data.length >= rowBytes * height ? data : null;
      if (number('Columns', 1) !== width || number('Colors', 1) !== colors || number('BitsPerComponent', 8) !== 8) return null;
      if (predictor < 10 || data.length < (rowBytes + 1) * height) return null;

      const out = new Uint8Array(rowBytes * height);
      for (let y = 0; y < height; y++) {
        const type = data[y * (rowBytes + 1)];
        const src = y * (rowBytes + 1) + 1;
        const dst = y * rowBytes;
        for (let x = 0; x < rowBytes; x++) {
          const left = x >= colors ? out[dst + x - colors] : 0;
          const up = y ? out[dst + x - rowBytes] : 0;
          const upLeft = y && x >= colors ? out[dst + x - rowBytes - colors] : 0;
          let guess = 0;
          if (type === 1) guess = left;
          else if (type === 2) guess = up;
          else if (type === 3) guess = (left + up) >> 1;
          else if (type === 4) {
            const p = left + up - upLeft;
            const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - upLeft);
            guess = a <= b && a <= c ? left : b <= c ? up : upLeft;
          }
          out[dst + x] = data[src + x] + guess;
        }
      }
      return out;
    }

    async function shrinkImage(ref, stream) {
      const dict = stream.dict;
      const raw = stream.contents;
      if (raw.length < MIN_IMAGE_BYTES || maskRefs.has(ref.toString())) return;
      if (dict.has(name('Decode')) || String(get(dict, 'ImageMask')) === 'true') return;
      if (get(dict, 'Mask') instanceof L.PDFArray) return; // colour-key mask needs exact pixels
      const softMask = get(dict, 'SMask');
      if (softMask && softMask.dict && softMask.dict.has(name('Matte'))) return;

      const width = get(dict, 'Width').asNumber();
      const height = get(dict, 'Height').asNumber();
      const bits = get(dict, 'BitsPerComponent');
      const colors = channels(dict.get(name('ColorSpace')));
      if (!colors || (bits && bits.asNumber() !== 8) || width * height > MAX_IMAGE_PIXELS) return;

      const filter = singleFilter(dict);
      let canvas;
      if (filter === '/DCTDecode') {
        const jpeg = readJpeg(raw);
        if (!jpeg || jpeg.components !== colors || dict.has(name('DecodeParms'))) return;
        const bitmap = await createImageBitmap(stripJpegMetadata(raw));
        canvas = drawScaled(bitmap, bitmap.width, bitmap.height, true);
        bitmap.close();
      } else if (filter === '/FlateDecode' || filter === '') {
        const pixels = unpredict(L.decodePDFRawStream(stream).decode(), dict, width, height, colors);
        if (!pixels) return;
        const image = new ImageData(width, height);
        for (let i = 0, p = 0; i < image.data.length; i += 4, p += colors) {
          image.data[i] = pixels[p];
          image.data[i + 1] = pixels[colors === 3 ? p + 1 : p];
          image.data[i + 2] = pixels[colors === 3 ? p + 2 : p];
          image.data[i + 3] = 255;
        }
        const bitmap = await createImageBitmap(image);
        canvas = drawScaled(bitmap, width, height, true);
        bitmap.close();
      } else {
        return;
      }

      const bytes = await canvasToBytes(canvas, 'image/jpeg');
      if (bytes.length > raw.length * KEEP_RATIO) return;

      const next = dict.clone(pdf);
      next.set(name('Width'), L.PDFNumber.of(canvas.width));
      next.set(name('Height'), L.PDFNumber.of(canvas.height));
      next.set(name('BitsPerComponent'), L.PDFNumber.of(8));
      next.set(name('Filter'), name('DCTDecode'));
      next.delete(name('DecodeParms'));
      // Canvas JPEGs always have 3 channels; RGB pictures keep their colour space.
      if (colors === 1) next.set(name('ColorSpace'), name('DeviceRGB'));
      pdf.assign(ref, L.PDFRawStream.of(next, bytes));
    }

    for (const [ref, obj] of entries) {
      if (!(obj instanceof L.PDFRawStream)) continue;
      if (String(get(obj.dict, 'Subtype')) !== '/Image') continue;
      try {
        await shrinkImage(ref, obj);
      } catch (error) {
        console.warn('Picture kept as is:', error); // one odd picture must not fail the file
      }
    }

    const pages = doc.getPageCount();
    const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
    return { bytes, pages };
  }

  // ─── PowerPoint / Word / Excel ─────────────────────────────────────────
  async function compressOffice(file) {
    await loadScript('vendor/jszip-3.10.1.min.js');
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    const names = Object.keys(zip.files);
    if (names.some((n) => n.startsWith('_xmlsignatures/'))) {
      return { bytes: null, note: 'The file is digitally signed, so it was kept as is.' };
    }
    const typesFile = zip.file('[Content_Types].xml');
    if (!typesFile) throw new Error('Not a valid Office file');
    let types = await typesFile.async('string');

    const renamed = [];
    for (const path of names.filter((n) => /^(ppt|word|xl)\/media\/[^/]+\.(jpe?g|png)$/i.test(n))) {
      try {
        const raw = await zip.file(path).async('uint8array');
        if (raw.length < MIN_IMAGE_BYTES) continue;
        const isPng = /\.png$/i.test(path);
        if (!isPng) {
          const jpeg = readJpeg(raw);
          // Re-encoding drops the camera rotation tag, so leave rotated photos alone.
          if (!jpeg || jpeg.components === 4 || jpeg.orientation !== 1) continue;
        }
        const bitmap = await createImageBitmap(new Blob([raw], { type: isPng ? 'image/png' : 'image/jpeg' }));
        if (bitmap.width * bitmap.height > MAX_IMAGE_PIXELS) { bitmap.close(); continue; }
        const canvas = drawScaled(bitmap, bitmap.width, bitmap.height, !isPng);
        bitmap.close();

        if (!isPng) {
          const bytes = await canvasToBytes(canvas, 'image/jpeg');
          if (bytes.length <= raw.length * KEEP_RATIO) zip.file(path, bytes);
          continue;
        }

        // Photos saved as PNG are the usual cause of huge slides: store them as JPEG.
        const jpegPath = path.replace(/\.png$/i, '.jpeg');
        const canRename = isOpaque(canvas) && !zip.file(jpegPath) && !types.includes('/' + path);
        const png = await canvasToBytes(canvas, 'image/png');
        const jpeg = canRename ? await canvasToBytes(canvas, 'image/jpeg') : null;
        if (jpeg && jpeg.length < png.length && jpeg.length <= raw.length * KEEP_RATIO) {
          zip.remove(path);
          zip.file(jpegPath, jpeg);
          renamed.push([path.split('/').pop(), jpegPath.split('/').pop()]);
        } else if (png.length <= raw.length * KEEP_RATIO) {
          zip.file(path, png);
        }
      } catch (error) {
        console.warn('Picture kept as is:', path, error);
      }
    }

    if (renamed.length) {
      for (const rels of names.filter((n) => n.endsWith('.rels'))) {
        const before = await zip.file(rels).async('string');
        let after = before;
        renamed.forEach(([from, to]) => { after = after.split('media/' + from + '"').join('media/' + to + '"'); });
        if (after !== before) zip.file(rels, after);
      }
      if (!/Extension="jpeg"/i.test(types)) {
        types = types.replace(/(<Types[^>]*>)/, '$1<Default Extension="jpeg" ContentType="image/jpeg"/>');
        zip.file('[Content_Types].xml', types);
      }
    }

    const entryCount = Object.values(zip.files).filter((f) => !f.dir).length;
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } });
    return { bytes, entryCount };
  }

  // ─── Standalone pictures ───────────────────────────────────────────────
  async function compressImage(file) {
    const bitmap = await createImageBitmap(file); // applies the camera rotation
    const isPng = file.type === 'image/png';
    const canvas = drawScaled(bitmap, bitmap.width, bitmap.height, !isPng);
    bitmap.close();
    if (!isPng || isOpaque(canvas)) {
      return { bytes: await canvasToBytes(canvas, 'image/jpeg'), type: 'image/jpeg' };
    }
    return { bytes: await canvasToBytes(canvas, 'image/png'), type: 'image/png' };
  }

  // ─── Checks that a stored file still opens ─────────────────────────────
  async function verify(blob, kind, expected) {
    if (kind === 'pdf') {
      await loadScript('vendor/pdf-lib-1.17.1.min.js');
      const doc = await window.PDFLib.PDFDocument.load(await blob.arrayBuffer(), { updateMetadata: false });
      if (expected && doc.getPageCount() !== expected) throw new Error('Page count changed');
      return doc.getPageCount();
    }
    if (kind === 'office') {
      await loadScript('vendor/jszip-3.10.1.min.js');
      const zip = await window.JSZip.loadAsync(await blob.arrayBuffer(), { checkCRC32: true });
      const count = Object.values(zip.files).filter((f) => !f.dir).length;
      if (!zip.file('[Content_Types].xml') || (expected && count !== expected)) throw new Error('File contents changed');
      return count;
    }
    (await createImageBitmap(blob)).close();
    return 0;
  }

  function kindOf(file) {
    const ext = extensionOf(file.name);
    if (file.type === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (['pptx', 'ppsx', 'docx', 'xlsx'].includes(ext)) return 'office';
    if (['image/jpeg', 'image/png'].includes(file.type)) return 'image';
    return '';
  }

  async function compress(file) {
    const unchanged = (note) => ({ file, originalSize: file.size, size: file.size, changed: false, note });
    const kind = kindOf(file);
    if (!kind) return unchanged('This file type cannot be compressed.');
    try {
      const result = kind === 'pdf' ? await compressPdf(file)
        : kind === 'office' ? await compressOffice(file)
          : await compressImage(file);
      if (!result.bytes) return unchanged(result.note);
      if (result.bytes.length > file.size * FILE_KEEP_RATIO) return unchanged('The file is already small.');

      let name = file.name;
      if (kind === 'image' && result.type !== file.type) name = name.replace(/\.[^.]+$/, '') + '.jpg';
      const output = new File([result.bytes], name, { type: result.type || file.type });
      await verify(output, kind, result.pages || result.entryCount);
      return { file: output, originalSize: file.size, size: output.size, changed: true, note: '' };
    } catch (error) {
      console.warn('Compression skipped:', file.name, error);
      const locked = /encrypt/i.test(error.message || '');
      return unchanged(locked ? 'The file is password-protected, so it was kept as is.' : 'The file could not be compressed, so it was kept as is.');
    }
  }

  function formatSize(bytes) {
    if (!bytes) return '0 KB';
    return bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  // "Compressed 18.0 MB → 5.0 MB", or '' when nothing changed.
  function summary(result) {
    return result && result.changed
      ? `Compressed ${formatSize(result.originalSize)} → ${formatSize(result.size)}`
      : '';
  }

  window.MathTuroCompress = { compress, verify, kindOf, summary, formatSize };
})();
