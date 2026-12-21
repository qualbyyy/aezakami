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
    const chunks = clean.split(/\n\s*---+\s*\n/).map((s) => s.trim()).filter(Boolean);
    return chunks.map((chunk, idx) => {
      const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
      let title = `Слайд ${idx + 1}`;
      let rest = lines;
      if (lines[0] && /^#{1,3}\s+/.test(lines[0])) {
        title = lines[0].replace(/^#{1,3}\s+/, "").trim();
        rest = lines.slice(1);
      } else if (lines[0]) {
        title = lines[0].replace(/^[-*+]\s+/, "").trim();
        rest = lines.slice(1);
      }
      return {
        index: idx + 1,
        title,
        body: rest.map((l) => l.replace(/^[-*+]\s+/, "")),
      };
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
    prevBtn.className = "btn btn-tonal preview-slide-btn";
    prevBtn.innerHTML = `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg><span>Назад</span>`;

    const counter = document.createElement("span");
    counter.className = "preview-slide-counter";

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn btn-tonal preview-slide-btn";
    nextBtn.innerHTML = `<span>Вперёд</span><svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`;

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

  function renderPdfView(container, blobUrl, filename) {
    container.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "preview-rich-shell preview-pdf-shell";

    const isMobileUa = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    if (!isMobileUa) {
      const frame = document.createElement("iframe");
      frame.className = "preview-pdf-frame";
      frame.src = blobUrl;
      frame.title = filename || "PDF";
      shell.appendChild(frame);
    } else {
      const card = document.createElement("div");
      card.className = "preview-pdf-mobile-card";
      card.innerHTML =
        `<div class="preview-pdf-icon" aria-hidden="true">` +
        `<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>` +
        `<line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg></div>` +
        `<h3>${escapeHtml(filename || "Документ PDF")}</h3>` +
        `<p>Мобильный браузер открывает PDF в системном просмотрщике — нажми кнопку ниже.</p>` +
        `<a class="btn btn-primary" href="${escapeHtml(blobUrl)}" target="_blank" rel="noopener noreferrer">Открыть PDF</a>`;
      shell.appendChild(card);
    }
    container.appendChild(shell);
  }

  async function parseUploadedFileForPreview(file) {
    const name = file.name || "file";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const mime = file.type || "";

    if (ext === "pdf" || mime === "application/pdf") {
      const blobUrl = URL.createObjectURL(file);
      return {
        previewKind: "pdf",
        blobUrl,
        plainText: "",
        previewData: { blobUrl, filename: name },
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
    renderTableView,
    renderSlidesView,
    renderDocumentView,
    renderPdfView,
  };
})();
