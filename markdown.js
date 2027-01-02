/* ============================================================
   markdown.js — безопасный легковесный рендер Markdown без CDN.
   Поддержка: <think>, code fences с кнопкой копирования, заголовки,
   списки, цитаты, таблицы, жирный/курсив/inline-код, ссылки https/http.
   ============================================================ */
(function () {
  "use strict";

  function t(key, fallback, params) {
    if (typeof window !== "undefined" && window.AezI18n?.t) {
      return window.AezI18n.t(key, fallback, params);
    }
    if (params && typeof fallback === "string") {
      return fallback.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined ? String(params[k]) : `{${k}}`));
    }
    return fallback !== undefined ? fallback : key;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /* ---------- Лёгкий безопасный рендер LaTeX/математики (без CDN) ---------- */
  const LATEX_SYMBOLS = {
    // Стрелки
    rightarrow: "→",
    to: "→",
    leftarrow: "←",
    gets: "←",
    leftrightarrow: "↔",
    Rightarrow: "⇒",
    implies: "⇒",
    Leftarrow: "⇐",
    Leftrightarrow: "⇔",
    iff: "⇔",
    mapsto: "↦",
    longmapsto: "↦",
    longrightarrow: "⟶",
    longleftarrow: "⟵",
    longleftrightarrow: "⟷",
    Longrightarrow: "⟹",
    Longleftarrow: "⟸",
    Longleftrightarrow: "⟺",
    uparrow: "↑",
    downarrow: "↓",
    updownarrow: "↕",
    Uparrow: "⇑",
    Downarrow: "⇓",
    nearrow: "↗",
    searrow: "↘",
    swarrow: "↙",
    nwarrow: "↖",
    hookrightarrow: "↪",
    hookleftarrow: "↩",
    rightleftharpoons: "⇌",
    // Греческие строчные
    alpha: "α",
    beta: "β",
    gamma: "γ",
    delta: "δ",
    epsilon: "ϵ",
    varepsilon: "ε",
    zeta: "ζ",
    eta: "η",
    theta: "θ",
    vartheta: "ϑ",
    iota: "ι",
    kappa: "κ",
    lambda: "λ",
    mu: "μ",
    nu: "ν",
    xi: "ξ",
    pi: "π",
    varpi: "ϖ",
    rho: "ρ",
    varrho: "ϱ",
    sigma: "σ",
    varsigma: "ς",
    tau: "τ",
    upsilon: "υ",
    phi: "ϕ",
    varphi: "φ",
    chi: "χ",
    psi: "ψ",
    omega: "ω",
    // Греческие заглавные
    Gamma: "Γ",
    Delta: "Δ",
    Theta: "Θ",
    Lambda: "Λ",
    Xi: "Ξ",
    Pi: "Π",
    Sigma: "Σ",
    Upsilon: "Υ",
    Phi: "Φ",
    Psi: "Ψ",
    Omega: "Ω",
    // Операторы, отношения, множества, логика
    times: "×",
    cdot: "·",
    cdots: "⋯",
    ldots: "…",
    dots: "…",
    vdots: "⋮",
    ddots: "⋱",
    div: "÷",
    pm: "±",
    mp: "∓",
    ast: "∗",
    star: "⋆",
    circ: "∘",
    bullet: "•",
    neq: "≠",
    ne: "≠",
    leq: "≤",
    le: "≤",
    geq: "≥",
    ge: "≥",
    ll: "≪",
    gg: "≫",
    approx: "≈",
    equiv: "≡",
    sim: "∼",
    simeq: "≃",
    cong: "≅",
    propto: "∝",
    infty: "∞",
    partial: "∂",
    nabla: "∇",
    sum: "∑",
    prod: "∏",
    coprod: "∐",
    int: "∫",
    iint: "∬",
    iiint: "∭",
    oint: "∮",
    in: "∈",
    notin: "∉",
    ni: "∋",
    subset: "⊂",
    subseteq: "⊆",
    supset: "⊃",
    supseteq: "⊇",
    nsubseteq: "⊈",
    cup: "∪",
    cap: "∩",
    bigcup: "⋃",
    bigcap: "⋂",
    emptyset: "∅",
    varnothing: "∅",
    setminus: "∖",
    forall: "∀",
    exists: "∃",
    nexists: "∄",
    neg: "¬",
    lnot: "¬",
    land: "∧",
    wedge: "∧",
    lor: "∨",
    vee: "∨",
    oplus: "⊕",
    otimes: "⊗",
    odot: "⊙",
    perp: "⊥",
    parallel: "∥",
    angle: "∠",
    triangle: "△",
    square: "□",
    degree: "°",
    prime: "′",
    dagger: "†",
    ddagger: "‡",
    therefore: "∴",
    because: "∵",
    mid: "∣",
    nmid: "∤",
    lfloor: "⌊",
    rfloor: "⌋",
    lceil: "⌈",
    rceil: "⌉",
    langle: "⟨",
    rangle: "⟩",
    aleph: "ℵ",
    hbar: "ℏ",
    ell: "ℓ",
    Re: "ℜ",
    Im: "ℑ",
    wp: "℘",
    quad: "\u2001",
    qquad: "\u2001\u2001",
    enspace: "\u2002",
    thinspace: "\u2009",
  };

  const BLACKBOARD_MAP = {
    R: "ℝ",
    N: "ℕ",
    Z: "ℤ",
    Q: "ℚ",
    C: "ℂ",
    P: "ℙ",
    E: "𝔼",
    F: "𝔽",
    H: "ℍ",
  };

  function readBracedArg(src, startIdx) {
    let i = startIdx;
    while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
    if (i >= src.length) return { content: "", next: i };
    if (src[i] !== "{") {
      if (src[i] === "\\") {
        let j = i + 1;
        while (j < src.length && /[A-Za-z]/.test(src[j])) j += 1;
        if (j === i + 1 && j < src.length) j += 1;
        return { content: src.slice(i, j), next: j };
      }
      return { content: src[i], next: i + 1 };
    }
    let depth = 1;
    let j = i + 1;
    while (j < src.length && depth > 0) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === "{") depth += 1;
      else if (src[j] === "}") depth -= 1;
      j += 1;
    }
    const inner = depth === 0 ? src.slice(i + 1, j - 1) : src.slice(i + 1);
    return { content: inner, next: j };
  }

  function renderLatexExpr(rawExpr, depth = 0) {
    if (depth > 8) return escapeHtml(rawExpr);
    const src = String(rawExpr || "").trim();
    if (!src) return "";
    let out = "";
    let i = 0;

    while (i < src.length) {
      const ch = src[i];

      if (ch === "\\") {
        const nextCh = src[i + 1];
        if (!nextCh) {
          out += "\\";
          i += 1;
          continue;
        }
        // Символьные эскейпы LaTeX
        if (nextCh === "\\") {
          out += "<br>";
          i += 2;
          continue;
        }
        if (nextCh === "," || nextCh === ";" || nextCh === ":") {
          out += "\u2009";
          i += 2;
          continue;
        }
        if (nextCh === "!") {
          i += 2;
          continue;
        }
        if (nextCh === " ") {
          out += "&nbsp;";
          i += 2;
          continue;
        }
        if ("$%{}&#_|".includes(nextCh)) {
          out += nextCh === "|" ? "∥" : escapeHtml(nextCh);
          i += 2;
          continue;
        }

        // Команда \name
        let j = i + 1;
        while (j < src.length && /[A-Za-z]/.test(src[j])) j += 1;
        if (j === i + 1) {
          out += escapeHtml(nextCh);
          i += 2;
          continue;
        }
        const cmd = src.slice(i + 1, j);
        i = j;

        if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "bigg" || cmd === "Bigg") {
          while (i < src.length && src[i] === " ") i += 1;
          if (src[i] === ".") {
            i += 1;
          }
          continue;
        }

        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
          const num = readBracedArg(src, i);
          const den = readBracedArg(src, num.next);
          i = den.next;
          out +=
            `<span class="math-frac">` +
            `<span class="math-num">${renderLatexExpr(num.content, depth + 1)}</span>` +
            `<span class="math-den">${renderLatexExpr(den.content, depth + 1)}</span>` +
            `</span>`;
          continue;
        }

        if (cmd === "binom" || cmd === "dbinom" || cmd === "tbinom") {
          const top = readBracedArg(src, i);
          const bot = readBracedArg(src, top.next);
          i = bot.next;
          out +=
            `<span class="math-binom">(` +
            `<span class="math-frac math-frac-nobar">` +
            `<span class="math-num">${renderLatexExpr(top.content, depth + 1)}</span>` +
            `<span class="math-den">${renderLatexExpr(bot.content, depth + 1)}</span>` +
            `</span>)</span>`;
          continue;
        }

        if (cmd === "sqrt") {
          let rootHtml = "";
          while (i < src.length && src[i] === " ") i += 1;
          if (src[i] === "[") {
            const closeBracket = src.indexOf("]", i + 1);
            if (closeBracket > i) {
              rootHtml = `<sup class="math-sqrt-idx">${renderLatexExpr(src.slice(i + 1, closeBracket), depth + 1)}</sup>`;
              i = closeBracket + 1;
            }
          }
          const body = readBracedArg(src, i);
          i = body.next;
          out += `${rootHtml}<span class="math-sqrt">√<span class="math-sqrt-body">${renderLatexExpr(body.content, depth + 1)}</span></span>`;
          continue;
        }

        if (cmd === "text" || cmd === "textrm" || cmd === "mathrm" || cmd === "operatorname" || cmd === "mbox") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `<span class="math-rm">${escapeHtml(arg.content.replace(/\\([$%{}&#_])/g, "$1"))}</span>`;
          continue;
        }

        if (cmd === "mathbf" || cmd === "textbf" || cmd === "boldsymbol" || cmd === "bm") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `<strong class="math-bf">${renderLatexExpr(arg.content, depth + 1)}</strong>`;
          continue;
        }

        if (cmd === "mathbb") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          const mapped = arg.content
            .split("")
            .map((c) => BLACKBOARD_MAP[c] || c)
            .join("");
          out += `<span class="math-bb">${escapeHtml(mapped)}</span>`;
          continue;
        }

        if (cmd === "overline" || cmd === "bar") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `<span class="math-overline">${renderLatexExpr(arg.content, depth + 1)}</span>`;
          continue;
        }

        if (cmd === "hat" || cmd === "widehat") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `${renderLatexExpr(arg.content, depth + 1)}\u0302`;
          continue;
        }

        if (cmd === "vec") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `${renderLatexExpr(arg.content, depth + 1)}\u20D7`;
          continue;
        }

        if (cmd === "tilde" || cmd === "widetilde") {
          const arg = readBracedArg(src, i);
          i = arg.next;
          out += `${renderLatexExpr(arg.content, depth + 1)}\u0303`;
          continue;
        }

        if (Object.prototype.hasOwnProperty.call(LATEX_SYMBOLS, cmd)) {
          out += LATEX_SYMBOLS[cmd];
          continue;
        }

        // Известные функции (sin, cos, log, lim и т.п.) без обратного слэша
        if (/^(sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|lg|exp|lim|sup|inf|max|min|arg|deg|det|dim|gcd|hom|ker|Pr|mod|bmod|pmod)$/.test(cmd)) {
          out += `<span class="math-fn">${escapeHtml(cmd === "bmod" || cmd === "pmod" ? "mod" : cmd)}</span>`;
          continue;
        }

        // Незнакомая команда: оставляем читаемым без падения
        out += escapeHtml(cmd);
        continue;
      }

      if (ch === "^" || ch === "_") {
        const tag = ch === "^" ? "sup" : "sub";
        const arg = readBracedArg(src, i + 1);
        i = arg.next;
        if (ch === "^" && arg.content.trim() === "\\circ") {
          out += "°";
        } else {
          out += `<${tag}>${renderLatexExpr(arg.content, depth + 1)}</${tag}>`;
        }
        continue;
      }

      if (ch === "{") {
        const grp = readBracedArg(src, i);
        i = grp.next;
        out += renderLatexExpr(grp.content, depth + 1);
        continue;
      }

      if (ch === "}") {
        i += 1;
        continue;
      }

      if (ch === "-") {
        out += "−";
        i += 1;
        continue;
      }

      out += escapeHtml(ch);
      i += 1;
    }

    return out;
  }

  function extractInlineMath(input, maths) {
    const src = String(input || "");
    if (!src.includes("$") && !src.includes("\\(") && !src.includes("\\[")) {
      return src;
    }
    let out = "";
    let i = 0;
    const len = src.length;

    const pushMath = (expr, isDisplay) => {
      const rendered = renderLatexExpr(expr);
      if (!rendered) return false;
      const id = maths.length;
      maths.push(
        isDisplay
          ? `<span class="math-inline math-display-inline">${rendered}</span>`
          : `<span class="math-inline">${rendered}</span>`
      );
      out += `\u0000MATH${id}\u0000`;
      return true;
    };

    while (i < len) {
      // Экранированный знак доллара \$ вне формулы
      if (src[i] === "\\" && src[i + 1] === "$") {
        out += "$";
        i += 2;
        continue;
      }

      // \( ... \) inline LaTeX
      if (src[i] === "\\" && src[i + 1] === "(") {
        const close = src.indexOf("\\)", i + 2);
        if (close > i + 2) {
          const expr = src.slice(i + 2, close);
          if (pushMath(expr, false)) {
            i = close + 2;
            continue;
          }
        }
      }

      // \[ ... \] display-style inline LaTeX
      if (src[i] === "\\" && src[i + 1] === "[") {
        const close = src.indexOf("\\]", i + 2);
        if (close > i + 2) {
          const expr = src.slice(i + 2, close);
          if (pushMath(expr, true)) {
            i = close + 2;
            continue;
          }
        }
      }

      // $$ ... $$ inline display math
      if (src[i] === "$" && src[i + 1] === "$") {
        let j = i + 2;
        let close = -1;
        while (j + 1 < len) {
          if (src[j] === "\\") {
            j += 2;
            continue;
          }
          if (src[j] === "$" && src[j + 1] === "$") {
            close = j;
            break;
          }
          j += 1;
        }
        if (close > i + 2) {
          const expr = src.slice(i + 2, close).trim();
          if (expr && pushMath(expr, true)) {
            i = close + 2;
            continue;
          }
        }
        out += "$$";
        i += 2;
        continue;
      }

      // $ ... $ inline math с жёсткой защитой валютных сумм ($0.2688 $\rightarrow$ $0.60)
      if (src[i] === "$") {
        const prev = i > 0 ? src[i - 1] : "";
        const next = i + 1 < len ? src[i + 1] : "";
        const canOpen =
          next &&
          !/\s/.test(next) &&
          next !== "$" &&
          !/[0-9]/.test(prev);

        if (canOpen) {
          // Ищем ПЕРВЫЙ неэкранированный одиночный $ на этой строке.
          // Если он невалиден как закрывающий (пробел перед ним или цифра после него — например $0.2688 $\rightarrow$),
          // то текущий $ — это валюта, а не начало формулы; пропускаем его и не перепрыгиваем через $\rightarrow$.
          let j = i + 1;
          let close = -1;
          while (j < len && src[j] !== "\n") {
            if (src[j] === "\\") {
              j += 2;
              continue;
            }
            if (src[j] === "$") {
              const beforeClose = src[j - 1];
              const afterClose = j + 1 < len ? src[j + 1] : "";
              if (!/\s/.test(beforeClose) && afterClose !== "$" && !/[0-9]/.test(afterClose)) {
                close = j;
              }
              break;
            }
            j += 1;
          }
          if (close > i + 1) {
            const expr = src.slice(i + 1, close);
            if (pushMath(expr, false)) {
              i = close + 1;
              continue;
            }
          }
        }
        out += "$";
        i += 1;
        continue;
      }

      out += src[i];
      i += 1;
    }

    return out;
  }

  function renderInline(raw) {
    const codes = [];
    const links = [];
    const maths = [];

    let text = String(raw || "").replace(/`([^`\n]+)`/g, (_, code) => {
      const id = codes.length;
      codes.push(`<code>${escapeHtml(code)}</code>`);
      return `\u0000CODE${id}\u0000`;
    });

    // Ссылки извлекаем до escapeHtml и до формул, чтобы URL с $ не ломались
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) => {
      const id = links.length;
      links.push(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
      return `\u0000LINK${id}\u0000`;
    });

    // Извлекаем LaTeX-формулы до escapeHtml и markdown-разметки
    text = extractInlineMath(text, maths);

    text = escapeHtml(text);

    // Опасные или неподдерживаемые схемы ссылок отображаем просто как текст
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1");

    // Убираем сырые номера источников вида [1], [4], [1][2] (не трогая ссылки и код)
    text = text.replace(/\s*\[(\d{1,2})\](\s*\[(\d{1,2})\])*(?=[\s.,;:!?)]|$)/g, "");

    // Жирный / курсив / зачеркнутый
    text = text.replace(/\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*/g, "<strong><em>$1</em></strong>");
    text = text.replace(/\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/(?<![\p{L}\p{N}_])__([^\s_](?:[^_\n]*?[^\s_])?)__(?![\p{L}\p{N}_])/gu, "<strong>$1</strong>");
    text = text.replace(/(^|[^*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>");
    text = text.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, "<del>$1</del>");

    // Возвращаем формулы, ссылки и inline code
    text = text.replace(/\u0000MATH(\d+)\u0000/g, (_, idx) => maths[Number(idx)] || "");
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
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<rect x="3" y="4" width="18" height="16" rx="3"></rect>` +
    `<line x1="3" y1="9" x2="21" y2="9"></line>` +
    `</svg>`;

  const SVG_MORE =
    `<svg class="code-action-svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">` +
    `<circle cx="5.5" cy="12" r="1.65"></circle>` +
    `<circle cx="12" cy="12" r="1.65"></circle>` +
    `<circle cx="18.5" cy="12" r="1.65"></circle>` +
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

    let humanTitle = "";
    if (lowerLang === "html" || lowerLang === "htm") {
      const m = String(code || "").match(/<title[^>]*>([^<]{1,80})<\/title>/i);
      if (m && m[1]) {
        humanTitle = m[1].replace(/\s+/g, " ").trim();
      }
    }
    if (!humanTitle && (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx" || lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx")) {
      const hm = String(code || "").match(/^#\s+([^\n]{1,80})/m);
      if (hm && hm[1]) {
        humanTitle = hm[1].replace(/[*_`#]+/g, "").trim();
      }
    }
    let title = humanTitle || explicitFile;
    if (!title) {
      if (lowerLang === "html" || lowerLang === "htm") title = t("artifact.kind_html", "Веб-страница");
      else if (lowerLang === "svg") title = t("artifact.kind_svg", "SVG-графика");
      else if (lowerLang === "csv" || lowerLang === "tsv") title = t("artifact.kind_table", "Таблица");
      else if (lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx") title = t("artifact.kind_slides", "Презентация");
      else if (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx") title = t("artifact.kind_document", "Документ");
      else title = cleanLang;
    }
    const filename = explicitFile || slugifyFilename(title, ext);
    return { cleanLang, lowerLang, ext, title, filename };
  }

  function getArtifactKindInfo(lowerLang) {
    if (lowerLang === "html" || lowerLang === "htm") {
      return { kind: "html", label: "HTML", creating: t("artifact.creating_html", "Создаю веб-страницу…"), icon: SVG_WEB_ARTIFACT };
    }
    if (lowerLang === "svg") {
      return { kind: "svg", label: "SVG", creating: t("artifact.creating_svg", "Создаю SVG-графику…"), icon: SVG_WEB_ARTIFACT };
    }
    if (lowerLang === "csv" || lowerLang === "tsv") {
      return { kind: "table", label: lowerLang.toUpperCase(), creating: t("artifact.creating_table", "Собираю таблицу…"), icon: SVG_TABLE_ARTIFACT };
    }
    if (lowerLang === "slides" || lowerLang === "marp" || lowerLang === "deck" || lowerLang === "pptx") {
      return { kind: "slides", label: "PPTX", creating: t("artifact.creating_slides", "Собираю презентацию…"), icon: SVG_SLIDES_ARTIFACT };
    }
    if (lowerLang === "md" || lowerLang === "markdown" || lowerLang === "doc" || lowerLang === "docx") {
      return { kind: "document", label: "DOCX", creating: t("artifact.creating_document", "Пишу документ…"), icon: SVG_DOC_ARTIFACT };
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
      const isWebLive = !isGenerating && (lowerLang === "html" || lowerLang === "htm" || lowerLang === "svg");
      // Во время генерации не выводим счётчик строк — показываем его уже после завершения
      let readyMeta =
        isWebLive && meta.filename && meta.filename !== meta.title
          ? `${meta.filename} · ${sizeLabel}`
          : `${artifactInfo.label} · ${lines} стр. · ${sizeLabel}`;
      if (!isGenerating && artifactInfo.kind === "slides") {
        const slideCount = Math.max(
          1,
          String(code || "")
            .replace(/^---\n[\s\S]*?\n---\n+/, "")
            .split(/\n\s*---+\s*\n/)
            .filter((s) => s.trim()).length
        );
        readyMeta =
          meta.filename && meta.filename !== meta.title
            ? `${meta.filename} · ${slideCount} сл.`
            : `PPTX · ${slideCount} сл.`;
      }
      const statusText = isGenerating ? `${meta.filename} · ${artifactInfo.creating}` : readyMeta;
      const badgeHtml = isWebLive
        ? ""
        : isGenerating
          ? `<span class="artifact-icon-badge is-loading" aria-hidden="true"><span class="artifact-spinner"></span></span>`
          : `<span class="artifact-icon-badge" aria-hidden="true">${artifactInfo.icon}</span>`;
      const liveThumbHtml = isWebLive
        ? `<div class="artifact-live-thumb" role="button" tabindex="0" data-lang="${lowerLang}" data-title="${safeTitle}" data-filename="${safeFilename}" aria-label="${escapeHtml(t("common.open", "Открыть"))} ${safeTitle}">` +
          `<iframe class="artifact-thumb-iframe" sandbox="" loading="lazy" tabindex="-1" aria-hidden="true"></iframe>` +
          `<span class="artifact-live-badge">${escapeHtml(artifactInfo.label)}</span>` +
          `</div>`
        : "";
      const progressHtml = isGenerating
        ? `<div class="artifact-progress-track" aria-hidden="true"><div class="artifact-progress-bar"></div></div>`
        : "";
      const shouldRenderPre = !isGenerating || isCodeOpen;
      const drawerHtml = shouldRenderPre
        ? `<div class="artifact-code-drawer"${isCodeOpen ? "" : " hidden"}><pre><code>${escapeHtml(code)}</code></pre></div>`
        : `<div class="artifact-code-drawer" hidden></div>`;
      const codeToggleLabel = isCodeOpen
        ? t("artifact.hide_code", "Скрыть код")
        : t("artifact.show_code", "Показать код");

      return (
        `<div class="code-block artifact-card${isGenerating ? " is-generating" : " is-ready"}${isWebLive ? " is-web" : ""}" data-code-idx="${idx}" data-lang="${lowerLang}" data-filename="${safeFilename}" data-title="${safeTitle}">` +
        liveThumbHtml +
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
        `${SVG_OPEN}<span>${escapeHtml(t("common.open", "Открыть"))}</span>` +
        `</button>` +
        `<div class="artifact-more-wrap">` +
        `<button type="button" class="artifact-more-btn" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(t("common.more", "Ещё"))}" aria-label="${escapeHtml(t("common.more", "Ещё"))}">${SVG_MORE}</button>` +
        `<div class="artifact-more-menu" role="menu" hidden>` +
        `<button type="button" class="artifact-menu-item artifact-code-toggle-btn${isCodeOpen ? " is-open" : ""}" role="menuitem" data-code-idx="${idx}" aria-expanded="${isCodeOpen ? "true" : "false"}">` +
        `${SVG_CODE}<span>${escapeHtml(codeToggleLabel)}</span>` +
        `</button>` +
        `<button type="button" class="artifact-menu-item code-copy-btn" role="menuitem"${isGenerating ? " disabled" : ""}>` +
        `${SVG_COPY}<span>${escapeHtml(t("artifact.copy_code", "Копировать код"))}</span>` +
        `</button>` +
        `<button type="button" class="artifact-menu-item code-download-btn" role="menuitem" data-filename="${safeFilename}" data-lang="${lowerLang}"${isGenerating ? " disabled" : ""}>` +
        `${SVG_DOWNLOAD}<span>${escapeHtml(t("artifact.download_file", "Скачать файл"))}</span>` +
        `</button>` +
        `</div>` +
        `</div>` +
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

      // Блочная формула $$ ... $$ или \[ ... \]
      const trimmedLine = line.trim();
      if (trimmedLine.startsWith("$$")) {
        if (trimmedLine.length > 4 && trimmedLine.endsWith("$$")) {
          const expr = trimmedLine.slice(2, -2).trim();
          if (expr && !expr.includes("$$")) {
            out.push(`<div class="math-display">${renderLatexExpr(expr)}</div>`);
            i += 1;
            continue;
          }
        } else if (trimmedLine === "$$") {
          const mathLines = [];
          let j = i + 1;
          let foundClose = false;
          while (j < lines.length) {
            if (lines[j].trim() === "$$") {
              foundClose = true;
              break;
            }
            mathLines.push(lines[j]);
            j += 1;
          }
          if (foundClose) {
            const expr = mathLines.join("\n").trim();
            if (expr) out.push(`<div class="math-display">${renderLatexExpr(expr)}</div>`);
            i = j + 1;
            continue;
          }
        }
      }
      if (trimmedLine.startsWith("\\[")) {
        if (trimmedLine.length > 4 && trimmedLine.endsWith("\\]")) {
          const expr = trimmedLine.slice(2, -2).trim();
          if (expr && !expr.includes("\\]") && !expr.includes("\\[")) {
            out.push(`<div class="math-display">${renderLatexExpr(expr)}</div>`);
            i += 1;
            continue;
          }
        } else if (trimmedLine === "\\[") {
          const mathLines = [];
          let j = i + 1;
          let foundClose = false;
          while (j < lines.length) {
            if (lines[j].trim() === "\\]") {
              foundClose = true;
              break;
            }
            mathLines.push(lines[j]);
            j += 1;
          }
          if (foundClose) {
            const expr = mathLines.join("\n").trim();
            if (expr) out.push(`<div class="math-display">${renderLatexExpr(expr)}</div>`);
            i = j + 1;
            continue;
          }
        }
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
        !/^\s*\$\$\s*$/.test(lines[i]) &&
        !/^\s*\\\[\s*$/.test(lines[i]) &&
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

    const isStalled = Boolean(options.stalled);
    const elapsedSec = Number.isFinite(options.elapsedSec) ? Math.max(0, Math.floor(options.elapsedSec)) : 0;
    const stallText = t("msg.stalled", "Давно нет ответа");

    for (const part of parts) {
      if (part.type === "think") {
        const idx = thinkIdx++;
        const isThinking = !part.closed;
        const isOpen = openIndices ? openIndices.has(idx) : false;
        const thinkStalled = isThinking && isStalled;
        const label = isThinking ? (thinkStalled ? stallText : t("msg.thinking", "Размышляю…")) : t("msg.thoughts", "Размышления");
        const tail = isThinking ? extractThinkTail(part.value) : "";
        const tailHtml = tail
          ? `<div class="think-tail-preview" aria-hidden="true"><span class="think-tail-text">${escapeHtml(tail)}</span></div>`
          : "";
        const timerHtml = isThinking
          ? `<span class="think-elapsed" data-thinking-timer="1"${!thinkStalled && elapsedSec >= 3 ? "" : " hidden"}>${escapeHtml(t("msg.sec_short", "{n} сек", { n: elapsedSec }))}</span>`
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
          `<div class="think-content-wrap"><div class="think-content">${escapeHtml(part.value)}</div></div>` +
          `</details>`;
      } else {
        html += renderBlocks(part.value, blockCtx);
      }
    }

    if (options.streaming) {
      if (!String(raw || "").trim()) {
        const inlineLabel = isStalled ? stallText : t("msg.waiting", "Жду ответ…");
        const inlineTimer = `<span class="think-elapsed" data-thinking-timer="1"${!isStalled && elapsedSec >= 3 ? "" : " hidden"}>${escapeHtml(t("msg.sec_short", "{n} сек", { n: elapsedSec }))}</span>`;
        html += `<span class="thinking-inline-wrap${isStalled ? " is-stalled" : ""}"${isStalled ? ' data-thinking-stalled="1"' : ""}><span class="streaming-dot" aria-label="${escapeHtml(t("msg.generating_aria", "Генерация ответа"))}"></span><span class="thinking-inline-label" data-thinking-live="1">${escapeHtml(inlineLabel)}</span>${inlineTimer}</span>`;
      } else {
        html += `<span class="streaming-dot" aria-label="${escapeHtml(t("msg.generating_aria", "Генерация ответа"))}"></span>`;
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
