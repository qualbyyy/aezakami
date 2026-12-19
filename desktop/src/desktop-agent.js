/* ============================================================
   desktop-agent.js — AezakamiAI Desktop (Tauri v2)
   Подключается между providers.js и app.js без форка bio/chat/.
   ============================================================ */
(function () {
  "use strict";

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") return;

  const STORAGE_WORKSPACE = "qchat_desktop_workspace_v1";
  const STORAGE_TRUST = "qchat_desktop_trust_v1";
  const MAX_AGENT_ROUNDS = 12;

  const TRUST_MODES = [
    {
      id: "ask",
      label: "Спрашивать",
      desc: "Чтение без спроса, правки и команды — с подтверждением",
    },
    {
      id: "auto_edit",
      label: "Авто-правки",
      desc: "Чтение и правки файлов автоматически, команды — с подтверждением",
    },
    {
      id: "auto_all",
      label: "Всё авто",
      desc: "Все действия внутри выбранной папки выполняются сами",
    },
  ];

  const TOOL_DEFS_OPENAI = [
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
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "run_command",
        description: "Выполнить shell-команду внутри рабочей папки (таймаут 30 сек).",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Точная команда для запуска." },
          },
          required: ["command"],
        },
      },
    },
  ];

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
  let activeConfirmResolver = null;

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
        `<span class="agent-step-status ${statusCls}">${statusText}</span>`;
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

  function showApprovalDialog({ title, subtitle, previewHtml, isDiff }) {
    return new Promise((resolve) => {
      if (activeConfirmResolver) {
        activeConfirmResolver(false);
        activeConfirmResolver = null;
      }
      activeConfirmResolver = resolve;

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

      const finish = (ok) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        if (activeConfirmResolver === resolve) activeConfirmResolver = null;
        resolve(ok);
      };

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      };

      denyBtn.addEventListener("click", () => finish(false));
      allowBtn.addEventListener("click", () => finish(true));
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) finish(false);
      });
      document.addEventListener("keydown", onKey);

      actions.append(denyBtn, allowBtn);
      card.append(h, sub, pre, actions);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      allowBtn.focus();
    });
  }

  function buildAgentSystemPrompt(baseSystem, ws) {
    const agentBlock = [
      `## Режим автономного агента (рабочая папка: ${ws.name})`,
      `Путь: ${ws.path}`,
      "У тебя ЕСТЬ реальный доступ к выбранной папке. Никогда не говори, что доступа нет.",
      "Инструменты:",
      "- list_dir({ path? }) — посмотреть файлы и папки",
      "- read_file({ path, start_line?, end_line? }) — прочитать текстовый файл UTF-8",
      "- edit_file({ path, target?, replacement?, content? }) — точечно изменить или создать файл",
      "- run_command({ command }) — выполнить shell-команду внутри папки (таймаут 30 сек)",
      "Правила поведения агента:",
      "- Действуй сам и сразу: на просьбы вроде «поищи документы», «сделай отчёт», «найди баг», «разбери проект» ПЕРВЫМ шагом вызывай list_dir (не задавай уточняющих вопросов, пока не посмотрел содержимое папки!).",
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

  function parseJsonToolObject(raw) {
    const cleaned = String(raw || "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (!cleaned) return null;
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start >= 0 && end > start) {
        const candidate = cleaned.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1");
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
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

    // 1. Standard <tool_call> / <function_call> / <tool_use> JSON tags
    const jsonTagRe = /<(?:tool_call|function_call|tool_use)>\s*([\s\S]*?)\s*<\/(?:tool_call|function_call|tool_use)>/gi;
    let m;
    while ((m = jsonTagRe.exec(src)) !== null) {
      const parsed = parseJsonToolObject(m[1]);
      if (parsed && typeof parsed.name === "string") {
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
    // Complete blocks
    out = out.replace(
      /<(?:tool_call|function_call|tool_use)>[\s\S]*?<\/(?:tool_call|function_call|tool_use)>/gi,
      ""
    );
    out = out.replace(
      new RegExp(`<${DSML_PREFIX}?calls>[\\s\\S]*?<\\/${DSML_PREFIX}?calls>`, "gi"),
      ""
    );
    out = out.replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, "");
    out = out.replace(INVOKE_RE, "");
    // Truncated/unclosed trailing tool-call tags (e.g. cut off by max_tokens)
    out = out.replace(
      new RegExp(`<${DSML_PREFIX}?(?:calls|invoke|parameter)\\b[\\s\\S]*$`, "gi"),
      ""
    );
    out = out.replace(/<(?:tool_call|function_calls|function_call|tool_use|invoke)\b[\s\S]*$/gi, "");
    // Stray closing tags
    out = out.replace(new RegExp(`<\\/${DSML_PREFIX}?(?:calls|invoke|parameter)>`, "gi"), "");
    out = out.replace(/<\/(?:tool_call|function_calls|function_call|tool_use|invoke|parameter)>/gi, "");
    return out.trim();
  }

  function formatNormalizedToolCalls(calls) {
    return calls
      .map((c) => `<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`)
      .join("\n");
  }

  function truncateToolResult(resultStr, maxChars = 9000) {
    const s = String(resultStr ?? "");
    if (s.length <= maxChars) return s;
    const head = s.slice(0, maxChars - 80);
    return `${head}\n...[результат обрезан, всего ${s.length} симв.]`;
  }

  function setLiveStepStatus(text) {
    const list = document.getElementById("messagesList");
    if (!list) return;
    const last = list.querySelector(".msg-assistant:last-of-type") || list.lastElementChild;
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

  async function executeTool(name, args, steps) {
    try {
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

      if (name === "read_file") {
        const filePath = String(args?.path || "").trim();
        setLiveStepStatus(`Читаю файл: ${filePath}`);
        const res = await invoke("read_file", {
          path: filePath,
          startLine: Number.isFinite(Number(args?.start_line)) ? Number(args.start_line) : null,
          endLine: Number.isFinite(Number(args?.end_line)) ? Number(args.end_line) : null,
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

        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения правки: ${filePath}`);
          const previewText =
            target !== null
              ? `--- target\n${target}\n+++ replacement\n${replacement ?? ""}`
              : String(content ?? "").slice(0, 4000);
          const approved = await showApprovalDialog({
            title: "Разрешить изменение файла?",
            subtitle: filePath,
            previewHtml: previewText,
            isDiff: target !== null,
          });
          if (!approved) {
            steps.push({ kind: "error", desc: "Правка отклонена", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил изменение файла." });
          }
        }

        setLiveStepStatus(`Изменяю файл: ${filePath}`);
        const res = await invoke("edit_file", { path: filePath, target, replacement, content });
        steps.push({
          kind: "edit",
          desc: res.created ? "Создан файл" : "Правка",
          target: res.path,
          detail: res.diff,
          isDiff: true,
        });
        return JSON.stringify({ ok: true, path: res.path, created: res.created, replacements: res.replacements });
      }

      if (name === "run_command") {
        const command = String(args?.command || "").trim();
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения: ${command}`);
          const approved = await showApprovalDialog({
            title: "Разрешить запуск команды?",
            subtitle: workspace?.path || "",
            previewHtml: command,
            isDiff: false,
          });
          if (!approved) {
            steps.push({ kind: "error", desc: "Команда отклонена", target: command, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил выполнение команды." });
          }
        }

        setLiveStepStatus(`Выполняю: ${command}`);
        const res = await invoke("run_command", { command });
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
      const msg = typeof err === "string" ? err : err?.message || "Ошибка инструмента";
      steps.push({ kind: "error", desc: "Ошибка", target: String(args?.path || args?.command || name), detail: msg });
      return JSON.stringify({ error: msg });
    } finally {
      setLiveStepStatus("");
    }
  }

  function buildInitialOpenAIMessages(systemPrompt, messages) {
    const out = [{ role: "system", content: systemPrompt }];
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const text = String(m.content || "");
      if (text) out.push({ role: m.role, content: text });
    }
    return out;
  }

  function attachLiveSteps(steps) {
    const list = document.getElementById("messagesList");
    if (!list || steps.length === 0) return;
    const last = list.querySelector(".msg-assistant:last-of-type") || list.lastElementChild;
    if (!last || !last.classList.contains("msg-assistant")) return;
    const old = last.querySelector(".agent-steps-wrap[data-agent-steps='1']");
    if (old) old.remove();
    last.prepend(buildStepsDetailsEl(steps));
  }

  async function runOpenAIAgentLoop({ settings, messages, signal, onDelta }) {
    const { normalizeBaseUrl, getPreset, isLocalEndpoint } = window.QChatProviders;
    const preset = getPreset(settings.providerId);
    const isSyncedTg = String(settings.providerId || "").startsWith("tg:");
    const isBuiltin = preset.type === "builtin" || isSyncedTg;
    const webApiUrl = normalizeBaseUrl(settings.webApiUrl || window.QCHAT_DEFAULTS?.webApiUrl || "");
    const baseUrl = normalizeBaseUrl(settings.baseUrl || "");
    const model = String(settings.model || "").trim();

    if (!isBuiltin && preset.requiresKey && !String(settings.apiKey || "").trim() && !isLocalEndpoint(baseUrl)) {
      throw new Error("Не указан API-ключ");
    }

    const endpoint = isBuiltin ? `${webApiUrl}/chat` : `${baseUrl}/chat/completions`;
    const headers = { "Content-Type": "application/json" };
    if (isBuiltin) {
      const token = String(settings.webAccessToken || "").trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;
    } else if (settings.apiKey) {
      headers["Authorization"] = `Bearer ${String(settings.apiKey).trim()}`;
    }

    const systemPrompt = isBuiltin
      ? String(settings.systemPrompt || "").trim()
      : buildAgentSystemPrompt(String(settings.systemPrompt || "").trim(), workspace);
    const apiMessages = buildInitialOpenAIMessages(systemPrompt, messages);
    const steps = [];
    lastTurnSteps = steps;
    let finalAnswer = "";
    let supportsNativeTools = !isBuiltin;

    // Автоматически читаем корень выбранной папки на старте хода (чтение безопасно во всех режимах),
    // чтобы даже слабые/бесплатные модели сразу видели реальные файлы и не придумывали свои темы.
    try {
      const initialListing = await executeTool("list_dir", { path: "" }, steps);
      attachLiveSteps(steps);
      apiMessages.push({
        role: "user",
        content: `[Содержимое рабочей папки "${workspace?.name || ""}" (${workspace?.path || ""})]\n<tool_result name="list_dir">\n${initialListing.slice(0, 4500)}\n</tool_result>\nИспользуй эти реальные файлы (и при необходимости read_file / edit_file / run_command), не выдумывай свои темы и не говори, что доступа нет.`,
      });
    } catch {
      // не блокируем ход при ошибке чтения корня
    }

    for (let round = 0; round < MAX_AGENT_ROUNDS; round++) {
      const body = {
        messages: apiMessages,
        stream: false,
      };
      if (isBuiltin) {
        body.desktopAgent = true;
        body.workspaceName = workspace?.name || "";
      }
      if (!isBuiltin && model) body.model = model;
      if (isSyncedTg) {
        body.providerId = String(settings.providerId).slice(3);
        if (model) body.model = model;
      }
      if (Number.isFinite(Number(settings.temperature))) {
        body.temperature = Number(settings.temperature);
      }
      if (supportsNativeTools) {
        body.tools = TOOL_DEFS_OPENAI;
      }

      let res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok && supportsNativeTools && (res.status === 400 || res.status === 404 || res.status === 422)) {
        supportsNativeTools = false;
        delete body.tools;
        res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        });
      }

      if (!res.ok) {
        const rawErr = await res.text().catch(() => "");
        let msg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(rawErr);
          msg = parsed?.error?.message || parsed?.error || msg;
        } catch {
          if (rawErr) msg = rawErr.slice(0, 240);
        }
        throw new Error(String(msg));
      }

      const data = await res.json();
      const choiceMsg = data?.choices?.[0]?.message || {};
      const assistantContent = String(choiceMsg.content || "");
      const nativeCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];

      if (nativeCalls.length > 0) {
        apiMessages.push({
          role: "assistant",
          content: assistantContent || null,
          tool_calls: nativeCalls,
        });
        for (const tc of nativeCalls.slice(0, 4)) {
          const fnName = tc?.function?.name || "";
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(tc?.function?.arguments || "{}");
          } catch {
            fnArgs = {};
          }
          const resultStr = await executeTool(fnName, fnArgs, steps);
          attachLiveSteps(steps);
          apiMessages.push({
            role: "tool",
            tool_call_id: tc.id || `call_${round}`,
            content: resultStr,
          });
        }
        continue;
      }

      // XML / DSML fallback (DeepSeek <｜DSML｜calls>, Anthropic <function_calls>, <tool_call> JSON)
      const xmlCalls = parseXmlToolCalls(assistantContent);
      if (xmlCalls.length > 0) {
        // Normalize into clean <tool_call> JSON in history so the model stops emitting DSML
        apiMessages.push({ role: "assistant", content: formatNormalizedToolCalls(xmlCalls.slice(0, 4)) });
        const results = [];
        for (const xc of xmlCalls.slice(0, 4)) {
          const resultStr = await executeTool(xc.name, xc.args, steps);
          attachLiveSteps(steps);
          results.push(`<tool_result name="${xc.name}">\n${truncateToolResult(resultStr)}\n</tool_result>`);
        }
        apiMessages.push({ role: "user", content: results.join("\n\n") });
        continue;
      }

      const cleanedAnswer = stripToolCallMarkup(assistantContent);
      if (!cleanedAnswer && steps.length > 0 && round < MAX_AGENT_ROUNDS - 1) {
        // Tool tag was truncated/malformed; ask for a clean answer without tool calls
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
        const synthBody = {
          messages: [
            ...apiMessages,
            {
              role: "user",
              content:
                "Инструменты больше не вызывай. На основе уже полученных результатов выше дай готовый краткий отчёт пользователю обычным текстом без XML/DSML-тегов.",
            },
          ],
          stream: false,
        };
        if (isBuiltin) {
          synthBody.desktopAgent = true;
          synthBody.workspaceName = workspace?.name || "";
        }
        if (!isBuiltin && model) synthBody.model = model;
        if (isSyncedTg) {
          synthBody.providerId = String(settings.providerId).slice(3);
          if (model) synthBody.model = model;
        }
        const synthRes = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(synthBody), signal });
        if (synthRes.ok) {
          const synthData = await synthRes.json();
          finalAnswer = stripToolCallMarkup(String(synthData?.choices?.[0]?.message?.content || ""));
          if (finalAnswer) onDelta(finalAnswer);
        }
      } catch {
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
      // app.js перерисовывает сообщения в finally — повторно навесим сводку после тика
      setTimeout(() => attachLiveSteps(steps), 40);
      setTimeout(() => attachLiveSteps(steps), 160);
    }

    return { text: finalAnswer, sources: [] };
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
      const settingsBtn = document.getElementById("settingsBtn");
      if (settingsBtn) settingsBtn.click();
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
        // Anthropic API doesn't use OpenAI tool schema — pass through cleanly with workspace context note
        const nextSettings = {
          ...params.settings,
          systemPrompt: buildAgentSystemPrompt(params.settings.systemPrompt, workspace),
        };
        return origSendChat({ ...params, settings: nextSettings });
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
