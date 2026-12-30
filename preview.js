/* ============================================================
   preview.js — встроенный предпросмотр файлов и артефактов (M3 Expressive).
   Поддержка: HTML, SVG, PDF, презентации (PPTX / Markdown-слайды),
   документы (DOCX / Markdown / TXT), таблицы (XLSX / CSV / TSV).
   Нулевые внешние зависимости (ZIP-распаковка через DecompressionStream).
   ============================================================ */
(function () {
  "use strict";

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /* ---------- Минимальный ZIP-ридер для DOCX / PPTX / XLSX ---------- */
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("Браузер не поддерживает распаковку Office-архивов.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function unzipEntries(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    const dec = new TextDecoder("utf-8");

    // Ищем End of Central Directory (0x06054b50) с конца
    let eocdPos = -1;
    const minPos = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error("Файл не является корректным ZIP/Office-документом.");

    const cdSize = dv.getUint32(eocdPos + 12, true);
    const cdOffset = dv.getUint32(eocdPos + 16, true);
    const files = new Map();
    let ptr = cdOffset;
    const cdEnd = cdOffset + cdSize;

    while (ptr + 46 <= cdEnd && ptr + 46 <= u8.length) {
      if (dv.getUint32(ptr, true) !== 0x02014b50) break;
      const method = dv.getUint16(ptr + 10, true);
      const compSize = dv.getUint32(ptr + 20, true);
      const nameLen = dv.getUint16(ptr + 28, true);
      const extraLen = dv.getUint16(ptr + 30, true);
      const commentLen = dv.getUint16(ptr + 32, true);
      const localHeaderOffset = dv.getUint32(ptr + 42, true);
      const name = dec.decode(u8.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith("/")) continue;
      if (localHeaderOffset + 30 > u8.length) continue;
      const lhNameLen = dv.getUint16(localHeaderOffset + 26, true);
      const lhExtraLen = dv.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const compSlice = u8.subarray(dataStart, dataStart + compSize);

      files.set(name, { method, compSlice });
    }

    return {
      listNames() {
        return Array.from(files.keys());
      },
      async readText(name) {
        const entry = files.get(name);
        if (!entry) return null;
        let raw;
        if (entry.method === 0) raw = entry.compSlice;
        else if (entry.method === 8) raw = await inflateRaw(entry.compSlice);
        else return null;
        return dec.decode(raw);
      },
    };
  }

  function parseXml(xmlText) {
    if (!xmlText || typeof DOMParser === "undefined") return null;
    return new DOMParser().parseFromString(xmlText, "application/xml");
  }

  /* ---------- Парсеры Office-форматов ---------- */
  async function parseDocxBuffer(buf) {
    const zip = await unzipEntries(buf);
    const xml = await zip.readText("word/document.xml");
    if (!xml) throw new Error("Внутри DOCX не найден word/document.xml");
    const doc = parseXml(xml);
    const blocks = [];
    const plainLines = [];
    const body = doc?.getElementsByTagNameNS("*", "body")[0] || doc?.documentElement;
    if (!body) return { blocks: [], plainText: "" };

    for (const node of Array.from(body.childNodes)) {
      const local = node.localName;
      if (local === "p") {
        const styleEl = node.getElementsByTagNameNS("*", "pStyle")[0];
        const styleVal = (styleEl?.getAttribute("w:val") || styleEl?.getAttribute("val") || "").toLowerCase();
        const isList = Boolean(node.getElementsByTagNameNS("*", "numPr")[0]);
        const texts = Array.from(node.getElementsByTagNameNS("*", "t")).map((t) => t.textContent || "");
        const text = texts.join("").trim();
        if (!text) continue;
        let tag = "p";
        if (/heading1|title|заголовок1/.test(styleVal)) tag = "h1";
        else if (/heading2|subtitle|заголовок2/.test(styleVal)) tag = "h2";
        else if (/heading3|заголовок3/.test(styleVal)) tag = "h3";
        else if (isList) tag = "li";
        blocks.push({ type: tag, text });
        plainLines.push(tag === "li" ? `- ${text}` : text);
      } else if (local === "tbl") {
        const rows = [];
        for (const tr of Array.from(node.getElementsByTagNameNS("*", "tr"))) {
          const cells = [];
          for (const tc of Array.from(tr.getElementsByTagNameNS("*", "tc"))) {
            const cellText = Array.from(tc.getElementsByTagNameNS("*", "t"))
              .map((t) => t.textContent || "")
              .join(" ")
              .replace(/\s+/g, " ")
              .trim();
            cells.push(cellText);
          }
          if (cells.length) rows.push(cells);
        }
        if (rows.length) {
          blocks.push({ type: "table", rows });
          rows.forEach((r) => plainLines.push(r.join(" | ")));
        }
      }
    }
    return { blocks, plainText: plainLines.join("\n\n") };
  }

  async function parsePptxBuffer(buf) {
    const zip = await unzipEntries(buf);
    const slideNames = zip
      .listNames()
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number((a.match(/slide(\d+)\.xml/i) || [])[1] || 0);
        const nb = Number((b.match(/slide(\d+)\.xml/i) || [])[1] || 0);
        return na - nb;
      });

    const slides = [];
    const plainChunks = [];

    for (let i = 0; i < slideNames.length; i++) {
      const xml = await zip.readText(slideNames[i]);
      const doc = parseXml(xml);
      if (!doc) continue;
      const paragraphs = [];
      for (const p of Array.from(doc.getElementsByTagNameNS("*", "p"))) {
        const line = Array.from(p.getElementsByTagNameNS("*", "t"))
          .map((t) => t.textContent || "")
          .join("")
          .trim();
        if (line) paragraphs.push(line);
      }
      const title = paragraphs[0] || `Слайд ${i + 1}`;
      const body = paragraphs.slice(1);
      slides.push({ index: i + 1, title, body });
      plainChunks.push(`## Слайд ${i + 1}: ${title}\n${body.map((b) => `- ${b}`).join("\n")}`);
    }
    return { slides, plainText: plainChunks.join("\n\n") };
  }

  function colLettersToIndex(ref) {
    const m = String(ref || "").match(/^([A-Z]+)/i);
    if (!m) return 0;
    const letters = m[1].toUpperCase();
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
      idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return Math.max(0, idx - 1);
  }

  async function parseXlsxBuffer(buf) {
    const zip = await unzipEntries(buf);
    const sharedStrings = [];
    const sstXml = await zip.readText("xl/sharedStrings.xml");
    if (sstXml) {
      const sstDoc = parseXml(sstXml);
      if (sstDoc) {
        for (const si of Array.from(sstDoc.getElementsByTagNameNS("*", "si"))) {
          const text = Array.from(si.getElementsByTagNameNS("*", "t"))
            .map((t) => t.textContent || "")
            .join("");
          sharedStrings.push(text);
        }
      }
    }

    const sheetMeta = [];
    const wbXml = await zip.readText("xl/workbook.xml");
    if (wbXml) {
      const wbDoc = parseXml(wbXml);
      if (wbDoc) {
        for (const sh of Array.from(wbDoc.getElementsByTagNameNS("*", "sheet"))) {
          sheetMeta.push(sh.getAttribute("name") || `Лист ${sheetMeta.length + 1}`);
        }
      }
    }

    const sheetFiles = zip
      .listNames()
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number((a.match(/sheet(\d+)\.xml/i) || [])[1] || 0);
        const nb = Number((b.match(/sheet(\d+)\.xml/i) || [])[1] || 0);
        return na - nb;
      });

    const sheets = [];
    const plainChunks = [];

    for (let s = 0; s < sheetFiles.length; s++) {
      const xml = await zip.readText(sheetFiles[s]);
      const doc = parseXml(xml);
      if (!doc) continue;
      const rows = [];
      let maxCols = 0;

      for (const rowEl of Array.from(doc.getElementsByTagNameNS("*", "row"))) {
        const row = [];
        for (const c of Array.from(rowEl.getElementsByTagNameNS("*", "c"))) {
          const ref = c.getAttribute("r") || "";
          const colIdx = ref ? colLettersToIndex(ref) : row.length;
          const t = c.getAttribute("t") || "";
          let val = "";
          if (t === "inlineStr") {
            val = Array.from(c.getElementsByTagNameNS("*", "t"))
              .map((el) => el.textContent || "")
              .join("");
          } else {
            const vEl = c.getElementsByTagNameNS("*", "v")[0];
            const raw = vEl ? vEl.textContent || "" : "";
            if (t === "s") {
              val = sharedStrings[Number(raw)] ?? raw;
            } else if (t === "b") {
              val = raw === "1" ? "TRUE" : "FALSE";
            } else {
              val = raw;
            }
          }
          row[colIdx] = val;
        }
        for (let k = 0; k < row.length; k++) {
          if (row[k] === undefined) row[k] = "";
        }
        if (row.some((cell) => String(cell).trim() !== "")) {
          maxCols = Math.max(maxCols, row.length);
          rows.push(row);
        }
        if (rows.length >= 600) break;
      }

      const normalizedRows = rows.map((r) => {
        const copy = r.slice();
        while (copy.length < maxCols) copy.push("");
        return copy;
      });

      const name = sheetMeta[s] || `Лист ${s + 1}`;
      sheets.push({ name, rows: normalizedRows });
      const previewLines = normalizedRows.slice(0, 60).map((r) => r.join("\t")).join("\n");
      plainChunks.push(`### ${name}\n${previewLines}`);
    }

    return { sheets, plainText: plainChunks.join("\n\n") };
  }

  /* ---------- Парсер CSV / TSV ---------- */
  function parseCsvText(raw, forcedDelim = "") {
    const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!text) return [];
    let delim = forcedDelim;
    if (!delim) {
      const firstLine = text.split("\n")[0] || "";
      const tabs = (firstLine.match(/\t/g) || []).length;
      const semis = (firstLine.match(/;/g) || []).length;
      const commas = (firstLine.match(/,/g) || []).length;
      if (tabs > commas && tabs >= semis) delim = "\t";
      else if (semis > commas) delim = ";";
      else delim = ",";
    }

    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(cell.trim());
        cell = "";
      } else if (ch === "\n") {
        row.push(cell.trim());
        rows.push(row);
        row = [];
        cell = "";
      } else {
        cell += ch;
      }
    }
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);

    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    return rows.map((r) => {
      const out = r.slice();
      while (out.length < maxCols) out.push("");
      return out;
    });
  }

  /* ---------- Парсер Markdown-слайдов ---------- */
  function parseMarkdownSlides(raw) {
    const clean = String(raw || "").replace(/\r\n/g, "\n").trim();
    if (!clean) return [];
    // Убираем возможный YAML frontmatter (например marp: true)
    const withoutFrontmatter = clean.replace(/^---\n[\s\S]*?\n---\n+/, "").trim();
    const chunks = withoutFrontmatter
      .split(/\n\s*---+\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return chunks.map((chunk, idx) => {
      const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
      let title = `Слайд ${idx + 1}`;
      let rest = lines;
      if (lines[0] && /^#{1,3}\s+/.test(lines[0])) {
        title = lines[0].replace(/^#{1,3}\s+/, "").replace(/\*\*(.+?)\*\*/g, "$1").trim();
        rest = lines.slice(1);
      } else if (lines[0]) {
        title = lines[0].replace(/^[-*+]\s+/, "").replace(/\*\*(.+?)\*\*/g, "$1").trim();
        rest = lines.slice(1);
      }
      return {
        index: idx + 1,
        title,
        body: rest
          .map((l) => l.replace(/^#{1,4}\s+/, "").replace(/^[-*+]\s+/, "").trim())
          .filter(Boolean),
      };
    });
  }

  /* ---------- Чистый ZIP-райтер (STORE + CRC32) для экспорта .pptx / .docx ---------- */
  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32Bytes(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) {
      c = CRC32_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildZipBytes(entries) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime =
      ((now.getHours() & 0x1f) << 11) |
      ((now.getMinutes() & 0x3f) << 5) |
      ((now.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
      (((now.getMonth() + 1) & 0x0f) << 5) |
      (now.getDate() & 0x1f);

    const prepared = entries.map((e) => {
      const nameBytes = enc.encode(e.name);
      const dataBytes = e.data instanceof Uint8Array ? e.data : enc.encode(String(e.data || ""));
      return {
        nameBytes,
        dataBytes,
        crc: crc32Bytes(dataBytes),
        offset: 0,
      };
    });

    let localTotal = 0;
    let cdTotal = 0;
    for (const p of prepared) {
      p.offset = localTotal;
      localTotal += 30 + p.nameBytes.length + p.dataBytes.length;
      cdTotal += 46 + p.nameBytes.length;
    }

    const out = new Uint8Array(localTotal + cdTotal + 22);
    const dv = new DataView(out.buffer);
    let pos = 0;

    for (const p of prepared) {
      dv.setUint32(pos, 0x04034b50, true);
      dv.setUint16(pos + 4, 20, true);
      dv.setUint16(pos + 6, 0x0800, true); // UTF-8
      dv.setUint16(pos + 8, 0, true); // STORE
      dv.setUint16(pos + 10, dosTime, true);
      dv.setUint16(pos + 12, dosDate, true);
      dv.setUint32(pos + 14, p.crc, true);
      dv.setUint32(pos + 18, p.dataBytes.length, true);
      dv.setUint32(pos + 22, p.dataBytes.length, true);
      dv.setUint16(pos + 26, p.nameBytes.length, true);
      dv.setUint16(pos + 28, 0, true);
      out.set(p.nameBytes, pos + 30);
      out.set(p.dataBytes, pos + 30 + p.nameBytes.length);
      pos += 30 + p.nameBytes.length + p.dataBytes.length;
    }

    const cdOffset = pos;
    for (const p of prepared) {
      dv.setUint32(pos, 0x02014b50, true);
      dv.setUint16(pos + 4, 20, true);
      dv.setUint16(pos + 6, 20, true);
      dv.setUint16(pos + 8, 0x0800, true);
      dv.setUint16(pos + 10, 0, true);
      dv.setUint16(pos + 12, dosTime, true);
      dv.setUint16(pos + 14, dosDate, true);
      dv.setUint32(pos + 16, p.crc, true);
      dv.setUint32(pos + 20, p.dataBytes.length, true);
      dv.setUint32(pos + 24, p.dataBytes.length, true);
      dv.setUint16(pos + 28, p.nameBytes.length, true);
      dv.setUint16(pos + 30, 0, true);
      dv.setUint16(pos + 32, 0, true);
      dv.setUint16(pos + 34, 0, true);
      dv.setUint16(pos + 36, 0, true);
      dv.setUint32(pos + 38, 0, true);
      dv.setUint32(pos + 42, p.offset, true);
      out.set(p.nameBytes, pos + 46);
      pos += 46 + p.nameBytes.length;
    }

    dv.setUint32(pos, 0x06054b50, true);
    dv.setUint16(pos + 4, 0, true);
    dv.setUint16(pos + 6, 0, true);
    dv.setUint16(pos + 8, prepared.length, true);
    dv.setUint16(pos + 10, prepared.length, true);
    dv.setUint32(pos + 12, cdTotal, true);
    dv.setUint32(pos + 16, cdOffset, true);
    dv.setUint16(pos + 20, 0, true);

    return out;
  }

  function escapeXml(str) {
    return String(str == null ? "" : str)
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function parseInlineRuns(text) {
    const src = String(text || "");
    const runs = [];
    const re = /(\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|`([^`]+)`)/g;
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) {
        runs.push({ text: src.slice(last, m.index), bold: false, italic: false, code: false });
      }
      if (m[2] !== undefined || m[3] !== undefined) {
        runs.push({ text: m[2] ?? m[3], bold: true, italic: false, code: false });
      } else if (m[4] !== undefined) {
        runs.push({ text: m[4], bold: false, italic: true, code: false });
      } else if (m[5] !== undefined) {
        runs.push({ text: m[5], bold: false, italic: false, code: true });
      }
      last = re.lastIndex;
    }
    if (last < src.length) {
      runs.push({ text: src.slice(last), bold: false, italic: false, code: false });
    }
    return runs.length ? runs : [{ text: "", bold: false, italic: false, code: false }];
  }

  /* ---------- Генератор настоящих .pptx (OOXML 16:9) ---------- */
  function buildPptxRunsXml(text, fontSizeHundredths, colorHex, forceBold = false) {
    return parseInlineRuns(text)
      .map((r) => {
        const bAttr = forceBold || r.bold ? ' b="1"' : "";
        const iAttr = r.italic ? ' i="1"' : "";
        const font = r.code ? "Consolas" : "Calibri";
        return (
          `<a:r>` +
          `<a:rPr lang="ru-RU" sz="${fontSizeHundredths}"${bAttr}${iAttr} dirty="0">` +
          `<a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>` +
          `<a:latin typeface="${font}"/><a:ea typeface="${font}"/><a:cs typeface="${font}"/>` +
          `</a:rPr>` +
          `<a:t>${escapeXml(r.text)}</a:t>` +
          `</a:r>`
        );
      })
      .join("");
  }

  function buildPptxSlideXml(slide, slideIdx, totalSlides) {
    const isTitleSlide = slideIdx === 0;
    const titleText = String(slide?.title || `Слайд ${slideIdx + 1}`).trim();
    const bodyLines = Array.isArray(slide?.body) ? slide.body.filter((l) => String(l || "").trim()) : [];

    if (isTitleSlide) {
      const subParas = bodyLines
        .slice(0, 6)
        .map(
          (line) =>
            `<a:p><a:pPr algn="l"><a:spcAft><a:spcPts val="800"/></a:spcAft></a:pPr>` +
            buildPptxRunsXml(line, 2000, "49454F", false) +
            `</a:p>`
        )
        .join("");

      return (
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld>` +
        `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FAF9F6"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
        `<p:spTree>` +
        `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
        `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
        // Верхняя акцентная полоса
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="AccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="180000"/></a:xfrm>` +
        `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="3D5AFE"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>` +
        // Заголовок
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="822960" y="1650000"/><a:ext cx="10546080" cy="1800000"/></a:xfrm>` +
        `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
        `<p:txBody><a:bodyPr wrap="square" anchor="b"/><a:lstStyle/>` +
        `<a:p><a:pPr algn="l"/>${buildPptxRunsXml(titleText, 4000, "1C1B1F", true)}</a:p>` +
        `</p:txBody></p:sp>` +
        // Подзаголовок / тезисы
        (subParas
          ? `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Subtitle"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
            `<p:spPr><a:xfrm><a:off x="822960" y="3650000"/><a:ext cx="10546080" cy="2300000"/></a:xfrm>` +
            `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
            `<p:txBody><a:bodyPr wrap="square" anchor="t"/><a:lstStyle/>${subParas}</p:txBody></p:sp>`
          : "") +
        // Номер слайда
        `<p:sp><p:nvSpPr><p:cNvPr id="5" name="SlideNumber"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="10200000" y="6350000"/><a:ext cx="1400000" cy="320000"/></a:xfrm>` +
        `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
        `<p:txBody><a:bodyPr wrap="none" anchor="ctr"/><a:lstStyle/>` +
        `<a:p><a:pPr algn="r"/>${buildPptxRunsXml(`1 / ${totalSlides}`, 1100, "79747E", false)}</a:p>` +
        `</p:txBody></p:sp>` +
        `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
      );
    }

    const bodyFontSz = bodyLines.length > 7 ? 1500 : bodyLines.length > 5 ? 1650 : 1850;
    const bodyParas = bodyLines.length
      ? bodyLines
          .map(
            (line) =>
              `<a:p>` +
              `<a:pPr marL="285750" indent="-228600"><a:lnSpc><a:spcPct val="130000"/></a:lnSpc><a:spcAft><a:spcPts val="900"/></a:spcAft>` +
              `<a:buClr><a:srgbClr val="3D5AFE"/></a:buClr><a:buChar char="•"/>` +
              `</a:pPr>` +
              buildPptxRunsXml(line, bodyFontSz, "2B2930", false) +
              `</a:p>`
          )
          .join("")
      : `<a:p><a:endParaRPr lang="ru-RU"/></a:p>`;

    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld>` +
      `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FAF9F6"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
      `<p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      // Заголовок слайда
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="731520" y="457200"/><a:ext cx="10728960" cy="914400"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/>` +
      `<a:p><a:pPr algn="l"/>${buildPptxRunsXml(titleText, 2800, "1C1B1F", true)}</a:p>` +
      `</p:txBody></p:sp>` +
      // Акцентный разделитель
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Divider"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="731520" y="1430000"/><a:ext cx="1800000" cy="45000"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="3D5AFE"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>` +
      // Тело слайда
      `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="731520" y="1700000"/><a:ext cx="10728960" cy="4450000"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="square" anchor="t"/><a:lstStyle/>${bodyParas}</p:txBody></p:sp>` +
      // Номер слайда
      `<p:sp><p:nvSpPr><p:cNvPr id="5" name="SlideNumber"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="10200000" y="6350000"/><a:ext cx="1400000" cy="320000"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="none" anchor="ctr"/><a:lstStyle/>` +
      `<a:p><a:pPr algn="r"/>${buildPptxRunsXml(`${slideIdx + 1} / ${totalSlides}`, 1100, "79747E", false)}</a:p>` +
      `</p:txBody></p:sp>` +
      `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    );
  }

  function buildPptxBlob(rawOrSlides, deckTitle = "Презентация") {
    const slides = Array.isArray(rawOrSlides) ? rawOrSlides : parseMarkdownSlides(rawOrSlides);
    const list = slides.length ? slides : [{ title: deckTitle || "Презентация", body: [] }];

    const slideOverrides = list
      .map(
        (_, i) =>
          `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
      )
      .join("");

    const contentTypes =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
      `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
      `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      slideOverrides +
      `</Types>`;

    const rootRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `</Relationships>`;

    const sldIdList = list
      .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`)
      .join("");

    const presentationXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1">` +
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${sldIdList}</p:sldIdLst>` +
      `<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>` +
      `<p:notesSz cx="6858000" cy="9144000"/>` +
      `</p:presentation>`;

    const presRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
      list
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`
        )
        .join("") +
      `</Relationships>`;

    const slideMasterXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
      `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
      `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
      `</p:sldMaster>`;

    const slideMasterRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`;

    const slideLayoutXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">` +
      `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

    const slideLayoutRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
      `</Relationships>`;

    const themeXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Aezakami">` +
      `<a:themeElements>` +
      `<a:clrScheme name="Aezakami">` +
      `<a:dk1><a:srgbClr val="1C1B1F"/></a:dk1><a:lt1><a:srgbClr val="FAF9F6"/></a:lt1>` +
      `<a:dk2><a:srgbClr val="49454F"/></a:dk2><a:lt2><a:srgbClr val="F3F1EC"/></a:lt2>` +
      `<a:accent1><a:srgbClr val="3D5AFE"/></a:accent1><a:accent2><a:srgbClr val="5C6BC0"/></a:accent2>` +
      `<a:accent3><a:srgbClr val="26A69A"/></a:accent3><a:accent4><a:srgbClr val="FF7043"/></a:accent4>` +
      `<a:accent5><a:srgbClr val="AB47BC"/></a:accent5><a:accent6><a:srgbClr val="78909C"/></a:accent6>` +
      `<a:hlink><a:srgbClr val="3D5AFE"/></a:hlink><a:folHlink><a:srgbClr val="5E35B1"/></a:folHlink>` +
      `</a:clrScheme>` +
      `<a:fontScheme name="Aezakami">` +
      `<a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
      `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
      `</a:fontScheme>` +
      `<a:fmtScheme name="Aezakami">` +
      `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
      `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
      `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
      `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
      `</a:fmtScheme></a:themeElements></a:theme>`;

    const slideRelXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `</Relationships>`;

    const entries = [
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rootRels },
      { name: "ppt/presentation.xml", data: presentationXml },
      { name: "ppt/_rels/presentation.xml.rels", data: presRels },
      { name: "ppt/slideMasters/slideMaster1.xml", data: slideMasterXml },
      { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: slideMasterRels },
      { name: "ppt/slideLayouts/slideLayout1.xml", data: slideLayoutXml },
      { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: slideLayoutRels },
      { name: "ppt/theme/theme1.xml", data: themeXml },
    ];

    list.forEach((slide, i) => {
      entries.push({
        name: `ppt/slides/slide${i + 1}.xml`,
        data: buildPptxSlideXml(slide, i, list.length),
      });
      entries.push({
        name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
        data: slideRelXml,
      });
    });

    const zipBytes = buildZipBytes(entries);
    return new Blob([zipBytes], {
      type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
  }

  /* ---------- Генератор настоящих .docx (OOXML) ---------- */
  function buildDocxRunsXml(text, extraOpts = {}) {
    return parseInlineRuns(text)
      .map((r) => {
        const props = [];
        if (extraOpts.bold || r.bold) props.push("<w:b/>");
        if (extraOpts.italic || r.italic) props.push("<w:i/>");
        if (r.code) {
          props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>');
        }
        if (extraOpts.color) {
          props.push(`<w:color w:val="${extraOpts.color}"/>`);
        }
        const rPr = props.length ? `<w:rPr>${props.join("")}</w:rPr>` : "";
        return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(r.text)}</w:t></w:r>`;
      })
      .join("");
  }

  function buildDocxTableXml(headers, rows) {
    const allRows = [headers, ...rows];
    const colCount = Math.max(1, ...allRows.map((r) => r.length));
    const cellW = Math.floor(9000 / colCount);
    const tblXmlRows = allRows
      .map((row, rIdx) => {
        const isHead = rIdx === 0;
        const cells = [];
        for (let c = 0; c < colCount; c++) {
          const val = String(row[c] || "").trim();
          const shd = isHead ? '<w:shd w:val="clear" w:color="auto" w:fill="F2EFEA"/>' : "";
          cells.push(
            `<w:tc><w:tcPr><w:tcW w:w="${cellW}" w:type="dxa"/>${shd}` +
              `<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tcMar>` +
              `</w:tcPr><w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>${buildDocxRunsXml(val, { bold: isHead })}</w:p></w:tc>`
          );
        }
        return `<w:tr>${cells.join("")}</w:tr>`;
      })
      .join("");

    return (
      `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/>` +
      `<w:tblBorders>` +
      `<w:top w:val="single" w:sz="4" w:space="0" w:color="D6D3CE"/>` +
      `<w:left w:val="single" w:sz="4" w:space="0" w:color="D6D3CE"/>` +
      `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D6D3CE"/>` +
      `<w:right w:val="single" w:sz="4" w:space="0" w:color="D6D3CE"/>` +
      `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E4E1DC"/>` +
      `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E4E1DC"/>` +
      `</w:tblBorders></w:tblPr>${tblXmlRows}</w:tbl>` +
      `<w:p><w:pPr><w:spacing w:before="0" w:after="120"/></w:pPr></w:p>`
    );
  }

  function buildDocxBlob(markdownText, docTitle = "Документ") {
    const lines = String(markdownText || "").replace(/\r\n/g, "\n").split("\n");
    const bodyParts = [];
    let i = 0;

    const splitMdRow = (line) =>
      line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
    const isMdTableSep = (line) => {
      const cells = splitMdRow(line);
      return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
    };

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line.trim())) {
        bodyParts.push(
          `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D6D3CE"/></w:pBdr><w:spacing w:before="120" w:after="160"/></w:pPr></w:p>`
        );
        i += 1;
        continue;
      }
      const hm = line.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        const lvl = Math.min(3, hm[1].length);
        bodyParts.push(
          `<w:p><w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr>${buildDocxRunsXml(hm[2].trim())}</w:p>`
        );
        i += 1;
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && isMdTableSep(lines[i + 1])) {
        const headers = splitMdRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(splitMdRow(lines[i]));
          i += 1;
        }
        bodyParts.push(buildDocxTableXml(headers, rows));
        continue;
      }
      if (/^>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^>\s?/, "").trim());
          i += 1;
        }
        bodyParts.push(
          `<w:p><w:pPr><w:ind w:left="420"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="3D5AFE"/></w:pBdr><w:spacing w:before="80" w:after="120"/></w:pPr>` +
            buildDocxRunsXml(qLines.join(" "), { italic: true, color: "49454F" }) +
            `</w:p>`
        );
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const text = line.replace(/^\s*[-*+]\s+/, "").trim();
        bodyParts.push(
          `<w:p><w:pPr><w:ind w:left="420" w:hanging="220"/><w:spacing w:before="40" w:after="60"/></w:pPr>` +
            `<w:r><w:t xml:space="preserve">• </w:t></w:r>${buildDocxRunsXml(text)}</w:p>`
        );
        i += 1;
        continue;
      }
      const olMatch = line.match(/^\s*(\d+\.)\s+(.+)$/);
      if (olMatch) {
        bodyParts.push(
          `<w:p><w:pPr><w:ind w:left="420" w:hanging="260"/><w:spacing w:before="40" w:after="60"/></w:pPr>` +
            `<w:r><w:t xml:space="preserve">${escapeXml(olMatch[1])} </w:t></w:r>${buildDocxRunsXml(olMatch[2].trim())}</w:p>`
        );
        i += 1;
        continue;
      }
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^(\*{3,}|-{3,}|_{3,})\s*$/.test(lines[i].trim())
      ) {
        paraLines.push(lines[i].trim());
        i += 1;
      }
      bodyParts.push(
        `<w:p><w:pPr><w:spacing w:before="0" w:after="140" w:line="276" w:lineRule="auto"/></w:pPr>${buildDocxRunsXml(paraLines.join(" "))}</w:p>`
      );
    }

    if (!bodyParts.length) {
      bodyParts.push(`<w:p><w:r><w:t>${escapeXml(docTitle || "Документ")}</w:t></w:r></w:p>`);
    }

    const contentTypes =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
      `</Types>`;

    const rootRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`;

    const docRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      `</Relationships>`;

    const stylesXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:docDefaults><w:rPrDefault><w:rPr>` +
      `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>` +
      `<w:sz w:val="22"/><w:szCs w:val="22"/><w:color w:val="1C1B1F"/>` +
      `</w:rPr></w:rPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
      `<w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="1C1B1F"/></w:rPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>` +
      `<w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="2B2930"/></w:rPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>` +
      `<w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="3D5AFE"/></w:rPr></w:style>` +
      `</w:styles>`;

    const documentXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body>${bodyParts.join("")}` +
      `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1417"/></w:sectPr>` +
      `</w:body></w:document>`;

    const zipBytes = buildZipBytes([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rootRels },
      { name: "word/_rels/document.xml.rels", data: docRels },
      { name: "word/styles.xml", data: stylesXml },
      { name: "word/document.xml", data: documentXml },
    ]);

    return new Blob([zipBytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }

  /* ---------- Универсальный M3 Expressive рендер внутри preview ---------- */
  function renderTableView(container, sheets) {
    const safeSheets = Array.isArray(sheets) && sheets.length ? sheets : [{ name: "Таблица", rows: [] }];
    let activeIdx = 0;
    let query = "";

    container.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "preview-rich-shell preview-table-shell";

    const bar = document.createElement("div");
    bar.className = "preview-subbar";

    const tabsWrap = document.createElement("div");
    tabsWrap.className = "preview-sheet-tabs";
    tabsWrap.hidden = safeSheets.length <= 1;

    const searchWrap = document.createElement("div");
    searchWrap.className = "preview-search-wrap";
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "preview-search-input";
    searchInput.placeholder = "Фильтр по таблице…";
    searchInput.setAttribute("aria-label", "Фильтр по таблице");
    searchWrap.appendChild(searchInput);

    const stats = document.createElement("span");
    stats.className = "preview-stats-pill";

    bar.append(tabsWrap, searchWrap, stats);

    const scroll = document.createElement("div");
    scroll.className = "preview-table-scroll";

    shell.append(bar, scroll);
    container.appendChild(shell);

    const draw = () => {
      tabsWrap.innerHTML = "";
      safeSheets.forEach((sh, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `preview-sheet-tab${i === activeIdx ? " active" : ""}`;
        b.textContent = sh.name;
        b.addEventListener("click", () => {
          activeIdx = i;
          draw();
        });
        tabsWrap.appendChild(b);
      });

      const sheet = safeSheets[activeIdx] || { rows: [] };
      const allRows = sheet.rows || [];
      if (!allRows.length) {
        stats.textContent = "Пусто";
        scroll.innerHTML = `<div class="preview-empty">В таблице пока нет данных.</div>`;
        return;
      }

      const header = allRows[0];
      const bodyRows = allRows.slice(1);
      const q = query.trim().toLowerCase();
      const filtered = q
        ? bodyRows.filter((r) => r.some((c) => String(c || "").toLowerCase().includes(q)))
        : bodyRows;

      stats.textContent = `${filtered.length} стр. · ${header.length} кол.`;

      const thead = `<thead><tr>${header.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${filtered
        .slice(0, 500)
        .map((r) => `<tr>${header.map((_, ci) => `<td>${escapeHtml(r[ci] || "")}</td>`).join("")}</tr>`)
        .join("")}</tbody>`;
      scroll.innerHTML = `<table class="preview-data-table">${thead}${tbody}</table>`;
    };

    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      draw();
    });

    draw();
  }

  function renderSlidesView(container, slides) {
    const list = Array.isArray(slides) && slides.length ? slides : [];
    container.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "preview-rich-shell preview-slides-shell";

    if (!list.length) {
      shell.innerHTML = `<div class="preview-empty">В презентации не найдено текстовых слайдов.</div>`;
      container.appendChild(shell);
      return;
    }

    let current = 0;

    const stage = document.createElement("div");
    stage.className = "preview-slide-stage";

    const card = document.createElement("article");
    card.className = "preview-slide-card";
    stage.appendChild(card);

    const nav = document.createElement("div");
    nav.className = "preview-slide-nav";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "btn btn-tonal preview-slide-btn preview-slide-btn-prev";
    prevBtn.setAttribute("aria-label", "Предыдущий слайд");
    prevBtn.innerHTML = `<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg><span>Назад</span>`;

    const counter = document.createElement("span");
    counter.className = "preview-slide-counter";
    counter.setAttribute("aria-live", "polite");

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn btn-tonal preview-slide-btn preview-slide-btn-next";
    nextBtn.setAttribute("aria-label", "Следующий слайд");
    nextBtn.innerHTML = `<span>Вперёд</span><svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>`;

    const progressTrack = document.createElement("div");
    progressTrack.className = "preview-slide-progress";
    const progressFill = document.createElement("div");
    progressFill.className = "preview-slide-progress-fill";
    progressTrack.appendChild(progressFill);

    nav.append(prevBtn, counter, nextBtn);
    shell.append(stage, progressTrack, nav);
    container.appendChild(shell);

    const drawSlide = () => {
      const s = list[current];
      const bodyHtml = s.body.length
        ? `<ul class="preview-slide-list">${s.body.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
        : "";
      card.innerHTML =
        `<div class="preview-slide-badge">Слайд ${current + 1} из ${list.length}</div>` +
        `<h2 class="preview-slide-title">${escapeHtml(s.title)}</h2>` +
        bodyHtml;
      counter.textContent = `${current + 1} / ${list.length}`;
      prevBtn.disabled = current <= 0;
      nextBtn.disabled = current >= list.length - 1;
      progressFill.style.width = `${((current + 1) / list.length) * 100}%`;
    };

    prevBtn.addEventListener("click", () => {
      if (current > 0) {
        current -= 1;
        drawSlide();
      }
    });
    nextBtn.addEventListener("click", () => {
      if (current < list.length - 1) {
        current += 1;
        drawSlide();
      }
    });

    const onKey = (e) => {
      if (!shell.isConnected) {
        document.removeEventListener("keydown", onKey);
        return;
      }
      if (e.key === "ArrowLeft" && current > 0) {
        current -= 1;
        drawSlide();
      } else if (e.key === "ArrowRight" && current < list.length - 1) {
        current += 1;
        drawSlide();
      }
    };
    document.addEventListener("keydown", onKey);

    drawSlide();
  }

  function renderDocumentView(container, data) {
    container.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "preview-rich-shell preview-doc-shell";

    const paper = document.createElement("article");
    paper.className = "preview-doc-paper";

    if (data.kind === "docx" && Array.isArray(data.blocks)) {
      if (!data.blocks.length) {
        paper.innerHTML = `<div class="preview-empty">Документ пуст или содержит только изображения.</div>`;
      } else {
        let html = "";
        let inList = false;
        for (const b of data.blocks) {
          if (b.type === "li") {
            if (!inList) {
              html += "<ul>";
              inList = true;
            }
            html += `<li>${escapeHtml(b.text)}</li>`;
          } else {
            if (inList) {
              html += "</ul>";
              inList = false;
            }
            if (b.type === "h1" || b.type === "h2" || b.type === "h3" || b.type === "p") {
              html += `<${b.type}>${escapeHtml(b.text)}</${b.type}>`;
            } else if (b.type === "table" && Array.isArray(b.rows)) {
              const head = b.rows[0] || [];
              const rest = b.rows.slice(1);
              html +=
                `<div class="preview-table-scroll"><table class="preview-data-table">` +
                `<thead><tr>${head.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>` +
                `<tbody>${rest.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody>` +
                `</table></div>`;
            }
          }
        }
        if (inList) html += "</ul>";
        paper.innerHTML = html;
      }
    } else if (data.kind === "markdown" && window.QChatMarkdown?.renderMarkdown) {
      paper.innerHTML = window.QChatMarkdown.renderMarkdown(data.text || "", { streaming: false });
    } else {
      paper.innerHTML = `<pre class="preview-plain-pre">${escapeHtml(data.text || "")}</pre>`;
    }

    shell.appendChild(paper);
    container.appendChild(shell);
  }

  function bytesToBase64(u8) {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function renderPdfView(container, blobUrl, filename, options = {}) {
    container.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "preview-rich-shell preview-pdf-shell";
    const safeName = filename || "Документ PDF";
    const bridge = typeof window !== "undefined" ? window.AndroidAgentBridge : null;
    const hasNativePdf = Boolean(
      bridge &&
      typeof bridge.openPdfPreview === "function" &&
      typeof bridge.renderPdfPage === "function" &&
      typeof bridge.closePdfPreview === "function"
    );

    let cleanupFn = null;
    const handleOpenExternal = async () => {
      if (typeof options.onOpenExternal === "function") {
        await options.onOpenExternal();
        return;
      }
      if (blobUrl) window.open(blobUrl, "_blank", "noopener,noreferrer");
    };

    const renderFallbackCard = (subtitle, allowTextFallback = true) => {
      shell.innerHTML = "";
      const card = document.createElement("div");
      card.className = "preview-pdf-mobile-card";
      card.innerHTML =
        `<div class="preview-pdf-icon" aria-hidden="true">` +
        `<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>` +
        `<line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg></div>` +
        `<h3>${escapeHtml(safeName)}</h3>` +
        `<p>${escapeHtml(subtitle)}</p>`;

      const actions = document.createElement("div");
      actions.className = "preview-pdf-mobile-actions";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-primary";
      openBtn.textContent = "Открыть PDF";
      openBtn.addEventListener("click", () => { void handleOpenExternal(); });
      actions.appendChild(openBtn);
      card.appendChild(actions);
      shell.appendChild(card);

      const plainText = String(options.plainText || "").trim();
      if (allowTextFallback && plainText) {
        const textWrap = document.createElement("article");
        textWrap.className = "preview-doc-paper preview-pdf-text-fallback";
        textWrap.innerHTML =
          `<div class="preview-pdf-text-label">Извлечённый текст</div>` +
          `<pre class="preview-plain-pre">${escapeHtml(plainText)}</pre>`;
        shell.appendChild(textWrap);
      }
    };

    if (hasNativePdf) {
      const loading = document.createElement("div");
      loading.className = "preview-empty";
      loading.textContent = "Открываю PDF…";
      shell.appendChild(loading);
      container.appendChild(shell);

      let disposed = false;
      let sessionId = "";
      let observer = null;
      cleanupFn = () => {
        disposed = true;
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        if (sessionId) {
          const sid = sessionId;
          sessionId = "";
          try { bridge.closePdfPreview(sid); } catch {}
        }
      };

      (async () => {
        try {
          let bytes = options.pdfBytes instanceof Uint8Array ? options.pdfBytes : null;
          if ((!bytes || !bytes.byteLength) && blobUrl) {
            const resp = await fetch(blobUrl);
            if (resp.ok) bytes = new Uint8Array(await resp.arrayBuffer());
          }
          if (disposed) return;
          if (!bytes || !bytes.byteLength) {
            renderFallbackCard("Открой файл в системном просмотрщике кнопкой ниже.");
            return;
          }
          const b64 = bytesToBase64(bytes);
          const rawSession = bridge.openPdfPreview(b64);
          if (disposed) return;
          const parsed = rawSession ? JSON.parse(rawSession) : null;
          const pageCount = Number(parsed?.pageCount || 0);
          if (!parsed?.id || pageCount <= 0) {
            renderFallbackCard("Не удалось отрендерить страницы PDF. Открой файл в системном просмотрщике.");
            return;
          }
          sessionId = String(parsed.id);

          shell.innerHTML = "";
          const toolbar = document.createElement("div");
          toolbar.className = "preview-subbar preview-pdf-toolbar";
          const counter = document.createElement("span");
          counter.className = "preview-stats-pill";
          counter.textContent = pageCount === 1 ? "1 страница" : `${pageCount} стр.`;
          const openSysBtn = document.createElement("button");
          openSysBtn.type = "button";
          openSysBtn.className = "btn btn-tonal preview-pdf-open-btn";
          openSysBtn.textContent = "Открыть в приложении";
          openSysBtn.addEventListener("click", () => { void handleOpenExternal(); });
          toolbar.append(counter, openSysBtn);

          const pagesScroll = document.createElement("div");
          pagesScroll.className = "preview-pdf-pages";
          shell.append(toolbar, pagesScroll);

          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const targetWidth = Math.round(Math.min(1280, Math.max(480, (container.clientWidth || 390) * dpr)));
          const maxInlinePages = Math.min(pageCount, 80);

          const renderOnePage = (pageIdx, slot) => {
            if (disposed || !sessionId || slot.dataset.loaded === "1") return;
            slot.dataset.loaded = "1";
            requestAnimationFrame(() => {
              if (disposed || !sessionId) return;
              try {
                const dataUrl = bridge.renderPdfPage(sessionId, pageIdx, targetWidth);
                if (disposed) return;
                if (dataUrl) {
                  const img = document.createElement("img");
                  img.className = "preview-pdf-page-img";
                  img.src = dataUrl;
                  img.alt = `Страница ${pageIdx + 1}`;
                  slot.replaceChildren(img);
                } else {
                  slot.textContent = `Не удалось показать страницу ${pageIdx + 1}`;
                }
              } catch {
                slot.textContent = `Не удалось показать страницу ${pageIdx + 1}`;
              }
            });
          };

          const slots = [];
          for (let p = 0; p < maxInlinePages; p++) {
            const pageWrap = document.createElement("div");
            pageWrap.className = "preview-pdf-page-wrap";
            const slot = document.createElement("div");
            slot.className = "preview-pdf-page-slot";
            slot.dataset.pageIndex = String(p);
            slot.textContent = `Страница ${p + 1}…`;
            const badge = document.createElement("span");
            badge.className = "preview-pdf-page-num";
            badge.textContent = `${p + 1} / ${pageCount}`;
            pageWrap.append(slot, badge);
            pagesScroll.appendChild(pageWrap);
            slots.push(slot);
          }

          if (pageCount > maxInlinePages) {
            const moreNote = document.createElement("div");
            moreNote.className = "preview-pdf-more-note";
            moreNote.textContent = `Показаны первые ${maxInlinePages} страниц из ${pageCount}. Полный файл можно открыть в системном приложении.`;
            pagesScroll.appendChild(moreNote);
          }

          // Render first 2 pages right away, rest lazily on scroll
          for (let p = 0; p < Math.min(2, slots.length); p++) {
            renderOnePage(p, slots[p]);
          }
          if (slots.length > 2 && typeof IntersectionObserver !== "undefined") {
            observer = new IntersectionObserver(
              (entries) => {
                for (const entry of entries) {
                  if (!entry.isIntersecting) continue;
                  const idx = Number(entry.target.dataset.pageIndex);
                  if (Number.isFinite(idx)) renderOnePage(idx, entry.target);
                  observer?.unobserve(entry.target);
                }
              },
              { root: pagesScroll, rootMargin: "320px 0px" }
            );
            for (let p = 2; p < slots.length; p++) {
              observer.observe(slots[p]);
            }
          } else {
            for (let p = 2; p < slots.length; p++) {
              renderOnePage(p, slots[p]);
            }
          }
        } catch {
          if (!disposed) {
            renderFallbackCard("Открой файл в системном просмотрщике кнопкой ниже.");
          }
        }
      })();

      return cleanupFn;
    }

    const isMobileUa = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    if (!isMobileUa && blobUrl) {
      const frame = document.createElement("iframe");
      frame.className = "preview-pdf-frame";
      frame.src = blobUrl;
      frame.title = safeName;
      shell.appendChild(frame);
    } else {
      renderFallbackCard("Открой PDF в системном просмотрщике кнопкой ниже.");
    }
    container.appendChild(shell);
    return cleanupFn;
  }

  /* ---------- Чисто-JS извлечение текста из PDF (без CDN) ---------- */
  const PDF_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
  const PDF_MAX_TEXT_CHARS = 180_000;

  async function pdfDecompressStream(bytes, format) {
    if (typeof DecompressionStream === "undefined") return null;
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > PDF_MAX_DECOMPRESSED_BYTES) {
          try { reader.cancel(); } catch {}
          return null;
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    } catch {
      return null;
    }
  }

  function decodeUtf16BeBytes(bytes) {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }

  function decodeHexToCodePoints(hexStr) {
    const clean = hexStr.replace(/\s+/g, "");
    const padded = clean.length % 2 === 1 ? clean + "0" : clean;
    const bytes = new Uint8Array(padded.length / 2);
    for (let i = 0; i < padded.length; i += 2) {
      bytes[i >> 1] = parseInt(padded.slice(i, i + 2), 16) || 0;
    }
    return bytes;
  }

  function decodeHexToUnicode(hexStr) {
    const bytes = decodeHexToCodePoints(hexStr);
    if (bytes.length >= 2 && bytes.length % 2 === 0) {
      return decodeUtf16BeBytes(bytes);
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function parseToUnicodeCMap(cmapText) {
    const map = new Map();
    if (!cmapText || (!cmapText.includes("beginbfchar") && !cmapText.includes("beginbfrange"))) {
      return map;
    }
    const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
    let m;
    while ((m = bfCharRe.exec(cmapText)) !== null) {
      const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      let p;
      while ((p = pairRe.exec(m[1])) !== null) {
        const key = p[1].toUpperCase();
        map.set(key, decodeHexToUnicode(p[2]));
      }
    }
    const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = bfRangeRe.exec(cmapText)) !== null) {
      const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
      let r;
      while ((r = lineRe.exec(m[1])) !== null) {
        const startHex = r[1].toUpperCase();
        const endHex = r[2].toUpperCase();
        const width = startHex.length;
        const startVal = parseInt(startHex, 16);
        const endVal = parseInt(endHex, 16);
        if (!Number.isFinite(startVal) || !Number.isFinite(endVal) || endVal < startVal || endVal - startVal > 2048) {
          continue;
        }
        if (r[3]) {
          let dstVal = parseInt(r[3], 16);
          const dstWidth = r[3].length;
          for (let code = startVal; code <= endVal; code++, dstVal++) {
            const key = code.toString(16).toUpperCase().padStart(width, "0");
            const valHex = dstVal.toString(16).toUpperCase().padStart(dstWidth, "0");
            map.set(key, decodeHexToUnicode(valHex));
          }
        } else if (r[4]) {
          const items = Array.from(r[4].matchAll(/<([0-9a-fA-F]+)>/g)).map((x) => x[1]);
          for (let i = 0; i < items.length && startVal + i <= endVal; i++) {
            const key = (startVal + i).toString(16).toUpperCase().padStart(width, "0");
            map.set(key, decodeHexToUnicode(items[i]));
          }
        }
      }
    }
    return map;
  }

  function decodePdfLiteralBytes(raw, cmap) {
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const ch = raw.charCodeAt(i);
      if (ch === 92 /* \ */ && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === "n") { out.push(10); i++; }
        else if (next === "r") { out.push(13); i++; }
        else if (next === "t") { out.push(9); i++; }
        else if (next === "b") { out.push(8); i++; }
        else if (next === "f") { out.push(12); i++; }
        else if (next === "(" || next === ")" || next === "\\") { out.push(next.charCodeAt(0)); i++; }
        else if (next === "\r" || next === "\n") {
          i++;
          if (next === "\r" && raw[i + 1] === "\n") i++;
        } else if (next >= "0" && next <= "7") {
          let oct = next;
          i++;
          if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") { oct += raw[++i]; }
          if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") { oct += raw[++i]; }
          out.push(parseInt(oct, 8) & 0xff);
        } else {
          out.push(next.charCodeAt(0));
          i++;
        }
      } else {
        out.push(ch & 0xff);
      }
    }
    if (out.length >= 2 && out[0] === 0xfe && out[1] === 0xff) {
      return decodeUtf16BeBytes(out.slice(2));
    }
    if (cmap && cmap.size > 0) {
      let decoded = "";
      let matched = false;
      for (let i = 0; i < out.length; ) {
        if (i + 1 < out.length) {
          const hex2 = out[i].toString(16).toUpperCase().padStart(2, "0") +
                       out[i + 1].toString(16).toUpperCase().padStart(2, "0");
          if (cmap.has(hex2)) {
            decoded += cmap.get(hex2);
            matched = true;
            i += 2;
            continue;
          }
        }
        const hex1 = out[i].toString(16).toUpperCase().padStart(2, "0");
        if (cmap.has(hex1)) {
          decoded += cmap.get(hex1);
          matched = true;
        } else {
          decoded += String.fromCharCode(out[i]);
        }
        i += 1;
      }
      if (matched) return decoded;
    }
    let s = "";
    for (let i = 0; i < out.length; i++) s += String.fromCharCode(out[i]);
    return s;
  }

  function decodePdfHexString(hex, cmap) {
    const clean = hex.replace(/\s+/g, "").toUpperCase();
    if (!clean) return "";
    if (clean.startsWith("FEFF")) {
      return decodeUtf16BeBytes(decodeHexToCodePoints(clean.slice(4)));
    }
    if (cmap && cmap.size > 0) {
      const padded = clean.length % 2 === 1 ? clean + "0" : clean;
      let decoded = "";
      let matched = false;
      for (let i = 0; i < padded.length; ) {
        if (i + 4 <= padded.length) {
          const k4 = padded.slice(i, i + 4);
          if (cmap.has(k4)) {
            decoded += cmap.get(k4);
            matched = true;
            i += 4;
            continue;
          }
        }
        const k2 = padded.slice(i, i + 2);
        if (cmap.has(k2)) {
          decoded += cmap.get(k2);
          matched = true;
        } else {
          const byte = parseInt(k2, 16) || 0;
          if (byte >= 32 || byte === 10 || byte === 9) decoded += String.fromCharCode(byte);
        }
        i += 2;
      }
      if (matched) return decoded;
    }
    const bytes = decodeHexToCodePoints(clean);
    let s = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b >= 32 || b === 10 || b === 9) s += String.fromCharCode(b);
    }
    return s;
  }

  function extractTextFromPdfContentStream(text, cmap) {
    const parts = [];
    const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
    let bt;
    while ((bt = btRe.exec(text)) !== null) {
      const block = bt[1];
      let i = 0;
      let curLine = "";
      const flushLine = () => {
        const cleaned = curLine.replace(/[ \t]+/g, " ").trim();
        if (cleaned) parts.push(cleaned);
        curLine = "";
      };
      while (i < block.length) {
        const ch = block[i];
        if (ch === "(") {
          let depth = 1;
          let j = i + 1;
          while (j < block.length && depth > 0) {
            if (block[j] === "\\") { j += 2; continue; }
            if (block[j] === "(") depth++;
            else if (block[j] === ")") depth--;
            j++;
          }
          const rawLit = block.slice(i + 1, Math.max(i + 1, j - 1));
          const decoded = decodePdfLiteralBytes(rawLit, cmap);
          if (decoded) curLine += decoded;
          i = j;
          continue;
        }
        if (ch === "<" && block[i + 1] !== "<") {
          const end = block.indexOf(">", i + 1);
          if (end > i) {
            const hex = block.slice(i + 1, end);
            const decoded = decodePdfHexString(hex, cmap);
            if (decoded) curLine += decoded;
            i = end + 1;
            continue;
          }
        }
        if (ch === "[") {
          let j = i + 1;
          let arrBuf = "";
          while (j < block.length && block[j] !== "]") {
            const c = block[j];
            if (c === "(") {
              let depth = 1;
              let k = j + 1;
              while (k < block.length && depth > 0) {
                if (block[k] === "\\") { k += 2; continue; }
                if (block[k] === "(") depth++;
                else if (block[k] === ")") depth--;
                k++;
              }
              arrBuf += decodePdfLiteralBytes(block.slice(j + 1, Math.max(j + 1, k - 1)), cmap);
              j = k;
            } else if (c === "<" && block[j + 1] !== "<") {
              const end = block.indexOf(">", j + 1);
              if (end > j) {
                arrBuf += decodePdfHexString(block.slice(j + 1, end), cmap);
                j = end + 1;
              } else {
                j++;
              }
            } else if ((c === "-" || (c >= "0" && c <= "9")) && block[j - 1] !== "\\") {
              let k = j;
              while (k < block.length && /[-+0-9.]/.test(block[k])) k++;
              const kern = parseFloat(block.slice(j, k));
              if (Number.isFinite(kern) && kern <= -180 && arrBuf && !arrBuf.endsWith(" ")) {
                arrBuf += " ";
              }
              j = k;
            } else {
              j++;
            }
          }
          if (arrBuf) curLine += arrBuf;
          i = j + 1;
          continue;
        }
        if (ch === "'" || ch === '"') {
          flushLine();
          i++;
          continue;
        }
        if ((ch === "T" && (block[i + 1] === "d" || block[i + 1] === "D" || block[i + 1] === "*" || block[i + 1] === "m")) &&
            (i === 0 || /\s/.test(block[i - 1]))) {
          if (block[i + 1] === "*" || block[i + 1] === "d" || block[i + 1] === "D") {
            if (curLine && !curLine.endsWith(" ")) curLine += " ";
          }
          flushLine();
          i += 2;
          continue;
        }
        i++;
      }
      flushLine();
    }
    return parts.join("\n");
  }

  function findBytesSubarray(haystack, needle, from = 0) {
    const nLen = needle.length;
    const limit = haystack.length - nLen;
    outer: for (let i = from; i <= limit; i++) {
      for (let j = 0; j < nLen; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  async function extractPdfTextFromBuffer(arrayBuffer) {
    if (typeof window !== "undefined" && typeof window.__aezExtractPdfText === "function") {
      try {
        const bridged = await window.__aezExtractPdfText(arrayBuffer);
        if (typeof bridged === "string" && bridged.trim()) return bridged.trim();
      } catch {
        // fallback to pure JS
      }
    }

    const u8 = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    const latin1 = new TextDecoder("latin1");
    const streamMarker = new Uint8Array([115, 116, 114, 101, 97, 109]); // "stream"
    const endMarker = new Uint8Array([101, 110, 100, 115, 116, 114, 101, 97, 109]); // "endstream"

    const decodedStreams = [];
    const globalCMap = new Map();
    let totalDecompressed = 0;
    let pos = 0;

    while (pos < u8.length && totalDecompressed < PDF_MAX_DECOMPRESSED_BYTES) {
      const sIdx = findBytesSubarray(u8, streamMarker, pos);
      if (sIdx < 0) break;
      const prevByte = sIdx > 0 ? u8[sIdx - 1] : 0;
      if (prevByte === 100 /* 'd' from endstream */) {
        pos = sIdx + 6;
        continue;
      }
      let dataStart = sIdx + 6;
      if (u8[dataStart] === 13 && u8[dataStart + 1] === 10) dataStart += 2;
      else if (u8[dataStart] === 10 || u8[dataStart] === 13) dataStart += 1;
      else {
        pos = sIdx + 6;
        continue;
      }

      const eIdx = findBytesSubarray(u8, endMarker, dataStart);
      if (eIdx < 0) break;
      let dataEnd = eIdx;
      if (dataEnd > dataStart && u8[dataEnd - 1] === 10) dataEnd--;
      if (dataEnd > dataStart && u8[dataEnd - 1] === 13) dataEnd--;

      const dictStart = Math.max(0, sIdx - 512);
      const dict = latin1.decode(u8.subarray(dictStart, sIdx));
      pos = eIdx + 9;

      // Пропускаем бинарные/не-текстовые потоки для экономии ОЗУ
      if (/\/Subtype\s*\/Image\b|\/FontFile[23]?\b|\/Type\s*\/Metadata\b|\/DCTDecode\b|\/JPXDecode\b|\/CCITTFaxDecode\b/i.test(dict)) {
        continue;
      }

      const rawSlice = u8.subarray(dataStart, dataEnd);
      if (rawSlice.byteLength === 0) continue;

      let streamBytes = null;
      if (/\/FlateDecode\b|\/Fl\b/.test(dict)) {
        streamBytes = await pdfDecompressStream(rawSlice, "deflate");
        if (!streamBytes) {
          streamBytes = await pdfDecompressStream(rawSlice, "deflate-raw");
        }
      } else {
        streamBytes = rawSlice;
      }
      if (!streamBytes || streamBytes.byteLength === 0) continue;

      totalDecompressed += streamBytes.byteLength;
      if (totalDecompressed > PDF_MAX_DECOMPRESSED_BYTES) break;

      const text = latin1.decode(streamBytes);
      if (text.includes("beginbfchar") || text.includes("beginbfrange")) {
        const parsed = parseToUnicodeCMap(text);
        for (const [k, v] of parsed.entries()) {
          if (!globalCMap.has(k)) globalCMap.set(k, v);
        }
        continue;
      }
      if (/\bBT\b/.test(text) && /\bET\b/.test(text)) {
        decodedStreams.push(text);
      }
    }

    const pagesText = [];
    let totalChars = 0;
    for (const content of decodedStreams) {
      const extracted = extractTextFromPdfContentStream(content, globalCMap).trim();
      if (!extracted) continue;
      pagesText.push(extracted);
      totalChars += extracted.length;
      if (totalChars >= PDF_MAX_TEXT_CHARS) break;
    }

    return pagesText
      .join("\n\n")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .slice(0, PDF_MAX_TEXT_CHARS)
      .trim();
  }

  async function parseUploadedFileForPreview(file) {
    const name = file.name || "file";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const mime = file.type || "";

    if (ext === "pdf" || mime === "application/pdf") {
      const buf = await file.arrayBuffer();
      const plainText = await extractPdfTextFromBuffer(buf);
      const blobUrl = URL.createObjectURL(file);
      return {
        previewKind: "pdf",
        blobUrl,
        plainText,
        pdfBytes: new Uint8Array(buf),
        previewData: { filename: name },
      };
    }

    if (ext === "docx") {
      const buf = await file.arrayBuffer();
      const parsed = await parseDocxBuffer(buf);
      return {
        previewKind: "document",
        plainText: parsed.plainText,
        previewData: { kind: "docx", blocks: parsed.blocks, text: parsed.plainText },
      };
    }

    if (ext === "pptx") {
      const buf = await file.arrayBuffer();
      const parsed = await parsePptxBuffer(buf);
      return {
        previewKind: "slides",
        plainText: parsed.plainText,
        previewData: { slides: parsed.slides },
      };
    }

    if (ext === "xlsx") {
      const buf = await file.arrayBuffer();
      const parsed = await parseXlsxBuffer(buf);
      return {
        previewKind: "table",
        plainText: parsed.plainText,
        previewData: { sheets: parsed.sheets },
      };
    }

    return null;
  }

  window.QChatPreview = {
    parseCsvText,
    parseMarkdownSlides,
    parseUploadedFileForPreview,
    extractPdfTextFromBuffer,
    buildPptxBlob,
    buildDocxBlob,
    renderTableView,
    renderSlidesView,
    renderDocumentView,
    renderPdfView,
  };
})();
