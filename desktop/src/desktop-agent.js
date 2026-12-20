/* ============================================================
   desktop-agent.js — AezakamiAI Desktop (Tauri v2)
   Подключается между providers.js и app.js без форка qualbyyy/aezakami.
   ============================================================ */
(function () {
  "use strict";

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") return;

  const STORAGE_WORKSPACE = "qchat_desktop_workspace_v1";
  const STORAGE_TRUST = "qchat_desktop_trust_v1";
  const MAX_AGENT_ROUNDS_STANDARD = 12;
  const MAX_AGENT_ROUNDS_EXTENDED = 30;
  const CMD_TIMEOUT_STANDARD = 30;
  const CMD_TIMEOUT_EXTENDED = 120;
  let lastServerExtended = false;

  function createAbortError() {
    try {
      return new DOMException("Остановлено", "AbortError");
    } catch {
      const err = new Error("Остановлено");
      err.name = "AbortError";
      return err;
    }
  }

  const TRUST_MODES = [
    {
      id: "ask",
      label: "Спрашивать",
      desc: "Чтение без спроса, правки и команды — с подтверждением. Команды выполняются с правами пользователя, стартуя из выбранной папки",
    },
    {
      id: "auto_edit",
      label: "Авто-правки",
      desc: "Чтение и правки файлов автоматически, команды — с подтверждением. Команды выполняются с правами пользователя, стартуя из выбранной папки",
    },
    {
      id: "auto_all",
      label: "Всё авто",
      desc: "Все действия внутри папки — сами. Команды выполняются с правами твоей учётной записи, стартуя из выбранной папки",
    },
  ];

  const TOOL_DEFS_BASE = [
    {
      type: "function",
      function: {
        name: "list_dir",
        description: "Показать список файлов и папок внутри рабочей папки проекта.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь (пусто — корень папки)." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Прочитать текстовый файл UTF-8 внутри рабочей папки с номерами строк.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к файлу." },
            start_line: { type: "number", description: "Начальная строка (1-indexed)." },
            end_line: { type: "number", description: "Конечная строка (inclusive)." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_text",
        description: "Быстрый поиск текста по файлам внутри рабочей папки (без учёта регистра).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Искомая подстрока." },
            path: { type: "string", description: "Подпапка для поиска (необязательно)." },
            max_results: { type: "number", description: "Максимум совпадений (по умолчанию 40)." },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "find_files",
        description: "Поиск файлов по имени или маске (например *.ts, *.pdf, config).",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Маска или часть имени файла." },
            path: { type: "string", description: "Подпапка для поиска (необязательно)." },
            max_results: { type: "number", description: "Максимум результатов (по умолчанию 60)." },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit_file",
        description:
          "Изменить существующий файл (target + replacement) или создать/перезаписать файл (content) внутри рабочей папки.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к файлу." },
            target: { type: "string", description: "Точный существующий фрагмент для замены." },
            replacement: { type: "string", description: "Новый текст вместо target." },
            content: { type: "string", description: "Полное содержимое для создания/перезаписи файла." },
            replace_all: {
              type: "boolean",
              description: "Заменить все вхождения target (по умолчанию false — только первое).",
            },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "move_file",
        description: "Переместить или переименовать файл/папку внутри рабочей папки.",
        parameters: {
          type: "object",
          properties: {
            from: { type: "string", description: "Текущий относительный путь." },
            to: { type: "string", description: "Новый относительный путь." },
          },
          required: ["from", "to"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_file",
        description: "Удалить один файл внутри рабочей папки (с возможностью отката).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к файлу." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "git_status",
        description: "Показать статус git (git status --short --branch).",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "git_diff",
        description: "Показать изменения git (stat или полный diff).",
        parameters: {
          type: "object",
          properties: {
            full: { type: "boolean", description: "true — полный diff вместо --stat." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "git_log",
        description: "Показать последние 12 коммитов git.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "run_command",
        description: "Выполнить shell-команду внутри рабочей папки.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Точная команда для запуска." },
            timeout_secs: { type: "number", description: "Таймаут в секундах (необязательно)." },
          },
          required: ["command"],
        },
      },
    },
  ];

  const TOOL_DEF_MULTI_EDIT = {
    type: "function",
    function: {
      name: "multi_edit",
      description: "Атомарно применить несколько замен target -> replacement в одном файле за один шаг.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Относительный путь к файлу." },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                target: { type: "string" },
                replacement: { type: "string" },
              },
              required: ["target", "replacement"],
            },
          },
        },
        required: ["path", "edits"],
      },
    },
  };

  function getToolDefs(isExtended) {
    return isExtended ? [...TOOL_DEFS_BASE, TOOL_DEF_MULTI_EDIT] : TOOL_DEFS_BASE;
  }

  let workspace = null; // { path, name }
  let trustMode = localStorage.getItem(STORAGE_TRUST) || "ask";
  if (!TRUST_MODES.some((m) => m.id === trustMode)) trustMode = "ask";

  let lastTurnSteps = [];
  let folderBtn = null;
  let folderChip = null;
  let folderChipName = null;
  let trustBtn = null;
  let trustPopover = null;
  let headerAgentBadge = null;
  let headerAgentFolder = null;
  let defaultPromptPlaceholder = "";
  let activeConfirmCleanup = null;
  let activeAgentMsgId = null;
  let messagesObserver = null;
  let reattachScheduled = false;
  const stepsByMsgId = new Map();

  function escHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatDiffHtml(diff) {
    return String(diff || "")
      .split("\n")
      .map((line) => {
        const safe = escHtml(line);
        if (line.startsWith("+") && !line.startsWith("+++")) {
          return `<span class="agent-diff-line-add">${safe}</span>`;
        }
        if (line.startsWith("-") && !line.startsWith("---")) {
          return `<span class="agent-diff-line-del">${safe}</span>`;
        }
        return safe;
      })
      .join("\n");
  }

  function summarizeSteps(steps) {
    let files = 0;
    let cmds = 0;
    let errs = 0;
    for (const s of steps) {
      if (s.kind === "error") errs++;
      else if (s.kind === "cmd") cmds++;
      else files++;
    }
    const parts = [];
    if (files > 0) {
      const m10 = files % 10;
      const m100 = files % 100;
      const w =
        m10 === 1 && m100 !== 11 ? "файл" : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? "файла" : "файлов";
      parts.push(`${files} ${w}`);
    }
    if (cmds > 0) {
      const m10 = cmds % 10;
      const m100 = cmds % 100;
      const w =
        m10 === 1 && m100 !== 11
          ? "команда"
          : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)
          ? "команды"
          : "команд";
      parts.push(`${cmds} ${w}`);
    }
    if (errs > 0) {
      parts.push(`${errs} ош.`);
    }
    return parts.join(" · ") || `${steps.length} шаг.`;
  }

  function buildStepsDetailsEl(steps) {
    const details = document.createElement("details");
    details.className = "agent-steps-wrap";
    details.dataset.agentSteps = "1";

    const summary = document.createElement("summary");
    summary.className = "agent-steps-summary";
    summary.innerHTML =
      `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
      `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>` +
      `<span class="agent-steps-badge">Агент</span>` +
      `<span>${escHtml(summarizeSteps(steps))}</span>` +
      `<span class="agent-steps-chevron" aria-hidden="true">` +
      `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>` +
      `</span>`;

    const list = document.createElement("div");
    list.className = "agent-steps-list";

    for (const step of steps) {
      const card = document.createElement("div");
      card.className = "agent-step-card";
      const statusCls =
        step.kind === "read"
          ? "is-read"
          : step.kind === "edit"
          ? "is-edit"
          : step.kind === "cmd"
          ? "is-cmd"
          : "is-error";
      const statusText =
        step.kind === "read"
          ? "Прочитано"
          : step.kind === "edit"
          ? "Изменено"
          : step.kind === "cmd"
          ? "Команда"
          : "Ошибка";

      const head = document.createElement("div");
      head.className = "agent-step-head";
      head.innerHTML =
        `<span class="agent-step-label">${step.desc ? `<span>${escHtml(step.desc)}:</span>` : ""}<span class="agent-step-target">${escHtml(step.target)}</span></span>` +
        `<span class="agent-step-actions"></span>`;
      const actionsWrap = head.querySelector(".agent-step-actions");
      if (step.snapshotId && actionsWrap) {
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "agent-step-undo-btn";
        undoBtn.textContent = step.undone ? "Откачено" : "Откатить";
        undoBtn.disabled = Boolean(step.undone);
        undoBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          undoBtn.disabled = true;
          undoBtn.textContent = "Откат…";
          try {
            await invoke("undo_snapshot", { id: step.snapshotId });
            step.undone = true;
            undoBtn.textContent = "Откачено";
          } catch (err) {
            undoBtn.disabled = false;
            undoBtn.textContent = "Ошибка";
            undoBtn.title = typeof err === "string" ? err : err?.message || "Не удалось откатить";
          }
        });
        actionsWrap.appendChild(undoBtn);
      }
      const badge = document.createElement("span");
      badge.className = `agent-step-status ${statusCls}`;
      badge.textContent = statusText;
      if (actionsWrap) actionsWrap.appendChild(badge);
      card.appendChild(head);

      if (step.detail) {
        const pre = document.createElement("pre");
        pre.className = "agent-step-pre";
        if (step.isDiff) pre.innerHTML = formatDiffHtml(step.detail);
        else pre.textContent = step.detail;
        card.appendChild(pre);
      }
      list.appendChild(card);
    }

    details.append(summary, list);
    return details;
  }

  function showApprovalDialog({ title, subtitle, previewHtml, isDiff, signal }) {
    return new Promise((resolve) => {
      if (activeConfirmCleanup) {
        try {
          activeConfirmCleanup(false);
        } catch {
          // ignore superseded overlay cleanup errors
        }
        activeConfirmCleanup = null;
      }
      if (signal?.aborted) {
        resolve(false);
        return;
      }

      const overlay = document.createElement("div");
      overlay.className = "agent-confirm-overlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");

      const card = document.createElement("div");
      card.className = "agent-confirm-card";

      const h = document.createElement("h3");
      h.className = "agent-confirm-title";
      h.textContent = title;

      const sub = document.createElement("p");
      sub.className = "agent-confirm-sub";
      sub.textContent = subtitle;

      const pre = document.createElement("div");
      pre.className = "agent-confirm-preview";
      if (isDiff) pre.innerHTML = formatDiffHtml(previewHtml);
      else pre.textContent = previewHtml;

      const actions = document.createElement("div");
      actions.className = "agent-confirm-actions";

      const denyBtn = document.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "btn-secondary";
      denyBtn.textContent = "Отклонить";

      const allowBtn = document.createElement("button");
      allowBtn.type = "button";
      allowBtn.className = "save-btn";
      allowBtn.textContent = "Разрешить";

      let settled = false;
      let cancelFn = null;
      let onAbort = null;

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        overlay.remove();
        if (activeConfirmCleanup === cancelFn) activeConfirmCleanup = null;
        resolve(ok);
      };
      cancelFn = (ok) => finish(ok);
      activeConfirmCleanup = cancelFn;

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      };
      onAbort = () => finish(false);

      denyBtn.addEventListener("click", () => finish(false));
      allowBtn.addEventListener("click", () => finish(true));
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) finish(false);
      });
      document.addEventListener("keydown", onKey);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      actions.append(denyBtn, allowBtn);
      card.append(h, sub, pre, actions);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      if (signal?.aborted) finish(false);
      else allowBtn.focus();
    });
  }

  function buildAgentSystemPrompt(baseSystem, ws, isExtended = false) {
    const toolLines = [
      "- list_dir({ path? }) — посмотреть файлы и папки",
      "- read_file({ path, start_line?, end_line? }) — прочитать текстовый файл UTF-8",
      "- search_text({ query, path?, max_results? }) — быстрый поиск текста по проекту",
      "- find_files({ pattern, path?, max_results? }) — поиск файлов по имени или маске (*.pdf, *.ts)",
      "- edit_file({ path, target?, replacement?, content?, replace_all? }) — точечно изменить или создать файл (по умолчанию заменяется одно вхождение, для всех — replace_all: true)",
      ...(isExtended
        ? ["- multi_edit({ path, edits: [{ target, replacement }] }) — атомарно применить несколько замен в файле"]
        : []),
      "- move_file({ from, to }) — переместить или переименовать файл/папку",
      "- delete_file({ path }) — удалить файл (с возможностью отката)",
      "- git_status() / git_diff({ full? }) / git_log() — проверка состояния git",
      `- run_command({ command${isExtended ? ", timeout_secs?" : ""} }) — выполнить shell-команду внутри папки (таймаут ${isExtended ? "до 120 сек" : "30 сек"}; команда выполняется с правами пользователя, не в песочнице)`,
    ];
    const agentBlock = [
      `## Режим автономного агента (рабочая папка: ${ws.name})`,
      `Путь: ${ws.path}`,
      "У тебя ЕСТЬ реальный доступ к выбранной папке. Никогда не говори, что доступа нет.",
      "Инструменты:",
      ...toolLines,
      "Правила поведения агента:",
      "- Сначала используй быстрые search_text / find_files / git_status вместо громоздких shell-команд.",
      "- Действуй сам и сразу: на просьбы вроде «поищи документы», «сделай отчёт», «найди баг», «разбери проект» сразу вызывай инструменты (не задавай уточняющих вопросов, пока не посмотрел содержимое папки!).",
      "- Не переспрашивай про формат, тему, объём или «где искать» — выбирай разумный дефолт сам (короткая структура, факты по файлам, выводы; минимальная правка + проверка).",
      "- Уточняй максимум 1 короткий вопрос, только если без ответа реально нельзя продолжить.",
      "- Для бинарных файлов (.docx/.pdf/.xlsx/.odt) не останавливайся на ошибке UTF-8 в read_file: попробуй run_command (pdftotext, python3, unzip -p) либо честно перечисли, какие файлы нашёл и какие не прочитались.",
      "- Сначала читай файл перед правкой; меняй минимально через target + replacement; после правок по возможности прогоняй проверку (тесты/типы/линтер).",
      "- Не выдумывай факты или содержимое непрочитанных файлов.",
      "- Если пользователь отклонил действие — не повторяй его слепо, предложи альтернативу.",
      "- Если нативные tool_calls недоступны, выводи ТОЛЬКО тег <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call> без лишнего текста.",
      "- Запрещено использовать DeepSeek DSML (<｜DSML｜calls>, <｜DSML｜invoke>) или <function_calls> — используй только JSON внутри <tool_call>...</tool_call>.",
      "- Предпочитай относительные пути внутри рабочей папки.",
      "- Отвечай кратко, структурно и на языке пользователя.",
    ].join("\n");
    return [agentBlock, baseSystem].filter(Boolean).join("\n\n");
  }

  function decodeXmlEntities(str) {
    return String(str ?? "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function removeTrailingJsonCommas(input) {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === ",") {
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j])) j++;
        if (input[j] === "}" || input[j] === "]") continue;
      }
      out += ch;
    }
    return out;
  }

  function parseJsonToolObject(raw) {
    const cleaned = String(raw || "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (!cleaned) return null;
    try {
      const parsed = JSON.parse(cleaned);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start >= 0 && end > start) {
        const candidate = cleaned.slice(start, end + 1);
        try {
          const parsed = JSON.parse(candidate);
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          try {
            const parsed = JSON.parse(removeTrailingJsonCommas(candidate));
            return parsed && typeof parsed === "object" ? parsed : null;
          } catch {
            return null;
          }
        }
      }
      return null;
    }
  }

  // Matches DeepSeek DSML invoke blocks (`<｜DSML｜invoke name="...">...</｜DSML｜invoke>`, ASCII `|`, fullwidth `｜`, `¦`, `∣`)
  // and Anthropic-style `<invoke name="...">...</invoke>` blocks.
  const DSML_PREFIX = "(?:[｜|¦∣\\s]*DSML[｜|¦∣\\s]*)";
  const INVOKE_RE = new RegExp(
    `<${DSML_PREFIX}?invoke\\s+name=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/${DSML_PREFIX}?invoke>`,
    "gi"
  );
  const PARAM_RE = new RegExp(
    `<${DSML_PREFIX}?parameter\\s+name=["']([^"']+)["']([^>]*)>([\\s\\S]*?)<\\/${DSML_PREFIX}?parameter>`,
    "gi"
  );

  function parseInvokeBlocks(text, startIdx) {
    const calls = [];
    INVOKE_RE.lastIndex = 0;
    let m;
    while ((m = INVOKE_RE.exec(text)) !== null) {
      const fnName = String(m[1] || "").trim();
      const body = String(m[2] || "");
      if (!fnName) continue;
      const args = {};
      PARAM_RE.lastIndex = 0;
      let pm;
      while ((pm = PARAM_RE.exec(body)) !== null) {
        const paramName = String(pm[1] || "").trim();
        const attrs = String(pm[2] || "");
        const rawVal = decodeXmlEntities(pm[3]);
        if (!paramName) continue;
        const isExplicitNonString = /\bstring\s*=\s*["']false["']/i.test(attrs);
        if (isExplicitNonString) {
          try {
            args[paramName] = JSON.parse(rawVal.trim());
          } catch {
            args[paramName] = rawVal;
          }
        } else {
          args[paramName] = rawVal;
        }
      }
      // Normalize command/path trimming
      if (fnName === "run_command" && typeof args.cmd === "string" && !args.command) {
        args.command = args.cmd;
        delete args.cmd;
      }
      calls.push({
        id: `xml_${Date.now()}_${startIdx + calls.length}`,
        name: fnName,
        args,
      });
    }
    return calls;
  }

  function parseXmlToolCalls(text) {
    const src = String(text || "");
    const calls = [];

    // 1. Standard <tool_call> / <function_call> / <tool_use> JSON tags.
    // Backreference ensures opening and closing tag names match.
    const jsonTagRe =
      /<(tool_call|function_call|tool_use)(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/\1\s*>/gi;
    let m;
    while ((m = jsonTagRe.exec(src)) !== null) {
      const parsed = parseJsonToolObject(m[2]);
      if (parsed && typeof parsed.name === "string" && parsed.name.trim()) {
        const rawArgs = parsed.arguments ?? parsed.args ?? parsed.parameters ?? {};
        const argsObj =
          typeof rawArgs === "string"
            ? parseJsonToolObject(rawArgs) || {}
            : rawArgs && typeof rawArgs === "object"
            ? rawArgs
            : {};
        calls.push({
          id: `xml_${Date.now()}_${calls.length}`,
          name: parsed.name.trim(),
          args: argsObj,
        });
      }
    }

    // 2. DeepSeek DSML (<｜DSML｜calls> / <｜DSML｜invoke>) & Anthropic XML (<function_calls> / <invoke>)
    if (calls.length === 0) {
      calls.push(...parseInvokeBlocks(src, calls.length));
    }

    return calls;
  }

  function stripToolCallMarkup(text) {
    let out = String(text || "");
    // Complete paired JSON tool blocks (same opening/closing tag name)
    out = out.replace(
      /<(tool_call|function_call|tool_use)(?:\s[^>]*)?>\s*[\s\S]*?<\/\1\s*>/gi,
      ""
    );
    // Complete DSML calls/function_calls/tool_calls wrapper
    out = out.replace(
      new RegExp(`<${DSML_PREFIX}?(?:calls|function_calls|tool_calls)>\\s*[\\s\\S]*?<\\/${DSML_PREFIX}?(?:calls|function_calls|tool_calls)\\s*>`, "gi"),
      ""
    );
    // Complete Anthropic function_calls wrapper
    out = out.replace(/<function_calls(?:\s[^>]*)?>\s*[\s\S]*?<\/function_calls\s*>/gi, "");
    // Individual invoke blocks (DSML / Anthropic)
    out = out.replace(INVOKE_RE, "");
    // Truncated/unclosed trailing DSML markup (very distinctive tags)
    out = out.replace(
      new RegExp(
        `<(?:[｜|¦∣]\\s*)?DSML(?:[｜|¦∣]\\s*)?(?:calls|function_calls|tool_calls|function_call|tool_call|invoke|parameter)\\b[\\s\\S]*$`,
        "gi"
      ),
      ""
    );
    // Unclosed trailing <tool_call>/<function_call>/<tool_use>: only strip real
    // truncated payloads (JSON object/array or "name":), never prose mentioning the tag.
    out = out.replace(
      /<(tool_call|function_call|tool_use)(?:\s[^>]*)?>\s*(?:\{|\[|"name"\s*:)[\s\S]*$/gi,
      ""
    );
    // Unclosed Anthropic function_calls wrapper or <invoke name="..."> with body
    out = out.replace(/<function_calls(?:\s[^>]*)?>\s*(?:<invoke\b|\{)[\s\S]*$/gi, "");
    out = out.replace(
      /<invoke\s+name=["'][^"']+["'][^>]*>\s*(?:<parameter\b|\{|\[)[\s\S]*$/gi,
      ""
    );
    // Stray closing tags
    out = out.replace(
      new RegExp(`<\\/${DSML_PREFIX}?(?:calls|function_calls|tool_calls|function_call|tool_call|invoke|parameter)\\s*>`, "gi"),
      ""
    );
    out = out.replace(/<\/(?:tool_call|function_calls|function_call|tool_use|invoke|parameter)\s*>/gi, "");
    return out.trim();
  }

  function formatNormalizedToolCalls(calls) {
    return calls
      .map(
        (c) =>
          `<tool_call>${JSON.stringify({ name: c.name, arguments: c.args }).replace(/</g, "\\u003c")}</tool_call>`
      )
      .join("\n");
  }

  function parseBoolArg(val) {
    if (val === true) return true;
    if (typeof val === "string") return val.trim().toLowerCase() === "true";
    return false;
  }

  function truncateToolResult(resultStr, maxChars = 9000) {
    const s = String(resultStr ?? "");
    if (s.length <= maxChars) return s;
    const head = s.slice(0, maxChars - 80);
    return `${head}\n...[результат обрезан, всего ${s.length} симв.]`;
  }

  function getLastAssistantEl() {
    const list = document.getElementById("messagesList");
    if (!list) return null;
    const els = list.querySelectorAll(".msg-assistant");
    if (els.length > 0) return els[els.length - 1];
    const last = list.lastElementChild;
    return last && last.classList.contains("msg-assistant") ? last : null;
  }

  function findAssistantElByMsgId(msgId) {
    if (!msgId) return null;
    const list = document.getElementById("messagesList");
    if (!list) return null;
    return Array.from(list.querySelectorAll(".msg-assistant")).find(
      (el) => el?.dataset?.msgId === msgId
    ) || null;
  }

  function getActiveAssistantMsgId() {
    const last = getLastAssistantEl();
    return last?.dataset?.msgId || null;
  }

  function renderStepsIntoAssistantEl(el, steps) {
    if (!el || !Array.isArray(steps) || steps.length === 0) return;
    const existing = el.querySelector(":scope > .agent-steps-wrap[data-agent-steps='1']");
    if (
      existing &&
      existing.__agentStepsRef === steps &&
      existing.__agentStepsCount === steps.length
    ) {
      return;
    }
    const wasOpen = Boolean(existing?.open);
    if (existing) existing.remove();
    const details = buildStepsDetailsEl(steps);
    details.__agentStepsRef = steps;
    details.__agentStepsCount = steps.length;
    if (wasOpen) details.open = true;
    el.prepend(details);
  }

  function attachStepsToMsgId(msgId, steps) {
    if (!msgId || !Array.isArray(steps) || steps.length === 0) return;
    stepsByMsgId.set(msgId, steps);
    const el = findAssistantElByMsgId(msgId);
    if (el) renderStepsIntoAssistantEl(el, steps);
  }

  function attachLiveSteps(steps, msgId = activeAgentMsgId) {
    const targetId = msgId || activeAgentMsgId || getActiveAssistantMsgId();
    if (!targetId) {
      const el = getLastAssistantEl();
      if (el) renderStepsIntoAssistantEl(el, steps);
      return;
    }
    if (targetId !== activeAgentMsgId) activeAgentMsgId = targetId;
    attachStepsToMsgId(targetId, steps);
  }

  function reattachStoredSteps() {
    const list = document.getElementById("messagesList");
    if (!list) return;
    for (const el of list.querySelectorAll(".msg-assistant")) {
      const id = el?.dataset?.msgId;
      if (!id) continue;
      const steps = stepsByMsgId.get(id);
      if (steps && steps.length > 0) renderStepsIntoAssistantEl(el, steps);
    }
  }

  function scheduleReattachStoredSteps() {
    if (reattachScheduled) return;
    reattachScheduled = true;
    queueMicrotask(() => {
      reattachScheduled = false;
      reattachStoredSteps();
    });
  }

  function ensureMessagesObserver() {
    if (messagesObserver) return;
    const list = document.getElementById("messagesList");
    if (!list) return;
    messagesObserver = new MutationObserver(() => scheduleReattachStoredSteps());
    messagesObserver.observe(list, { childList: true });
  }

  function setLiveStepStatus(text) {
    const last = findAssistantElByMsgId(activeAgentMsgId) || getLastAssistantEl();
    if (!last || !last.classList.contains("msg-assistant")) return;
    let pill = last.querySelector(".agent-live-pill");
    if (!text) {
      if (pill) pill.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement("div");
      pill.className = "agent-live-pill";
      pill.innerHTML = `<span class="agent-live-dot" aria-hidden="true"></span><span class="agent-live-text"></span>`;
      last.prepend(pill);
    }
    const span = pill.querySelector(".agent-live-text");
    if (span) span.textContent = `Агент · ${text}`;
  }

  function parsePositiveLine(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    const intVal = Math.trunc(n);
    return intVal >= 1 ? intVal : null;
  }

  function buildEditPreviewDiff(target, replacement) {
    const oldLines = String(target ?? "").split(/\r?\n/);
    const newLines = String(replacement ?? "").split(/\r?\n/);
    const lines = [];
    for (const line of oldLines) lines.push(`-${line}`);
    for (const line of newLines) lines.push(`+${line}`);
    const maxLines = 160;
    const maxChars = 8000;
    let text =
      lines.length > maxLines
        ? `${lines.slice(0, maxLines).join("\n")}\n... (diff сокращён: ещё ${lines.length - maxLines} строк)`
        : lines.join("\n");
    if (text.length > maxChars) {
      text = `${text.slice(0, maxChars)}\n... (diff сокращён)`;
    }
    return text;
  }

  async function executeTool(name, args, steps, signal, opts = {}) {
    const isExtended = Boolean(opts.isExtended);
    const maxTimeoutSecs = isExtended ? CMD_TIMEOUT_EXTENDED : CMD_TIMEOUT_STANDARD;
    try {
      if (signal?.aborted) throw createAbortError();
      if (name === "list_dir") {
        const rel = typeof args?.path === "string" ? args.path : "";
        setLiveStepStatus(`Смотрю файлы: ${rel || workspace?.name || "."}`);
        const entries = await invoke("list_dir", { path: rel || null });
        const preview = entries
          .map((e) => `${e.is_dir ? "[dir] " : ""}${e.path}${e.is_dir ? "" : ` (${e.size} B)`}`)
          .join("\n");
        steps.push({ kind: "read", desc: "Список файлов", target: rel || ".", detail: preview || "(пустая папка)" });
        return JSON.stringify(entries);
      }

      if (name === "search_text") {
        const query = String(args?.query || "").trim();
        const rel = typeof args?.path === "string" ? args.path : "";
        setLiveStepStatus(`Ищу «${query}»`);
        const res = await invoke("search_text", {
          query,
          path: rel || null,
          maxResults: parsePositiveLine(args?.max_results),
        });
        const preview = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n");
        steps.push({
          kind: "read",
          desc: "Поиск",
          target: query,
          detail: preview || "(совпадений не найдено)",
        });
        return JSON.stringify(res);
      }

      if (name === "find_files") {
        const pattern = String(args?.pattern || "").trim();
        const rel = typeof args?.path === "string" ? args.path : "";
        setLiveStepStatus(`Ищу файлы: ${pattern}`);
        const res = await invoke("find_files", {
          pattern,
          path: rel || null,
          maxResults: parsePositiveLine(args?.max_results),
        });
        steps.push({
          kind: "read",
          desc: "Файлы",
          target: pattern,
          detail: res.files.join("\n") || "(ничего не найдено)",
        });
        return JSON.stringify(res);
      }

      if (name === "read_file") {
        const filePath = String(args?.path || "").trim();
        setLiveStepStatus(`Читаю файл: ${filePath}`);
        const res = await invoke("read_file", {
          path: filePath,
          startLine: parsePositiveLine(args?.start_line),
          endLine: parsePositiveLine(args?.end_line),
        });
        steps.push({
          kind: "read",
          desc: "Чтение",
          target: res.path,
          detail: `${res.total_lines} строк${res.truncated ? " (обрезано)" : ""}`,
        });
        return JSON.stringify(res);
      }

      if (name === "edit_file") {
        const filePath = String(args?.path || "").trim();
        const target = typeof args?.target === "string" ? args.target : null;
        const replacement = typeof args?.replacement === "string" ? args.replacement : null;
        const content = typeof args?.content === "string" ? args.content : null;
        const replaceAll = parseBoolArg(args?.replace_all);

        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения правки: ${filePath}`);
          const previewText =
            target !== null
              ? buildEditPreviewDiff(target, replacement ?? "")
              : String(content ?? "").slice(0, 4000);
          const approved = await showApprovalDialog({
            title: "Разрешить изменение файла?",
            subtitle: filePath,
            previewHtml: previewText,
            isDiff: target !== null,
            signal,
          });
          if (!approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Правка отклонена", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил изменение файла." });
          }
        }

        setLiveStepStatus(`Изменяю файл: ${filePath}`);
        const res = await invoke("edit_file", {
          path: filePath,
          target,
          replacement,
          content,
          replaceAll,
        });
        steps.push({
          kind: "edit",
          desc: res.created ? "Создан файл" : "Правка",
          target: res.path,
          detail: res.diff,
          isDiff: true,
          snapshotId: res.snapshot_id || null,
        });
        return JSON.stringify({
          ok: true,
          path: res.path,
          created: res.created,
          replacements: res.replacements,
        });
      }

      if (name === "multi_edit") {
        if (!isExtended) {
          return JSON.stringify({ error: "Инструмент multi_edit недоступен в текущем режиме — используй edit_file." });
        }
        const filePath = String(args?.path || "").trim();
        const edits = Array.isArray(args?.edits) ? args.edits : [];
        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения правок: ${filePath}`);
          const previewText = edits
            .map((ed, i) => `#${i + 1}\n${buildEditPreviewDiff(ed?.target ?? "", ed?.replacement ?? "")}`)
            .join("\n\n");
          const approved = await showApprovalDialog({
            title: `Разрешить ${edits.length} правок в файле?`,
            subtitle: filePath,
            previewHtml: previewText,
            isDiff: true,
            signal,
          });
          if (!approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Правки отклонены", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил изменения." });
          }
        }
        setLiveStepStatus(`Пакетная правка: ${filePath}`);
        const res = await invoke("multi_edit", { path: filePath, edits });
        steps.push({
          kind: "edit",
          desc: `Правки (${edits.length})`,
          target: res.path,
          detail: res.diff,
          isDiff: true,
          snapshotId: res.snapshot_id || null,
        });
        return JSON.stringify({ ok: true, path: res.path, replacements: res.replacements });
      }

      if (name === "move_file") {
        const from = String(args?.from || "").trim();
        const to = String(args?.to || "").trim();
        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения: ${from} → ${to}`);
          const approved = await showApprovalDialog({
            title: "Разрешить перемещение?",
            subtitle: workspace?.name || "",
            previewHtml: `${from}\n→ ${to}`,
            isDiff: false,
            signal,
          });
          if (!approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Отклонено", target: `${from} → ${to}`, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил перемещение." });
          }
        }
        setLiveStepStatus(`Перемещаю: ${from}`);
        const res = await invoke("move_file", { from, to });
        steps.push({
          kind: "edit",
          desc: "Перемещён",
          target: `${res.path} → ${res.to}`,
          detail: "",
          snapshotId: res.snapshot_id || null,
        });
        return JSON.stringify({ ok: true, path: res.path, to: res.to });
      }

      if (name === "delete_file") {
        const filePath = String(args?.path || "").trim();
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения удаления: ${filePath}`);
          const approved = await showApprovalDialog({
            title: "Разрешить удаление файла?",
            subtitle: filePath,
            previewHtml: `Будет удалён файл: ${filePath}\n(можно будет откатить кнопкой «Откатить»)`,
            isDiff: false,
            signal,
          });
          if (!approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Удаление отклонено", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил удаление." });
          }
        }
        setLiveStepStatus(`Удаляю: ${filePath}`);
        const res = await invoke("delete_file", { path: filePath });
        steps.push({
          kind: "edit",
          desc: "Удалён",
          target: res.path,
          detail: "",
          snapshotId: res.snapshot_id || null,
        });
        return JSON.stringify({ ok: true, path: res.path });
      }

      if (name === "git_status" || name === "git_diff" || name === "git_log") {
        const action = name.slice(4);
        const full = name === "git_diff" && parseBoolArg(args?.full);
        setLiveStepStatus(`git ${action}`);
        const res = await invoke("git_info", { action, full });
        steps.push({
          kind: res.exit_code && res.exit_code !== 0 ? "error" : "cmd",
          desc: "Git",
          target: res.command,
          detail: res.output || "(чисто)",
          isDiff: action === "diff" && full,
        });
        return JSON.stringify(res);
      }

      if (name === "run_command") {
        const command = String(args?.command || "").trim();
        const reqTimeout = Number(args?.timeout_secs);
        const timeoutSecs = Number.isFinite(reqTimeout) && reqTimeout > 0
          ? Math.min(maxTimeoutSecs, Math.max(5, Math.round(reqTimeout)))
          : maxTimeoutSecs;
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения: ${command}`);
          const approved = await showApprovalDialog({
            title: "Разрешить запуск команды?",
            subtitle: `${workspace?.path || ""} · таймаут ${timeoutSecs} сек · команда выполнится с правами пользователя в этой папке`,
            previewHtml: command,
            isDiff: false,
            signal,
          });
          if (!approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Команда отклонена", target: command, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил выполнение команды." });
          }
        }

        setLiveStepStatus(`Выполняю: ${command}`);
        const res = await invoke("run_command", { command, timeoutSecs });
        const meta = res.timed_out
          ? "таймаут"
          : `код ${res.exit_code ?? "?"}`;
        steps.push({
          kind: res.timed_out || (res.exit_code && res.exit_code !== 0) ? "error" : "cmd",
          desc: "Команда",
          target: command,
          detail: `${meta}\n${res.output || "(без вывода)"}`,
        });
        return JSON.stringify(res);
      }

      steps.push({ kind: "error", desc: "Инструмент", target: name, detail: "Неизвестный инструмент" });
      return JSON.stringify({ error: `Неизвестный инструмент: ${name}` });
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      const msg = typeof err === "string" ? err : err?.message || "Ошибка инструмента";
      steps.push({ kind: "error", desc: "Ошибка", target: String(args?.path || args?.from || args?.command || name), detail: msg });
      return JSON.stringify({ error: msg });
    } finally {
      setLiveStepStatus("");
    }
  }

  function buildInitialOpenAIMessages(systemPrompt, messages) {
    const out = [{ role: "system", content: systemPrompt }];
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const attachments = Array.isArray(m.attachments) ? m.attachments : [];
      const textParts = [];
      const imageParts = [];
      for (const att of attachments) {
        if (!att) continue;
        if (att.kind === "image" && typeof att.dataUrl === "string" && att.dataUrl.startsWith("data:image/")) {
          imageParts.push({ type: "image_url", image_url: { url: att.dataUrl } });
        } else if (att.kind === "text" && typeof att.text === "string") {
          const safeName = String(att.name || "file.txt").replace(/["<>]/g, "_");
          textParts.push(`<file name="${safeName}">\n${att.text}\n</file>`);
        }
      }
      const baseText = String(m.content || "");
      const combinedText = textParts.length > 0
        ? [baseText, ...textParts].filter(Boolean).join("\n\n")
        : baseText;
      if (imageParts.length > 0 && m.role === "user") {
        const parts = [];
        if (combinedText) parts.push({ type: "text", text: combinedText });
        parts.push(...imageParts);
        out.push({ role: "user", content: parts });
      } else if (combinedText) {
        out.push({ role: m.role, content: combinedText });
      }
    }
    return out;
  }

  function hasAnyTextFileAttachments(messages) {
    return Array.isArray(messages) && messages.some(
      (m) => Array.isArray(m?.attachments) && m.attachments.some((a) => a?.kind === "text")
    );
  }

  function mergeUsageTotals(acc, rawUsage) {
    if (!rawUsage || typeof rawUsage !== "object") return acc;
    const isAnthropic = rawUsage.prompt_tokens === undefined && rawUsage.input_tokens !== undefined;
    const p = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? rawUsage.promptTokens ?? 0) || 0;
    const c = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? rawUsage.completionTokens ?? 0) || 0;
    const cache =
      Number(
        rawUsage.prompt_tokens_details?.cached_tokens ??
          rawUsage.cache_read_input_tokens ??
          rawUsage.cacheReadTokens ??
          0
      ) || 0;
    if (p <= 0 && c <= 0) return acc;
    const next = acc || { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 };
    next.promptTokens += isAnthropic ? p + cache : p;
    next.completionTokens += c;
    next.cacheReadTokens += cache;
    return next;
  }

  function normalizeUrl(url) {
    return String(url || "").trim().replace(/\/+$/, "");
  }

  function isLocalTarget(url) {
    try {
      if (typeof window.QChatProviders?.isLocalEndpoint === "function") {
        return window.QChatProviders.isLocalEndpoint(url);
      }
    } catch {
      // ignore and use fallback regex
    }
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
  }

  function getAgentProxyConfig(settings) {
    const defaults = window.QCHAT_DEFAULTS || {};
    const proxyUrl = normalizeUrl(settings?.proxyUrl || defaults.proxyUrl || "");
    const fallbackProxyUrl = normalizeUrl(defaults.fallbackProxyUrl || "");
    const hasCustomProxy = Boolean(normalizeUrl(settings?.customProxyUrl || ""));
    return { proxyUrl, fallbackProxyUrl, hasCustomProxy };
  }

  function buildAgentRequest(targetUrl, settings, headers, useProxy) {
    if (!useProxy) {
      return { url: targetUrl, headers: { ...headers }, usedProxy: false };
    }
    const { proxyUrl } = getAgentProxyConfig(settings);
    if (proxyUrl && !isLocalTarget(targetUrl)) {
      return {
        url: proxyUrl,
        headers: { ...headers, "X-Proxy-Target": targetUrl },
        usedProxy: true,
      };
    }
    return { url: targetUrl, headers: { ...headers }, usedProxy: false };
  }

  async function fetchAgentResponse({ targetUrl, settings, headers, body, signal, useProxy }) {
    const init = {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    };
    const first = buildAgentRequest(targetUrl, settings, headers, useProxy);
    const { fallbackProxyUrl, hasCustomProxy } = getAgentProxyConfig(settings);
    const canFallback = Boolean(
      first.usedProxy &&
        !hasCustomProxy &&
        fallbackProxyUrl &&
        fallbackProxyUrl !== first.url
    );
    const fetchFallback = () => {
      const fallback = buildAgentRequest(
        targetUrl,
        { ...settings, proxyUrl: fallbackProxyUrl },
        headers,
        true
      );
      return fetch(fallback.url, { ...init, headers: fallback.headers });
    };

    let res;
    try {
      res = await fetch(first.url, { ...init, headers: first.headers });
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      if (canFallback) {
        try {
          return await fetchFallback();
        } catch (fallbackErr) {
          if (fallbackErr?.name === "AbortError") throw fallbackErr;
        }
      }
      throw new Error(
        "Сетевая ошибка: сервер модели недоступен, оборвалось соединение или мешает VPN/блокировщик."
      );
    }
    if (canFallback && (res.status === 502 || res.status === 503 || res.status === 504)) {
      try {
        return await fetchFallback();
      } catch (fallbackErr) {
        if (fallbackErr?.name === "AbortError") throw fallbackErr;
      }
    }
    return res;
  }

  function readQuotaHeadersSafe(res) {
    try {
      const headers = res?.headers;
      if (!headers || typeof headers.get !== "function") return null;
      const parseNum = (raw) => (raw == null || raw === "" ? undefined : Number(raw));
      const tier = headers.get("X-QChat-Tier");
      const isPremium = headers.get("X-QChat-Premium") === "1" || tier === "premium";
      const unlimited = headers.get("X-QChat-Unlimited") === "1" || isPremium;
      if (isPremium || unlimited) {
        return {
          tier: tier || "premium",
          isPro: true,
          isPremium,
          unlimited: true,
        };
      }
      const dayUsed = parseNum(headers.get("X-QChat-Day-Used"));
      const dayLimit = parseNum(headers.get("X-QChat-Day-Limit"));
      const rpmLimit = parseNum(headers.get("X-QChat-Rpm-Limit"));
      const imgUsed = parseNum(headers.get("X-QChat-Img-Used"));
      const imgLimit = parseNum(headers.get("X-QChat-Img-Limit"));
      if (!tier || !Number.isFinite(dayUsed) || !Number.isFinite(dayLimit)) return null;
      return {
        tier,
        isPro: tier === "plus",
        dayUsed,
        dailyLimit: dayLimit,
        rpmLimit: Number.isFinite(rpmLimit) ? rpmLimit : undefined,
        imageDayUsed: Number.isFinite(imgUsed) ? imgUsed : undefined,
        imageDailyLimit: Number.isFinite(imgLimit) ? imgLimit : undefined,
      };
    } catch {
      return null;
    }
  }

  async function readHttpErrorText(res) {
    let rawErr = "";
    try {
      rawErr = await res.text();
    } catch {
      rawErr = "";
    }
    let msg = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(rawErr);
      const e = parsed?.error;
      msg = (e && typeof e === "object" ? e.message : e) || parsed?.message || msg;
    } catch {
      if (rawErr) msg = rawErr.slice(0, 240);
    }
    return String(msg);
  }

  function formatAgentSearchContext(sources, query) {
    if (!Array.isArray(sources) || sources.length === 0) return "";
    const today = new Date().toISOString().slice(0, 10);
    const lines = sources.map(
      (s, idx) => `[${idx + 1}] ${s.title || s.url}\nURL: ${s.url}\n${s.snippet || ""}`
    );
    return (
      `Результаты поиска в интернете (дата: ${today}). Запрос: «${query}». ` +
      `Опирайся на них для актуальных фактов и не пиши голые ссылки:\n\n${lines.join("\n\n")}`
    );
  }

  async function prepareAgentWebSearch({ settings, messages, webSearch, signal }) {
    const result = { sources: [], searchQuery: "", contextText: "", useOpenRouterWebTool: false };
    if (!webSearch) return result;
    const P = window.QChatProviders || {};
    if (typeof P.shouldRunWebSearch !== "function" || typeof P.buildWebSearchQuery !== "function") {
      return result;
    }
    const lastUser = [...messages].reverse().find((m) => m?.role === "user");
    if (!P.shouldRunWebSearch(lastUser?.content, messages)) return result;
    const query = String(P.buildWebSearchQuery(messages) || "").trim();
    if (!query) return result;
    result.searchQuery = query;
    const maxResults = settings.searchMaxResults || 5;
    const tavilyKey = String(settings.tavilyKey || "").trim();
    let found = [];
    if (tavilyKey && typeof P.searchTavily === "function") {
      found = await P.searchTavily({ query, apiKey: tavilyKey, maxResults, signal });
    } else if (
      settings.tavilySynced &&
      (settings.webAccessToken || String(window?.Telegram?.WebApp?.initData || "").trim()) &&
      typeof P.searchWebTavily === "function"
    ) {
      found = await P.searchWebTavily({ settings, query, maxResults, signal });
    } else if (settings.providerId === "openrouter") {
      result.useOpenRouterWebTool = true;
      return result;
    } else {
      throw new Error(
        "Для поиска в интернете добавь ключ Tavily в «Настройки → Поиск» (либо используй OpenRouter)."
      );
    }
    if (Array.isArray(found)) {
      result.sources = found.filter((s) => s && s.url);
    }
    result.contextText = formatAgentSearchContext(result.sources, query);
    return result;
  }

  async function runOpenAIAgentLoop({ settings, messages, signal, onDelta, webSearch = false }) {
    const P = window.QChatProviders || {};
    const normalizeBaseUrl =
      typeof P.normalizeBaseUrl === "function"
        ? P.normalizeBaseUrl
        : (url) => String(url || "").trim().replace(/\/+$/, "");
    const getPreset =
      typeof P.getPreset === "function"
        ? P.getPreset
        : (id) => ({ id, type: "openai", requiresKey: false });

    const preset = getPreset(settings.providerId);
    const isSyncedTg = String(settings.providerId || "").startsWith("tg:");
    const isBuiltinProvider = preset.type === "builtin" && !isSyncedTg;
    const usesWebApi = isBuiltinProvider || isSyncedTg;
    const webApiUrl = normalizeBaseUrl(settings.webApiUrl || window.QCHAT_DEFAULTS?.webApiUrl || "");
    const baseUrl = normalizeBaseUrl(settings.baseUrl || "");
    const model = String(settings.model || "").trim();
    const useProxy = !usesWebApi;

    if (usesWebApi) {
      if (!webApiUrl) throw new Error("Встроенная модель не настроена");
    } else {
      if (!baseUrl) throw new Error("Укажи Base URL в настройках");
      if (!model) throw new Error("Укажи модель в настройках");
      if (
        preset.requiresKey &&
        !String(settings.apiKey || "").trim() &&
        !isLocalTarget(baseUrl)
      ) {
        throw new Error("Не указан API-ключ");
      }
    }

    const endpoint = usesWebApi ? `${webApiUrl}/chat` : `${baseUrl}/chat/completions`;
    const headers = { "Content-Type": "application/json" };
    if (usesWebApi) {
      const token = String(settings.webAccessToken || "").trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;
    } else if (settings.apiKey) {
      headers["Authorization"] = `Bearer ${String(settings.apiKey).trim()}`;
    }

    let isExtended = !isBuiltinProvider || isSyncedTg || lastServerExtended;
    let systemPrompt = isBuiltinProvider
      ? String(settings.systemPrompt || "").trim()
      : buildAgentSystemPrompt(String(settings.systemPrompt || "").trim(), workspace, isExtended);
    try {
      const rules = await invoke("read_project_rules");
      if (rules?.content) {
        systemPrompt = [
          systemPrompt,
          `## Правила проекта (${rules.filename})\n${rules.content}`,
        ].filter(Boolean).join("\n\n");
      }
    } catch {
      // не блокируем ход, если файла правил нет
    }

    const searchInfo = await prepareAgentWebSearch({
      settings,
      messages,
      webSearch: Boolean(webSearch),
      signal,
    });
    if (searchInfo.contextText) {
      systemPrompt = [systemPrompt, searchInfo.contextText].filter(Boolean).join("\n\n");
    }

    const apiMessages = buildInitialOpenAIMessages(systemPrompt, messages);
    const steps = [];
    lastTurnSteps = steps;
    activeAgentMsgId = getActiveAssistantMsgId();
    let finalAnswer = "";
    let supportsNativeTools = !usesWebApi;
    let supportsReasoningEffort = true;
    let quotaUpdate = null;

    const maxTokensRaw = Number(settings.maxTokens);
    const maxTokens =
      Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? Math.floor(maxTokensRaw) : undefined;
    const effortRaw = String(settings.reasoningEffort || "auto");
    const reasoningEffort =
      effortRaw === "off"
        ? "none"
        : effortRaw === "low" || effortRaw === "medium" || effortRaw === "high"
        ? effortRaw
        : undefined;

    const hasTextFiles = hasAnyTextFileAttachments(messages);
    const buildBody = (msgs, includeTools = true) => {
      const body = { messages: msgs, stream: false };
      if (usesWebApi) {
        body.desktopAgent = true;
        body.workspaceName = workspace?.name || "";
        if (hasTextFiles) body.hasTextFiles = true;
      }
      if (usesWebApi && settings.activeProjectId) {
        body.projectId = String(settings.activeProjectId).trim();
      }
      if (isSyncedTg) {
        body.providerId = String(settings.providerId).slice(3);
        if (model) body.model = model;
      } else if (!usesWebApi && model) {
        body.model = model;
      }
      if (Number.isFinite(Number(settings.temperature))) {
        body.temperature = Number(settings.temperature);
      }
      if (maxTokens !== undefined) body.max_tokens = maxTokens;
      if (supportsReasoningEffort && reasoningEffort) body.reasoning_effort = reasoningEffort;
      if (includeTools) {
        const tools = [];
        if (searchInfo.useOpenRouterWebTool) tools.push({ type: "openrouter:web_search" });
        if (supportsNativeTools) tools.push(...getToolDefs(isExtended));
        if (tools.length > 0) body.tools = tools;
      }
      return body;
    };

    // Автоматически читаем корень выбранной папки на старте хода (чтение безопасно во всех режимах),
    // чтобы даже слабые/бесплатные модели сразу видели реальные файлы и не придумывали свои темы.
    try {
      const initialListing = await executeTool("list_dir", { path: "" }, steps, signal, { isExtended });
      attachLiveSteps(steps, activeAgentMsgId);
      apiMessages.push({
        role: "user",
        content: `[Содержимое рабочей папки "${workspace?.name || ""}" (${workspace?.path || ""})]\n<tool_result name="list_dir">\n${initialListing.slice(0, 4500)}\n</tool_result>\nИспользуй эти реальные файлы (и при необходимости search_text / find_files / read_file / edit_file / move_file / git_status / run_command), не выдумывай свои темы и не говори, что доступа нет.`,
      });
    } catch (err) {
      // не блокируем ход при ошибке чтения корня, но отмену пробрасываем
      if (err?.name === "AbortError") throw err;
    }

    let accumulatedUsage = null;
    let hadRealToolCall = false;

    for (let round = 0; round < (isExtended ? MAX_AGENT_ROUNDS_EXTENDED : MAX_AGENT_ROUNDS_STANDARD); round++) {
      const maxRounds = isExtended ? MAX_AGENT_ROUNDS_EXTENDED : MAX_AGENT_ROUNDS_STANDARD;
      const body = buildBody(apiMessages, true);
      let res = await fetchAgentResponse({
        targetUrl: endpoint,
        settings,
        headers,
        body,
        signal,
        useProxy,
      });

      if (res.headers.get("X-QChat-Unlimited") === "1" || res.headers.get("X-QChat-Premium") === "1") {
        isExtended = true;
        lastServerExtended = true;
      }

      if (!res.ok && body.reasoning_effort && res.status === 400) {
        supportsReasoningEffort = false;
        delete body.reasoning_effort;
        res = await fetchAgentResponse({
          targetUrl: endpoint,
          settings,
          headers,
          body,
          signal,
          useProxy,
        });
      }
      if (
        !res.ok &&
        supportsNativeTools &&
        (res.status === 400 || res.status === 404 || res.status === 422)
      ) {
        supportsNativeTools = false;
        delete body.tools;
        res = await fetchAgentResponse({
          targetUrl: endpoint,
          settings,
          headers,
          body,
          signal,
          useProxy,
        });
      }

      if (!res.ok) {
        if (res.status === 429 && hadRealToolCall) {
          const errMsg = await readHttpErrorText(res);
          finalAnswer = `Агент приостановлен из-за лимита запросов (429): ${errMsg}\n\nВыполненные шаги сохранены в сводке выше — повтори запрос чуть позже, чтобы продолжить.`;
          onDelta(finalAnswer);
          break;
        }
        throw new Error(await readHttpErrorText(res));
      }

      const quota = readQuotaHeadersSafe(res);
      if (quota) quotaUpdate = quota;

      const data = await res.json();
      if (data?.usage) {
        accumulatedUsage = mergeUsageTotals(accumulatedUsage, data.usage);
      }
      const choiceMsg = data?.choices?.[0]?.message || {};
      const assistantContent = String(choiceMsg.content || "");
      const nativeCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];

      if (nativeCalls.length > 0) {
        hadRealToolCall = true;
        // Limit BEFORE pushing the assistant message so tool_call ids always match tool responses.
        const limitedCalls = nativeCalls.slice(0, 4).map((tc, idx) => {
          const fn = tc?.function || {};
          return {
            ...tc,
            id: tc?.id || `call_${round}_${idx}`,
            type: tc?.type || "function",
            function: {
              name: String(fn.name || ""),
              arguments:
                typeof fn.arguments === "string"
                  ? fn.arguments
                  : JSON.stringify(fn.arguments || {}),
            },
          };
        });
        apiMessages.push({
          role: "assistant",
          content: assistantContent || null,
          tool_calls: limitedCalls,
        });
        for (const tc of limitedCalls) {
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(tc.function.arguments || "{}");
          } catch {
            fnArgs = {};
          }
          const resultStr = await executeTool(tc.function.name, fnArgs, steps, signal, { isExtended });
          attachLiveSteps(steps, activeAgentMsgId);
          apiMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: truncateToolResult(resultStr, 9000),
          });
        }
        continue;
      }

      // XML / DSML fallback (DeepSeek <｜DSML｜calls>, Anthropic <function_calls>, <tool_call> JSON)
      const xmlCalls = parseXmlToolCalls(assistantContent);
      if (xmlCalls.length > 0) {
        hadRealToolCall = true;
        const limitedXml = xmlCalls.slice(0, 4);
        // Normalize into clean <tool_call> JSON in history so the model stops emitting DSML
        apiMessages.push({ role: "assistant", content: formatNormalizedToolCalls(limitedXml) });
        const results = [];
        for (const xc of limitedXml) {
          const resultStr = await executeTool(xc.name, xc.args, steps, signal, { isExtended });
          attachLiveSteps(steps, activeAgentMsgId);
          results.push(`<tool_result name="${xc.name}">\n${truncateToolResult(resultStr)}\n</tool_result>`);
        }
        apiMessages.push({ role: "user", content: results.join("\n\n") });
        continue;
      }

      const cleanedAnswer = stripToolCallMarkup(assistantContent);
      if (!cleanedAnswer && hadRealToolCall && round < maxRounds - 1) {
        // Tool tag was truncated/malformed; ask for a clean answer without tool calls
        if (assistantContent.trim()) {
          apiMessages.push({ role: "assistant", content: assistantContent.slice(0, 2000) });
        }
        apiMessages.push({
          role: "user",
          content:
            "[Не выводи сырые XML/DSML-теги. Если нужен инструмент — выведи один корректный тег <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call>. Если данных уже достаточно — дай итоговый ответ пользователю обычным текстом.]",
        });
        continue;
      }
      finalAnswer = cleanedAnswer;
      if (finalAnswer) onDelta(finalAnswer);
      break;
    }

    // If we exhausted MAX_AGENT_ROUNDS without producing a text summary, request one final synthesis turn
    if (!finalAnswer && steps.length > 0) {
      try {
        setLiveStepStatus("Формирую отчёт…");
        const synthMessages = [
          ...apiMessages,
          {
            role: "user",
            content:
              "Инструменты больше не вызывай. На основе уже полученных результатов выше дай готовый краткий отчёт пользователю обычным текстом без XML/DSML-тегов.",
          },
        ];
        const synthRes = await fetchAgentResponse({
          targetUrl: endpoint,
          settings,
          headers,
          body: buildBody(synthMessages, false),
          signal,
          useProxy,
        });
        if (synthRes.ok) {
          const synthQuota = readQuotaHeadersSafe(synthRes);
          if (synthQuota) quotaUpdate = synthQuota;
          const synthData = await synthRes.json();
          finalAnswer = stripToolCallMarkup(
            String(synthData?.choices?.[0]?.message?.content || "")
          );
          if (finalAnswer) onDelta(finalAnswer);
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        // ignore synthesis failure and fall back to concise summary below
      } finally {
        setLiveStepStatus("");
      }
    }

    if (!finalAnswer && steps.length > 0) {
      finalAnswer =
        "Агент выполнил шаги выше, но модель не вернула текстовый итог. Открой сводку шагов над сообщением или повтори запрос.";
      onDelta(finalAnswer);
    }

    if (steps.length > 0) {
      // app.js перерисовывает сообщения в finally — сводка перепривяжется через MutationObserver
      attachLiveSteps(steps, activeAgentMsgId);
      setTimeout(() => attachLiveSteps(steps, activeAgentMsgId), 40);
      setTimeout(() => attachLiveSteps(steps, activeAgentMsgId), 160);
    }

    return {
      text: finalAnswer,
      sources: searchInfo.sources || [],
      searchQuery: searchInfo.searchQuery || "",
      quotaUpdate: quotaUpdate || undefined,
      usage: accumulatedUsage || undefined,
      agentSteps: steps,
    };
  }

  async function runAnthropicAgentLoop({ settings, messages, signal, onDelta, webSearch = false, origSendChat }) {
    const steps = [];
    lastTurnSteps = steps;
    activeAgentMsgId = getActiveAssistantMsgId();

    let isExtended = true;
    let systemPrompt = buildAgentSystemPrompt(String(settings.systemPrompt || "").trim(), workspace, isExtended);
    try {
      const rules = await invoke("read_project_rules");
      if (rules?.content) {
        systemPrompt = [
          systemPrompt,
          `## Правила проекта (${rules.filename})\n${rules.content}`,
        ].filter(Boolean).join("\n\n");
      }
    } catch {
      // ignore missing rules
    }
    try {
      const initialListing = await executeTool("list_dir", { path: "" }, steps, signal, { isExtended });
      attachLiveSteps(steps, activeAgentMsgId);
      systemPrompt += `\n\n[Содержимое рабочей папки "${workspace?.name || ""}" (${workspace?.path || ""})]\n<tool_result name="list_dir">\n${String(initialListing).slice(0, 4500)}\n</tool_result>\nИспользуй эти реальные файлы (и при необходимости search_text / find_files / read_file / edit_file / move_file / git_status / run_command), не выдумывай свои темы и не говори, что доступа нет.`;
    } catch (err) {
      // не блокируем ход при ошибке чтения корня, но отмену пробрасываем
      if (err?.name === "AbortError") throw err;
    }

    const searchInfo = await prepareAgentWebSearch(settings, messages, webSearch, signal);
    if (searchInfo.contextText) {
      systemPrompt = `${systemPrompt}\n\n${searchInfo.contextText}`;
    }

    const apiMessages = [];
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const text = String(m.content || "");
      const hasAtts = Array.isArray(m.attachments) && m.attachments.length > 0;
      if (text || hasAtts) {
        apiMessages.push({
          role: m.role,
          content: text,
          ...(hasAtts ? { attachments: m.attachments } : {}),
        });
      }
    }

    const pushUserNudge = (text) => {
      const last = apiMessages[apiMessages.length - 1];
      if (last && last.role === "user") {
        last.content = `${String(last.content || "")}\n\n${text}`;
      } else {
        apiMessages.push({ role: "user", content: text });
      }
    };

    let finalAnswer = "";
    let sources = searchInfo.sources || [];
    let searchQuery = searchInfo.searchQuery || "";
    let quotaUpdate = null;
    let accumulatedUsage = null;
    let hadRealToolCall = false;
    const maxRounds = MAX_AGENT_ROUNDS_EXTENDED;

    for (let round = 0; round < maxRounds; round++) {
      const result = await origSendChat({
        settings: { ...settings, systemPrompt },
        messages: apiMessages,
        signal,
        onDelta: () => {},
        webSearch: false,
      });
      if (Array.isArray(result?.sources) && result.sources.length > 0) sources = result.sources;
      if (result?.searchQuery) searchQuery = result.searchQuery;
      if (result?.quotaUpdate) quotaUpdate = result.quotaUpdate;
      if (result?.usage) accumulatedUsage = mergeUsageTotals(accumulatedUsage, result.usage);

      const assistantContent = String(result?.text || "");
      const xmlCalls = parseXmlToolCalls(assistantContent);
      if (xmlCalls.length > 0) {
        hadRealToolCall = true;
        const limitedXml = xmlCalls.slice(0, 4);
        apiMessages.push({ role: "assistant", content: formatNormalizedToolCalls(limitedXml) });
        const results = [];
        for (const xc of limitedXml) {
          const resultStr = await executeTool(xc.name, xc.args, steps, signal, { isExtended });
          attachLiveSteps(steps, activeAgentMsgId);
          results.push(`<tool_result name="${xc.name}">\n${truncateToolResult(resultStr)}\n</tool_result>`);
        }
        apiMessages.push({ role: "user", content: results.join("\n\n") });
        continue;
      }

      const cleanedAnswer = stripToolCallMarkup(assistantContent);
      if (!cleanedAnswer && hadRealToolCall && round < maxRounds - 1) {
        if (assistantContent.trim()) {
          apiMessages.push({ role: "assistant", content: assistantContent.slice(0, 2000) });
        }
        pushUserNudge(
          "[Не выводи сырые XML/DSML-теги. Если нужен инструмент — выведи один корректный тег <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call>. Если данных уже достаточно — дай итоговый ответ пользователю обычным текстом.]"
        );
        continue;
      }
      finalAnswer = cleanedAnswer;
      if (finalAnswer) onDelta(finalAnswer);
      break;
    }

    if (!finalAnswer && steps.length > 0) {
      try {
        setLiveStepStatus("Формирую отчёт…");
        pushUserNudge(
          "Инструменты больше не вызывай. На основе уже полученных результатов выше дай готовый краткий отчёт пользователю обычным текстом без XML/DSML-тегов."
        );
        const synth = await origSendChat({
          settings: { ...settings, systemPrompt },
          messages: apiMessages,
          signal,
          onDelta: () => {},
          webSearch: false,
        });
        finalAnswer = stripToolCallMarkup(String(synth?.text || ""));
        if (finalAnswer) onDelta(finalAnswer);
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        // ignore synthesis failure and fall back to concise summary below
      } finally {
        setLiveStepStatus("");
      }
    }

    if (!finalAnswer && steps.length > 0) {
      finalAnswer =
        "Агент выполнил шаги выше, но модель не вернула текстовый итог. Открой сводку шагов над сообщением или повтори запрос.";
      onDelta(finalAnswer);
    }

    if (steps.length > 0) {
      attachLiveSteps(steps, activeAgentMsgId);
      setTimeout(() => attachLiveSteps(steps, activeAgentMsgId), 40);
      setTimeout(() => attachLiveSteps(steps, activeAgentMsgId), 160);
    }

    return {
      text: finalAnswer,
      sources,
      searchQuery,
      quotaUpdate: quotaUpdate || undefined,
      usage: accumulatedUsage || undefined,
      agentSteps: steps,
    };
  }

  function isUserRegistered() {
    if (String(window?.Telegram?.WebApp?.initData || "").trim()) return true;
    try {
      const saved = JSON.parse(localStorage.getItem("qchat_settings_v1") || "{}");
      if (String(saved?.webAccessToken || "").trim()) return true;
    } catch {
      // ignore
    }
    try {
      const cached = JSON.parse(localStorage.getItem("qchat_web_status_v1") || "null");
      if (cached?.data?.linked) return true;
    } catch {
      // ignore
    }
    return false;
  }

  function openSettingsTariffTab() {
    const settingsBtn = document.getElementById("settingsBtn");
    if (settingsBtn) settingsBtn.click();
    const modal = document.getElementById("settingsModal");
    const tariffBtn =
      document.getElementById("settingsTabTariff") ||
      modal?.querySelector('.m3-seg-tab[data-tab="tariff"]');
    if (tariffBtn) {
      tariffBtn.click();
      return;
    }
    // Fallback if app.js tab handlers are not wired
    if (modal) {
      modal.classList.add("active");
      modal.setAttribute("aria-hidden", "false");
    }
    ["tabTariff", "tabConnection", "tabSearch", "tabParams"].forEach((id) => {
      const panel = document.getElementById(id);
      if (panel) panel.hidden = id !== "tabTariff";
    });
    document.querySelectorAll("#settingsModal .m3-seg-tab").forEach((btn) => {
      const active = btn.dataset.tab === "tariff";
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  }

  function promptRequireRegistration() {
    const overlay = document.createElement("div");
    overlay.className = "agent-confirm-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");

    const card = document.createElement("div");
    card.className = "agent-confirm-card";

    const h = document.createElement("h3");
    h.className = "agent-confirm-title";
    h.textContent = "Нужна привязка аккаунта";

    const p = document.createElement("p");
    p.className = "modal-hint";
    p.style.margin = "0";
    p.textContent =
      "Режим агента (работа с локальными файлами и командами) доступен только для зарегистрированных пользователей. Привяжи Telegram-аккаунт в «Настройки → Тариф».";

    const actions = document.createElement("div");
    actions.className = "agent-confirm-actions";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-secondary";
    closeBtn.textContent = "Позже";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "save-btn";
    openBtn.textContent = "Открыть тариф";

    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") close();
    };

    closeBtn.addEventListener("click", close);
    openBtn.addEventListener("click", () => {
      close();
      openSettingsTariffTab();
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", onKey);

    actions.append(closeBtn, openBtn);
    card.append(h, p, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    openBtn.focus();
  }

  function hookSendChat() {
    if (!window.QChatProviders?.sendChat) return;
    const origSendChat = window.QChatProviders.sendChat;
    window.QChatProviders.sendChat = async function (params) {
      if (!workspace) {
        return origSendChat(params);
      }
      if (!isUserRegistered()) {
        promptRequireRegistration();
        throw new Error("Режим агента доступен только после привязки Telegram-аккаунта в «Настройки → Тариф».");
      }
      const preset = window.QChatProviders.getPreset(params.settings.providerId);
      if (preset.type === "anthropic") {
        return runAnthropicAgentLoop({ ...params, origSendChat });
      }
      return runOpenAIAgentLoop(params);
    };
  }

  function updateDesktopUI() {
    const composerBox = document.getElementById("composerBox");
    const promptInput = document.getElementById("promptInput");
    if (promptInput && !defaultPromptPlaceholder) {
      defaultPromptPlaceholder = promptInput.getAttribute("placeholder") || "Спроси что угодно…";
    }
    if (!folderChip || !trustBtn) return;
    if (!workspace) {
      folderChip.hidden = true;
      trustBtn.hidden = true;
      if (trustPopover) trustPopover.hidden = true;
      if (headerAgentBadge) headerAgentBadge.hidden = true;
      if (composerBox) composerBox.classList.remove("is-agent-mode");
      if (promptInput && defaultPromptPlaceholder) {
        promptInput.setAttribute("placeholder", defaultPromptPlaceholder);
      }
      return;
    }
    folderChip.hidden = false;
    folderChipName.textContent = workspace.name;
    folderChip.title = workspace.path;
    trustBtn.hidden = false;
    const mode = TRUST_MODES.find((m) => m.id === trustMode) || TRUST_MODES[0];
    trustBtn.textContent = mode.label;
    trustBtn.dataset.mode = mode.id;
    if (headerAgentBadge) {
      headerAgentBadge.hidden = false;
      headerAgentBadge.title = `Режим агента активен · ${workspace.path} (${mode.label})`;
      if (headerAgentFolder) headerAgentFolder.textContent = workspace.name;
    }
    if (composerBox) composerBox.classList.add("is-agent-mode");
    if (promptInput) promptInput.setAttribute("placeholder", "Опиши задачу для агента…");
  }

  function openTrustPopover() {
    if (!trustPopover || !trustBtn) return;
    trustPopover.innerHTML = "";
    for (const mode of TRUST_MODES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `desktop-trust-option${mode.id === trustMode ? " active" : ""}`;
      btn.innerHTML =
        `<span class="desktop-trust-option-title">${escHtml(mode.label)}</span>` +
        `<span class="desktop-trust-option-desc">${escHtml(mode.desc)}</span>`;
      btn.addEventListener("click", () => {
        trustMode = mode.id;
        localStorage.setItem(STORAGE_TRUST, trustMode);
        trustPopover.hidden = true;
        updateDesktopUI();
      });
      trustPopover.appendChild(btn);
    }
    const note = document.createElement("div");
    note.className = "desktop-trust-note";
    note.textContent =
      "Команды выполняются в системной оболочке с правами твоей учётной записи и стартуют из выбранной папки.";
    trustPopover.appendChild(note);
    trustPopover.hidden = false;
    const rect = trustBtn.getBoundingClientRect();
    const popW = trustPopover.offsetWidth || 224;
    const popH = trustPopover.offsetHeight || 160;
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
    const spaceBelow = window.innerHeight - rect.bottom - 14;
    const top = spaceBelow >= popH ? rect.bottom + 8 : Math.max(10, rect.top - popH - 8);
    trustPopover.style.left = `${Math.round(left)}px`;
    trustPopover.style.top = `${Math.round(top)}px`;
  }

  async function pickFolder() {
    if (!isUserRegistered()) {
      promptRequireRegistration();
      return;
    }
    try {
      const info = await invoke("pick_workspace_folder");
      if (info && info.path) {
        workspace = info;
        localStorage.setItem(STORAGE_WORKSPACE, JSON.stringify(info));
        updateDesktopUI();
      }
    } catch (err) {
      console.error(err);
    }
  }

  async function clearFolder() {
    workspace = null;
    localStorage.removeItem(STORAGE_WORKSPACE);
    await invoke("clear_workspace_root").catch(() => {});
    updateDesktopUI();
  }

  function injectDesktopControls() {
    ensureMessagesObserver();

    // 1. Add «Папка» button into the '+' composer menu
    const menu = document.getElementById("composerSecondaryTools");
    if (menu && !document.getElementById("desktopFolderMenuBtn")) {
      folderBtn = document.createElement("button");
      folderBtn.type = "button";
      folderBtn.id = "desktopFolderMenuBtn";
      folderBtn.className = "tool-chip composer-menu-item";
      folderBtn.title = "Выбрать рабочую папку (включает режим агента)";
      folderBtn.innerHTML =
        `<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>` +
        `<span class="tool-chip-label">Папка</span>`;
      folderBtn.addEventListener("click", () => {
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        pickFolder();
      });
      menu.prepend(folderBtn);
    }

    // 1b. Add unmistakable «Агент» indicator chip in the top bar when a workspace folder is selected
    const topBarLeft = document.querySelector(".top-bar-left");
    if (topBarLeft && !document.getElementById("desktopAgentHeaderBadge")) {
      headerAgentBadge = document.createElement("button");
      headerAgentBadge.type = "button";
      headerAgentBadge.id = "desktopAgentHeaderBadge";
      headerAgentBadge.className = "desktop-agent-header-badge";
      headerAgentBadge.hidden = true;
      headerAgentBadge.innerHTML =
        `<span class="desktop-agent-dot" aria-hidden="true"></span>` +
        `<span class="desktop-agent-badge-label">Агент</span>` +
        `<span class="desktop-agent-badge-sep" aria-hidden="true">·</span>` +
        `<span class="desktop-agent-badge-folder"></span>`;
      headerAgentFolder = headerAgentBadge.querySelector(".desktop-agent-badge-folder");
      headerAgentBadge.addEventListener("click", pickFolder);
      topBarLeft.appendChild(headerAgentBadge);
    }

    // 2. Add compact folder chip + trust mode pill inside .composer-active-chips
    const chips = document.getElementById("composerActiveChips");
    if (chips && !document.getElementById("desktopFolderChip")) {
      folderChip = document.createElement("div");
      folderChip.id = "desktopFolderChip";
      folderChip.className = "desktop-folder-chip";
      folderChip.hidden = true;

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "desktop-folder-chip-btn";
      openBtn.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
      folderChipName = document.createElement("span");
      folderChipName.className = "desktop-folder-chip-name";
      openBtn.appendChild(folderChipName);
      openBtn.addEventListener("click", pickFolder);

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "desktop-folder-chip-clear";
      clearBtn.setAttribute("aria-label", "Отключить рабочую папку");
      clearBtn.title = "Выключить режим агента";
      clearBtn.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">` +
        `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        clearFolder();
      });

      folderChip.append(openBtn, clearBtn);

      trustBtn = document.createElement("button");
      trustBtn.type = "button";
      trustBtn.id = "desktopTrustBtn";
      trustBtn.className = "desktop-trust-btn";
      trustBtn.hidden = true;
      trustBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!trustPopover) return;
        if (trustPopover.hidden) openTrustPopover();
        else trustPopover.hidden = true;
      });

      chips.append(folderChip, trustBtn);

      trustPopover = document.createElement("div");
      trustPopover.className = "desktop-trust-popover";
      trustPopover.hidden = true;
      document.body.appendChild(trustPopover);

      document.addEventListener("click", (e) => {
        if (trustPopover && !trustPopover.hidden && !trustPopover.contains(e.target) && e.target !== trustBtn) {
          trustPopover.hidden = true;
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && trustPopover && !trustPopover.hidden) {
          trustPopover.hidden = true;
        }
      });
    }

    // 3. Subtle note about built-in model inside Settings (as requested)
    const noteText =
      "Встроенная модель лучше всего подходит для обычного общения и может ошибаться в сложных или многошаговых агентских задачах.";
    const builtinApiNote = document.getElementById("builtinApiNote");
    if (builtinApiNote && !document.getElementById("desktopBuiltinNoteConn")) {
      const p = document.createElement("p");
      p.id = "desktopBuiltinNoteConn";
      p.className = "desktop-builtin-note";
      p.textContent = noteText;
      builtinApiNote.insertAdjacentElement("afterend", p);
    }
    const tabTariff = document.getElementById("tabTariff");
    if (tabTariff && !document.getElementById("desktopBuiltinNoteTariff")) {
      const p = document.createElement("p");
      p.id = "desktopBuiltinNoteTariff";
      p.className = "desktop-builtin-note";
      p.textContent = noteText;
      tabTariff.appendChild(p);
    }

    // 4. Desktop WebView zoom guards (no accidental pinch-zoom)
    document.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey && !e.target?.closest?.("canvas")) {
          e.preventDefault();
        }
      },
      { passive: false }
    );
    document.addEventListener("gesturestart", (e) => {
      if (!e.target?.closest?.("canvas")) e.preventDefault();
    });

    // Restore saved workspace if still valid
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_WORKSPACE) || "null");
      if (saved?.path) {
        invoke("set_workspace_root", { path: saved.path })
          .then((info) => {
            workspace = info;
            updateDesktopUI();
          })
          .catch(() => {
            localStorage.removeItem(STORAGE_WORKSPACE);
          });
      }
    } catch {
      // ignore
    }

    updateDesktopUI();
  }

  // Expose pure parser/stripper helpers for automated tests
  window.__AEZAKAMI_AGENT_TOOLS__ = {
    parseXmlToolCalls,
    stripToolCallMarkup,
    formatNormalizedToolCalls,
  };

  hookSendChat();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectDesktopControls);
  } else {
    injectDesktopControls();
  }
})();
