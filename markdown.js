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

  function renderCodeBlock(lang, code) {
    const cleanLang = escapeHtml((lang || "").trim().split(/\s+/)[0] || "text");
    const lowerLang = cleanLang.toLowerCase();
    const canPreview = lowerLang === "html" || lowerLang === "htm" || lowerLang === "svg";
    const escapedCode = escapeHtml(code);
    const previewBtn = canPreview
      ? `<button type="button" class="code-preview-btn" data-lang="${lowerLang}">Открыть</button>`
      : "";
    return (
      `<div class="code-block">` +
      `<div class="code-header">` +
      `<span class="code-lang">${cleanLang}</span>` +
      `<div class="code-header-actions">` +
      previewBtn +
      `<button type="button" class="code-copy-btn">Копировать</button>` +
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

  function renderBlocks(text) {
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
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push(renderCodeBlock(lang, codeLines.join("\n")));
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
        out.push(`<blockquote>${renderBlocks(quoteLines.join("\n"))}</blockquote>`);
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

  function maskCodeSegments(text) {
    let masked = text.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, " "));
    masked = masked.replace(/```[\s\S]*$/g, (m) => m.replace(/[^\n]/g, " "));
    masked = masked.replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
    return masked;
  }

  function splitThinkBlocks(raw) {
    const text = String(raw || "");
    const masked = maskCodeSegments(text);
    const parts = [];
    const regex = /<think>([\s\S]*?)(<\/think>|$)/gi;
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(masked)) !== null) {
      if (match.index > lastIndex) {
        const before = text.slice(lastIndex, match.index);
        if (before.trim()) parts.push({ type: "text", value: before });
      }
      const closingLen = match[2] ? match[2].length : 0;
      const contentStart = match.index + "<think>".length;
      const contentEnd = match.index + match[0].length - closingLen;
      parts.push({
        type: "think",
        value: text.slice(contentStart, contentEnd).trim(),
        closed: match[2].toLowerCase() === "</think>",
      });
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < text.length) {
      parts.push({ type: "text", value: text.slice(lastIndex) });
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
    "Прикидываю…",
    "Собираю мысли…",
    "Взвешиваю варианты…",
    "Копаюсь в деталях…",
    "Выстраиваю логику…",
    "Проверяю гипотезу…",
    "Свожу концы…",
    "Ищу лучший ход…",
    "Полирую ответ…",
    "Обдумываю…",
    "Настраиваю фокус…",
    "Сверяю факты…",
    "Раскладываю по полочкам…",
    "Просчитываю шаги…",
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
        el.textContent = next;
      });
    }, 2600);
  }

  function renderMarkdown(raw, options = {}) {
    const parts = splitThinkBlocks(raw);
    const openIndices = options.openThinkIndices instanceof Set ? options.openThinkIndices : null;
    let html = "";
    let thinkIdx = 0;
    const livePhrase = getCurrentThinkingPhrase();

    for (const part of parts) {
      if (part.type === "think") {
        const idx = thinkIdx++;
        const isThinking = !part.closed;
        const isOpen = openIndices ? openIndices.has(idx) : false;
        const label = isThinking ? livePhrase : "Размышления";
        const tail = isThinking ? extractThinkTail(part.value) : "";
        const tailHtml = tail
          ? `<div class="think-tail-preview" aria-hidden="true">${escapeHtml(tail)}</div>`
          : "";
        if (isThinking) ensureThinkingTicker();
        html +=
          `<details class="think-block${isThinking ? " is-thinking" : ""}" data-think-idx="${idx}"${isOpen ? " open" : ""}>` +
          `<summary>` +
          `<span class="think-summary-row">` +
          `<span class="think-summary-label"${isThinking ? ' data-thinking-live="1"' : ""}>${label}</span>` +
          (isThinking ? `<span class="think-pulse" aria-hidden="true"></span>` : "") +
          `</span>` +
          tailHtml +
          `</summary>` +
          `<div class="think-content">${escapeHtml(part.value)}</div>` +
          `</details>`;
      } else {
        html += renderBlocks(part.value);
      }
    }

    if (options.streaming) {
      if (!String(raw || "").trim()) {
        ensureThinkingTicker();
        html += `<span class="thinking-inline-wrap"><span class="streaming-dot" aria-label="Генерация ответа"></span><span class="thinking-inline-label" data-thinking-live="1">${escapeHtml(livePhrase)}</span></span>`;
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
