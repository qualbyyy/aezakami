/* ============================================================
   markdown.js — безопасный легковесный рендер Markdown без CDN.
   Поддержка: <think>, code fences с кнопкой копирования, заголовки,
   списки, цитаты, таблицы, жирный/курсив/inline-код, ссылки https/http.
   ============================================================ */
(function () {
  "use strict";

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderInline(raw) {
    const codes = [];
    const links = [];

    let text = String(raw || "").replace(/`([^`\n]+)`/g, (_, code) => {
      const id = codes.length;
      codes.push(`<code>${escapeHtml(code)}</code>`);
      return `\u0000CODE${id}\u0000`;
    });

    // Ссылки извлекаем до escapeHtml, чтобы не было двойного экранирования & в query
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) => {
      const id = links.length;
      links.push(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
      return `\u0000LINK${id}\u0000`;
    });

    text = escapeHtml(text);

    // Опасные или неподдерживаемые схемы ссылок отображаем просто как текст
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1");

    // Убираем сырые номера источников вида [1], [4], [1][2] (не трогая ссылки и код)
    text = text.replace(/\s*\[(\d{1,2})\](\s*\[(\d{1,2})\])*(?=[\s.,;:!?)]|$)/g, "");

    // Жирный / курсив / зачеркнутый
    text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");

    // Возвращаем ссылки и inline code
    text = text.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => links[Number(idx)] || "");
    text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codes[Number(idx)] || "");
    return text;
  }

  const SVG_COPY =
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<rect x="9" y="9" width="13" height="13" rx="2.5"></rect>` +
    `<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>` +
    `</svg>`;

  const SVG_DOWNLOAD =
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>` +
    `<polyline points="7 10 12 15 17 10"></polyline>` +
    `<line x1="12" y1="15" x2="12" y2="3"></line>` +
    `</svg>`;

  const SVG_CODE =
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<polyline points="16 18 22 12 16 6"></polyline>` +
    `<polyline points="8 6 2 12 8 18"></polyline>` +
    `</svg>`;

  const SVG_OPEN =
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<polygon points="6 4 20 12 6 20 6 4"></polygon>` +
    `</svg>`;

  const SVG_WEB_ARTIFACT =
    `<svg class="artifact-card-svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<rect x="3" y="4" width="18" height="16" rx="3"></rect>` +
    `<line x1="3" y1="9" x2="21" y2="9"></line>` +
    `<circle cx="7" cy="6.5" r="0.8" fill="currentColor" stroke="none"></circle>` +
    `<circle cx="10" cy="6.5" r="0.8" fill="currentColor" stroke="none"></circle>` +
    `</svg>`;

  const SVG_TABLE_ARTIFACT =
    `<svg class="artifact-card-svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<rect x="3" y="4" width="18" height="16" rx="2.5"></rect>` +
    `<line x1="3" y1="9.5" x2="21" y2="9.5"></line>` +
    `<line x1="3" y1="14.5" x2="21" y2="14.5"></line>` +
    `<line x1="9.5" y1="4" x2="9.5" y2="20"></line>` +
    `</svg>`;

  const SVG_DOC_ARTIFACT =
    `<svg class="artifact-card-svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z"></path>` +
    `<polyline points="14 2 14 7 19 7"></polyline>` +
    `<line x1="9" y1="12" x2="15" y2="12"></line>` +
    `<line x1="9" y1="16" x2="13" y2="16"></line>` +
    `</svg>`;

  const SVG_SLIDES_ARTIFACT =
    `<svg class="artifact-card-svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<rect x="2.5" y="4" width="19" height="13" rx="2.5"></rect>` +
    `<line x1="12" y1="17" x2="12" y2="21"></line>` +
    `<line x1="8" y1="21" x2="16" y2="21"></line>` +
    `<polygon points="10 8.2 15.2 10.5 10 12.8 10 8.2" fill="currentColor" stroke="none"></polygon>` +
    `</svg>`;

  const LANG_EXT_MAP = {
    html: "html",
    htm: "html",
    svg: "svg",
    css: "css",
    js: "js",
    javascript: "js",
    ts: "ts",
    typescript: "ts",
    jsx: "jsx",
    tsx: "tsx",
    json: "json",
    py: "py",
    python: "py",
    md: "docx",
    markdown: "docx",
    doc: "docx",
    docx: "docx",
    slides: "pptx",
    marp: "pptx",
    deck: "pptx",
    pptx: "pptx",
    csv: "csv",
    tsv: "tsv",
    xml: "xml",
    yaml: "yml",
    yml: "yml",
    sh: "sh",
    bash: "sh",
    zsh: "zsh",
    sql: "sql",
    rs: "rs",
    rust: "rs",
    go: "go",
    txt: "txt",
    text: "txt",
  };

  function slugifyFilename(rawTitle, ext) {
    const clean = String(rawTitle || "")
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 42);
    return `${clean || (ext === "html" ? "page" : ext === "svg" ? "graphic" : "file")}.${ext}`;
  }

  function formatByteSize(str) {
    const len = String(str || "").length;
    if (len < 1024) return `${len} Б`;
    return `${(len / 1024).toFixed(1).replace(/\.0$/, "")} КБ`;
  }

  function countCodeLines(code) {
    if (!code) return 0;
    let lines = 1;
    for (let i = 0; i < code.length; i += 1) {
      if (code.charCodeAt(i) === 10) lines += 1;
    }
    return lines;
  }

  function extractArtifactMeta(rawLangInfo, code) {
    const tokens = String(rawLangInfo || "").trim().split(/\s+/).filter(Boolean);
    const cleanLang = (tokens[0] || "text").replace(/[^a-zA-Z0-9_+-]/g, "") || "text";
    const lowerLang = cleanLang.toLowerCase();
    const ext = LANG_EXT_MAP[lowerLang] || "txt";
    const explicitFile = tokens[1] && /^[\w.-]+\.[a-z0-9]{1,8}$/i.test(tokens[1]) ? tokens[1] : "";

    let title = explicitFile;
    if (!title && (lowerLang === "html" || lowerLang === "htm")) {
      const m = String(code || "").match(/<title[^>]*>([^<]{1,80})<\/title>/i);
      if (m && m[1]) {
        title = m[1].replace(/\s+/g, " ").trim();
      }
    }
    if (!title && (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx" || lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx")) {
      const hm = String(code || "").match(/^#\s+([^\n]{1,80})/m);
      if (hm && hm[1]) {
        title = hm[1].replace(/[*_`#]+/g, "").trim();
      }
    }
    if (!title) {
      if (lowerLang === "html" || lowerLang === "htm") title = "Веб-страница";
      else if (lowerLang === "svg") title = "SVG-графика";
      else if (lowerLang === "csv" || lowerLang === "tsv") title = "Таблица";
      else if (lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx") title = "Презентация";
      else if (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx") title = "Документ";
      else title = cleanLang;
    }
    const filename = explicitFile || slugifyFilename(title, ext);
    return { cleanLang, lowerLang, ext, title, filename };
  }

  function getArtifactKindInfo(lowerLang) {
    if (lowerLang === "html" || lowerLang === "htm") {
      return { kind: "html", label: "HTML", creating: "Создаю веб-страницу…", icon: SVG_WEB_ARTIFACT };
    }
    if (lowerLang === "svg") {
      return { kind: "svg", label: "SVG", creating: "Создаю SVG-графику…", icon: SVG_WEB_ARTIFACT };
    }
    if (lowerLang === "csv" || lowerLang === "tsv") {
      return { kind: "table", label: lowerLang.toUpperCase(), creating: "Собираю таблицу…", icon: SVG_TABLE_ARTIFACT };
    }
    if (lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx") {
      return { kind: "slides", label: "PPTX", creating: "Собираю презентацию…", icon: SVG_SLIDES_ARTIFACT };
    }
    if (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx") {
      return { kind: "document", label: "DOCX", creating: "Пишу документ…", icon: SVG_DOC_ARTIFACT };
    }
    return null;
  }

  function renderCodeBlock(rawLangInfo, code, ctx) {
    const idx = ctx ? ctx.codeIdx++ : 0;
    const meta = extractArtifactMeta(rawLangInfo, code);
    const lowerLang = meta.lowerLang;
    const artifactInfo = getArtifactKindInfo(lowerLang);
    const isArtifact = Boolean(artifactInfo);
    const lines = countCodeLines(code);
    const sizeLabel = formatByteSize(code);
    const safeLang = escapeHtml(meta.cleanLang);
    const safeFilename = escapeHtml(meta.filename);
    const safeTitle = escapeHtml(meta.title);

    if (isArtifact) {
      const isGenerating = Boolean(ctx && ctx.streaming && !ctx.closed);
      const isCodeOpen = Boolean(ctx && ctx.openCodeIndices && ctx.openCodeIndices.has(idx));
      // Во время генерации не выводим счётчик строк — показываем его уже после завершения
      let readyMeta = `${artifactInfo.label} · ${lines} стр. · ${sizeLabel}`;
      if (!isGenerating && artifactInfo.kind === "slides") {
        const slideCount = Math.max(
          1,
          String(code || "")
            .replace(/^---\n[\s\S]*?\n---\n+/, "")
            .split(/\n\s*---+\s*\n/)
            .filter((s) => s.trim()).length
        );
        readyMeta = `PPTX · ${slideCount} сл.`;
      }
      const statusText = isGenerating ? artifactInfo.creating : readyMeta;
      const badgeHtml = isGenerating
        ? `<span class="artifact-icon-badge is-loading" aria-hidden="true"><span class="artifact-spinner"></span></span>`
        : `<span class="artifact-icon-badge" aria-hidden="true">${artifactInfo.icon}</span>`;
      const progressHtml = isGenerating
        ? `<div class="artifact-progress-track" aria-hidden="true"><div class="artifact-progress-bar"></div></div>`
        : "";
      const shouldRenderPre = !isGenerating || isCodeOpen;
      const drawerHtml = shouldRenderPre
        ? `<div class="artifact-code-drawer"${isCodeOpen ? "" : " hidden"}><pre><code>${escapeHtml(code)}</code></pre></div>`
        : `<div class="artifact-code-drawer" hidden></div>`;

      return (
        `<div class="code-block artifact-card${isGenerating ? " is-generating" : " is-ready"}" data-code-idx="${idx}" data-lang="${lowerLang}" data-filename="${safeFilename}" data-title="${safeTitle}">` +
        `<div class="artifact-card-head">` +
        `<div class="artifact-card-main">` +
        badgeHtml +
        `<div class="artifact-card-info">` +
        `<div class="artifact-card-title">${safeTitle}</div>` +
        `<div class="artifact-card-meta">${escapeHtml(statusText)}</div>` +
        `</div>` +
        `</div>` +
        `<div class="code-header-actions artifact-card-actions">` +
        `<button type="button" class="code-preview-btn" data-lang="${lowerLang}" data-title="${safeTitle}" data-filename="${safeFilename}"${isGenerating ? " disabled" : ""}>` +
        `${SVG_OPEN}<span>Открыть</span>` +
        `</button>` +
        `<button type="button" class="artifact-code-toggle-btn${isCodeOpen ? " is-open" : ""}" data-code-idx="${idx}" aria-expanded="${isCodeOpen ? "true" : "false"}" title="${isCodeOpen ? "Скрыть код" : "Показать код"}">` +
        `${SVG_CODE}<span>Код</span>` +
        `</button>` +
        `<button type="button" class="code-icon-btn code-copy-btn" title="Копировать код" aria-label="Копировать код"${isGenerating ? " disabled" : ""}>${SVG_COPY}</button>` +
        `<button type="button" class="code-icon-btn code-download-btn" data-filename="${safeFilename}" data-lang="${lowerLang}" title="Скачать ${safeFilename}" aria-label="Скачать файл"${isGenerating ? " disabled" : ""}>${SVG_DOWNLOAD}</button>` +
        `</div>` +
        `</div>` +
        progressHtml +
        drawerHtml +
        `</div>`
      );
    }

    const escapedCode = escapeHtml(code);
    return (
      `<div class="code-block" data-code-idx="${idx}" data-lang="${lowerLang}" data-filename="${safeFilename}">` +
      `<div class="code-header">` +
      `<span class="code-lang">${safeLang}</span>` +
      `<div class="code-header-actions">` +
      `<button type="button" class="code-icon-btn code-copy-btn" title="Копировать код" aria-label="Копировать код">${SVG_COPY}</button>` +
      `<button type="button" class="code-icon-btn code-download-btn" data-filename="${safeFilename}" data-lang="${lowerLang}" title="Скачать ${safeFilename}" aria-label="Скачать файл">${SVG_DOWNLOAD}</button>` +
      `</div>` +
      `</div>` +
      `<pre><code>${escapedCode}</code></pre>` +
      `</div>`
    );
  }

  function parseTableRow(line) {
    return line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    const cells = parseTableRow(line);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function renderBlocks(text, ctx) {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fenceMatch = line.match(/^```(.*)$/);
      if (fenceMatch) {
        const lang = fenceMatch[1];
        const codeLines = [];
        i += 1;
        let closed = false;
        while (i < lines.length) {
          if (/^```\s*$/.test(lines[i])) {
            closed = true;
            i += 1;
            break;
          }
          codeLines.push(lines[i]);
          i += 1;
        }
        out.push(
          renderCodeBlock(lang, codeLines.join("\n"), {
            codeIdx: ctx ? ctx.codeIdx : 0,
            streaming: Boolean(ctx && ctx.streaming),
            openCodeIndices: ctx ? ctx.openCodeIndices : null,
            closed,
          })
        );
        if (ctx) ctx.codeIdx += 1;
        continue;
      }

      // Пустая строка
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Горизонтальная линия
      if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line.trim())) {
        out.push("<hr>");
        i += 1;
        continue;
      }

      // Заголовки
      const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        out.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
        i += 1;
        continue;
      }

      // Цитата
      if (/^>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^>\s?/, ""));
          i += 1;
        }
        out.push(`<blockquote>${renderBlocks(quoteLines.join("\n"), ctx)}</blockquote>`);
        continue;
      }

      // Таблица
      if (
        line.includes("|") &&
        i + 1 < lines.length &&
        lines[i + 1].includes("|") &&
        isTableSeparator(lines[i + 1])
      ) {
        const headers = parseTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(parseTableRow(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows
          .map((row) => `<tr>${headers.map((_, idx) => `<td>${renderInline(row[idx] || "")}</td>`).join("")}</tr>`)
          .join("")}</tbody>`;
        out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      // Маркированный список
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        out.push(`<ul>${items.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ul>`);
        continue;
      }

      // Нумерованный список
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i += 1;
        }
        out.push(`<ol>${items.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ol>`);
        continue;
      }

      // Абзац
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i]) &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^(\*{3,}|-{3,}|_{3,})\s*$/.test(lines[i].trim())
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      out.push(`<p>${paraLines.map((l) => renderInline(l)).join("<br>")}</p>`);
    }

    return out.join("");
  }

  function splitThinkBlocks(raw) {
    const text = String(raw || "");
    if (!/<think>/i.test(text)) {
      return [{ type: "text", value: text }];
    }
    const lower = text.toLowerCase();
    const len = text.length;
    const parts = [];
    let textStart = 0;
    let i = 0;

    while (i < len) {
      // Вне <think> пропускаем fenced-блоки ```...``` и инлайн-код `...`,
      // чтобы буквальный тег <think> в примерах кода не парсился как размышление.
      if (text.startsWith("```", i)) {
        const closeFence = text.indexOf("```", i + 3);
        if (closeFence === -1) {
          i = len;
          break;
        }
        i = closeFence + 3;
        continue;
      }
      if (text[i] === "`") {
        const nextNl = text.indexOf("\n", i + 1);
        const closeTick = text.indexOf("`", i + 1);
        if (closeTick !== -1 && (nextNl === -1 || closeTick < nextNl)) {
          i = closeTick + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (lower.startsWith("<think>", i)) {
        if (i > textStart) {
          const before = text.slice(textStart, i);
          if (before.trim()) parts.push({ type: "text", value: before });
        }
        const contentStart = i + 7;
        // Внутри <think> любые бэктики (например ```csv в мыслях модели) НЕ маскируют </think>
        const closeIdx = lower.indexOf("</think>", contentStart);
        if (closeIdx === -1) {
          parts.push({
            type: "think",
            value: text.slice(contentStart).trim(),
            closed: false,
          });
          textStart = len;
          i = len;
          break;
        }
        parts.push({
          type: "think",
          value: text.slice(contentStart, closeIdx).trim(),
          closed: true,
        });
        i = closeIdx + 8;
        textStart = i;
        continue;
      }
      i += 1;
    }

    if (textStart < len) {
      parts.push({ type: "text", value: text.slice(textStart) });
    }
    return parts;
  }

  function extractThinkTail(text) {
    const clean = String(text || "").replace(/\s+\n/g, "\n").trim();
    if (!clean) return "";
    const lines = clean.split("\n").filter((l) => l.trim());
    const lastLines = lines.slice(-3).join("\n");
    return lastLines.length > 220 ? `…${lastLines.slice(-220).trimStart()}` : lastLines;
  }

  const THINKING_PHRASES = [
    "Размышляю…",
    "Жертвую ладьёй…",
    "Прикидываю…",
    "Собираю мысли…",
    "Взвешиваю варианты…",
    "Копаюсь в деталях…",
    "Выстраиваю логику…",
    "Проверяю гипотезу…",
    "Ищу лучший ход…",
    "Раскладываю по полочкам…",
    "Просчитываю шаги…",
    "Сверяю факты…",
    "Полирую ответ…",
    "Настраиваю фокус…",
    "Свожу концы…",
    "Ловлю инсайт…",
    "Кидаю D20 на интеллект…",
    "Захожу в чертоги разума…",
    "Сверяюсь с Путеводителем по Галактике…",
    "Проверяю, не 42 ли это…",
    "Калибрую портальную пушку…",
    "Ищу ближайший костёр…",
    "Заряжаю ульту…",
    "Считаю кадры неуязвимости…",
    "Копаю на 12-й высоте…",
    "Стираю пыль с палантира…",
    "Советуюсь с резиновой уточкой…",
    "Проверяю чекпоинт…",
    "Прокладываю маршрут без фаст-тревела…",
    "Перебираю билд…",
    "Фармлю контекст…",
    "Ищу секретную концовку…",
    "Перематываю плёнку…",
    "Читаю мелкий шрифт…",
    "Взламываю терминал…",
    "Складываю пазл без картинки…",
    "Проверяю тайминги…",
    "Отправляюсь в кроличью нору…",
    "Перезагружаю Матрицу…",
    "Готовлю идеальную комбинацию…",
  ];
  let thinkingPhraseIdx = Math.floor(Math.random() * THINKING_PHRASES.length);
  let thinkingTickerStarted = false;

  function getCurrentThinkingPhrase() {
    return THINKING_PHRASES[thinkingPhraseIdx % THINKING_PHRASES.length];
  }

  function ensureThinkingTicker() {
    if (thinkingTickerStarted || typeof document === "undefined") return;
    thinkingTickerStarted = true;
    setInterval(() => {
      const nodes = document.querySelectorAll('[data-thinking-live="1"]');
      if (!nodes.length) return;
      thinkingPhraseIdx = (thinkingPhraseIdx + 1 + Math.floor(Math.random() * 3)) % THINKING_PHRASES.length;
      const next = getCurrentThinkingPhrase();
      nodes.forEach((el) => {
        if (el.closest('[data-thinking-stalled="1"]')) return;
        el.textContent = next;
      });
    }, 2600);
  }

  function renderMarkdown(raw, options = {}) {
    const parts = splitThinkBlocks(raw);
    const openIndices = options.openThinkIndices instanceof Set ? options.openThinkIndices : null;
    const openCodeIndices = options.openCodeIndices instanceof Set ? options.openCodeIndices : null;
    const blockCtx = {
      codeIdx: 0,
      streaming: Boolean(options.streaming),
      openCodeIndices,
    };
    let html = "";
    let thinkIdx = 0;
    const livePhrase = getCurrentThinkingPhrase();

    const isStalled = Boolean(options.stalled);
    const idleSec = Number.isFinite(options.idleSec) ? Math.max(0, Math.floor(options.idleSec)) : 0;
    const elapsedSec = Number.isFinite(options.elapsedSec) ? Math.max(0, Math.floor(options.elapsedSec)) : 0;
    const stallText = `Долго нет ответа (${idleSec} сек) — возможно, зависло`;

    for (const part of parts) {
      if (part.type === "think") {
        const idx = thinkIdx++;
        const isThinking = !part.closed;
        const isOpen = openIndices ? openIndices.has(idx) : false;
        const thinkStalled = isThinking && isStalled;
        const label = isThinking ? (thinkStalled ? stallText : livePhrase) : "Размышления";
        const tail = isThinking ? extractThinkTail(part.value) : "";
        const tailHtml = tail
          ? `<div class="think-tail-preview" aria-hidden="true">${escapeHtml(tail)}</div>`
          : "";
        if (isThinking) ensureThinkingTicker();
        const timerHtml = isThinking
          ? `<span class="think-elapsed" data-thinking-timer="1"${!thinkStalled && elapsedSec >= 3 ? "" : " hidden"}>${elapsedSec} сек</span>`
          : "";
        html +=
          `<details class="think-block${isThinking ? " is-thinking" : ""}${thinkStalled ? " is-stalled" : ""}" data-think-idx="${idx}"${thinkStalled ? ' data-thinking-stalled="1"' : ""}${isOpen ? " open" : ""}>` +
          `<summary>` +
          `<span class="think-summary-row">` +
          `<span class="think-summary-label"${isThinking ? ' data-thinking-live="1"' : ""}>${escapeHtml(label)}</span>` +
          timerHtml +
          (isThinking ? `<span class="think-pulse" aria-hidden="true"></span>` : "") +
          `</span>` +
          tailHtml +
          `</summary>` +
          `<div class="think-content">${escapeHtml(part.value)}</div>` +
          `</details>`;
      } else {
        html += renderBlocks(part.value, blockCtx);
      }
    }

    if (options.streaming) {
      if (!String(raw || "").trim()) {
        ensureThinkingTicker();
        const inlineLabel = isStalled ? stallText : livePhrase;
        const inlineTimer = `<span class="think-elapsed" data-thinking-timer="1"${!isStalled && elapsedSec >= 3 ? "" : " hidden"}>${elapsedSec} сек</span>`;
        html += `<span class="thinking-inline-wrap${isStalled ? " is-stalled" : ""}"${isStalled ? ' data-thinking-stalled="1"' : ""}><span class="streaming-dot" aria-label="Генерация ответа"></span><span class="thinking-inline-label" data-thinking-live="1">${escapeHtml(inlineLabel)}</span>${inlineTimer}</span>`;
      } else {
        html += `<span class="streaming-dot" aria-label="Генерация ответа"></span>`;
      }
    }

    return `<div class="md">${html}</div>`;
  }

  function stripThinkBlocks(raw) {
    const parts = splitThinkBlocks(raw);
    return parts
      .filter((p) => p.type !== "think")
      .map((p) => p.value)
      .join("\n")
      .replace(/^\s+/, "")
      .replace(/\s+$/, "");
  }

  window.QChatMarkdown = {
    renderMarkdown,
    stripThinkBlocks,
    escapeHtml,
  };
})();
