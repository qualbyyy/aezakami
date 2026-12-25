/* ============================================================
   desktop-agent.js — αezαkαmi Agent (Tauri v2)
   Подключается между providers.js и app.js без форка qualbyyy/aezakami.
   ============================================================ */
(function () {
  "use strict";

  function isTouchDevice() {
    return (
      typeof window !== "undefined" &&
      (window.matchMedia?.("(pointer: coarse)").matches ||
        window.matchMedia?.("(hover: none)").matches ||
        (navigator.maxTouchPoints > 0 && window.innerWidth <= 900))
    );
  }

  function focusInputDesktopOnly(el) {
    if (!el || typeof el.focus !== "function" || isTouchDevice()) return;
    el.focus();
  }

  const invoke = window.__TAURI__?.core?.invoke;
  const androidBridge =
    typeof window !== "undefined" && window.AndroidAgentBridge?.isAvailable?.()
      ? window.AndroidAgentBridge
      : null;
  let activeAgentAbortController = null;
  function applyAndroidInsetsObj(data) {
    if (!data || typeof data !== "object" || typeof document === "undefined") return;
    const root = document.documentElement?.style;
    if (!root) return;
    const top = Number(data.top) || 0;
    const bottom = Number(data.bottom) || 0;
    const left = Number(data.left) || 0;
    const right = Number(data.right) || 0;
    const ime = Number(data.ime) || 0;
    root.setProperty("--android-inset-top", `${top}px`);
    root.setProperty("--android-inset-bottom", `${bottom}px`);
    root.setProperty("--android-inset-left", `${left}px`);
    root.setProperty("--android-inset-right", `${right}px`);
    root.setProperty("--android-ime-bottom", `${ime}px`);
    if (document.body) {
      document.body.classList.add("is-android-app");
      document.body.classList.toggle("has-android-ime", ime > 1);
    }
  }
  function syncAndroidInsets() {
    if (!androidBridge) return;
    try {
      const raw = androidBridge.getWindowInsets?.();
      if (raw) applyAndroidInsetsObj(JSON.parse(raw));
    } catch {
      // ignore
    }
  }
  let lastAndroidBarsDark = null;
  function syncAndroidSystemBarsTheme() {
    if (!androidBridge || typeof androidBridge.setSystemBarsTheme !== "function") return;
    try {
      const explicit = document.documentElement?.dataset?.theme;
      const isDark =
        explicit === "dark" ||
        (explicit !== "light" &&
          Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches));
      if (lastAndroidBarsDark === isDark) return;
      androidBridge.setSystemBarsTheme(isDark);
      lastAndroidBarsDark = isDark;
    } catch {
      // ignore
    }
  }
  function arrayBufferToBase64(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }
  function blobToBase64(blob) {
    if (typeof FileReader !== "undefined") {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || "");
          const commaIdx = result.indexOf(",");
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
        };
        reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
    }
    return blob.arrayBuffer().then(arrayBufferToBase64);
  }
  function notifySavedToast(text) {
    const toast = document.getElementById("toast");
    const toastText = document.getElementById("toastText");
    if (toast && toastText) {
      toastText.textContent = text;
      toast.classList.add("visible");
      setTimeout(() => toast.classList.remove("visible"), 3200);
      return;
    }
    try {
      const el = document.createElement("div");
      el.className = "toast visible agent-error-toast";
      el.setAttribute("role", "status");
      el.textContent = text;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 3200);
    } catch {
      // ignore
    }
  }
  if (typeof window !== "undefined") {
    window.__AEZAKAMI_ANDROID_INSETS_CHANGED__ = applyAndroidInsetsObj;
    window.__AEZAKAMI_ANDROID_STOP_AGENT__ = () => {
      try {
        activeAgentAbortController?.abort();
      } catch {
        // ignore
      }
      try {
        androidBridge?.stopAgentService?.();
      } catch {
        // ignore
      }
    };
    window.__aezSaveBlob = async function (blob, filename) {
      if (!androidBridge || typeof androidBridge.saveBase64File !== "function") {
        return false;
      }
      try {
        const b64 = await blobToBase64(blob);
        const safeName = String(filename || "download.bin");
        const saved = androidBridge.saveBase64File(
          b64,
          safeName,
          blob?.type || "application/octet-stream"
        );
        if (!saved) return false;
        notifySavedToast(
          String(saved).startsWith("shared:")
            ? `Открыто меню "Поделиться": ${safeName}`
            : `Сохранено в Загрузки: ${safeName}`
        );
        return true;
      } catch {
        return false;
      }
    };
    window.__aezExtractPdfText = async function (arrayBuffer) {
      if (typeof invoke !== "function" || !arrayBuffer) return "";
      try {
        const b64 = arrayBufferToBase64(arrayBuffer);
        const text = await invoke("extract_pdf_base64", { base64Data: b64 });
        return typeof text === "string" ? text : "";
      } catch {
        return "";
      }
    };
    window.__aezCloseTopOverlay = function () {
      if (typeof activeConfirmCleanup === "function") {
        activeConfirmCleanup(false);
        return true;
      }
      const overlays = document.querySelectorAll(".agent-confirm-overlay, .android-sheet-overlay");
      if (overlays.length > 0) {
        const top = overlays[overlays.length - 1];
        const dismiss =
          top.querySelector(".close-modal-btn") ||
          top.querySelector(".btn-secondary");
        if (dismiss && typeof dismiss.click === "function") dismiss.click();
        else top.remove();
        return true;
      }
      if (typeof mentionPopover !== "undefined" && mentionPopover && !mentionPopover.hidden) {
        closeMentionPopover();
        return true;
      }
      if (typeof trustPopover !== "undefined" && trustPopover && !trustPopover.hidden) {
        trustPopover.hidden = true;
        return true;
      }
      if (typeof skillsPopover !== "undefined" && skillsPopover && !skillsPopover.hidden) {
        skillsPopover.hidden = true;
        return true;
      }
      return false;
    };
    window.__AEZAKAMI_ANDROID_BACK__ = () => {
      if (typeof window.__aezCloseTopOverlay === "function" && window.__aezCloseTopOverlay()) {
        return true;
      }
      if (typeof window.__aezCloseTopWebLayer === "function" && window.__aezCloseTopWebLayer()) {
        return true;
      }
      const secondaryTools = document.getElementById("composerSecondaryTools");
      if (secondaryTools && secondaryTools.classList.contains("is-open")) {
        secondaryTools.classList.remove("is-open");
        const plusBtn = document.getElementById("mobileToolsBtn");
        if (plusBtn) plusBtn.setAttribute("aria-expanded", "false");
        return true;
      }
      const openSelect = document.querySelector(".m3-select.is-open");
      if (openSelect) {
        openSelect.classList.remove("is-open");
        return true;
      }
      const openPopovers = ["modelPopover", "personaPopover", "reasoningPopover", "usagePopover"];
      for (const id of openPopovers) {
        const el = document.getElementById(id);
        if (el && !el.hidden) {
          el.hidden = true;
          return true;
        }
      }
      const openModal = document.querySelector(
        ".modal-overlay.active, .modal-overlay.open, .modal-overlay[aria-hidden='false']"
      );
      if (openModal) {
        const closeBtn =
          openModal.querySelector(".close-modal-btn") ||
          document.getElementById("confirmCancelBtn");
        if (closeBtn && typeof closeBtn.click === "function") closeBtn.click();
        return true;
      }
      const shell = document.getElementById("appShell");
      if (shell && shell.classList.contains("sidebar-open")) {
        shell.classList.remove("sidebar-open");
        return true;
      }
      return false;
    };
  }
  if (androidBridge && typeof document !== "undefined") {
    if (document.body) document.body.classList.add("is-android-app");
    syncAndroidInsets();
    syncAndroidSystemBarsTheme();
    window.addEventListener("load", syncAndroidInsets);
    window.addEventListener("resize", syncAndroidInsets);
    window.visualViewport?.addEventListener?.("resize", syncAndroidInsets);
    try {
      const themeObs = new MutationObserver(() => syncAndroidSystemBarsTheme());
      themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", syncAndroidSystemBarsTheme);
    } catch {
      // ignore
    }
  }
  function isAndroidPlatform() {
    return Boolean(androidBridge) || agentCapabilities?.platform === "android";
  }
  let githubStatus = {
    connected: false,
    login: null,
    name: null,
    avatarUrl: null,
    authMethod: null,
    clientId: null,
    activeRepo: null,
    activeBranch: null,
  };
  let githubRepos = [];
  let githubBranches = [];
  let githubRepoSearch = "";
  let githubAuthTab = "token";
  let githubDevicePollTimer = null;
  let githubDeviceState = null;
  function hasActiveGitHubRepo() {
    return Boolean(agentCapabilities.github && githubStatus?.connected && githubStatus?.activeRepo);
  }
  function stopGithubDevicePolling() {
    if (githubDevicePollTimer) {
      clearTimeout(githubDevicePollTimer);
      githubDevicePollTimer = null;
    }
  }
  const listen = window.__TAURI__?.event?.listen;
  if (typeof invoke !== "function") return;

  let nextHttpReqSeq = 1;
  async function desktopDirectFetch(targetUrl, init = {}) {
    if (typeof listen !== "function") {
      throw new Error("Встроенный HTTP-клиент αezαkαmi Agent недоступен.");
    }
    const signal = init.signal || null;
    if (signal?.aborted) {
      const abortErr = new Error("Запрос отменён.");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const id = `dp-${Date.now()}-${nextHttpReqSeq++}`;
    const method = String(init.method || "GET").toUpperCase();
    const rawHeaders = init.headers || {};
    const headers = {};
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => {
        headers[String(k)] = String(v);
      });
    } else if (typeof rawHeaders === "object") {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined && v !== null) headers[String(k)] = String(v);
      }
    }
    const body = typeof init.body === "string" ? init.body : undefined;
    const encoder = new TextEncoder();

    let streamController = null;
    let streamClosed = false;
    let closedError = null;
    let unlisten = null;
    const bufferedChunks = [];

    const cleanup = () => {
      if (unlisten) {
        const fn = unlisten;
        unlisten = null;
        Promise.resolve(fn()).catch(() => {});
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const closeStream = (errMsg = null) => {
      if (streamClosed) return;
      streamClosed = true;
      closedError = errMsg || null;
      cleanup();
      if (streamController) {
        try {
          if (errMsg) {
            streamController.error(new Error(errMsg));
          } else {
            streamController.close();
          }
        } catch {
          // stream already closed
        }
      }
    };

    const onAbort = () => {
      invoke("http_proxy_abort", { id }).catch(() => {});
      const abortErr = new Error("Запрос отменён.");
      abortErr.name = "AbortError";
      if (streamController && !streamClosed) {
        streamClosed = true;
        cleanup();
        try {
          streamController.error(abortErr);
        } catch {
          // ignore
        }
      } else {
        cleanup();
      }
    };

    unlisten = await listen("http-proxy-chunk", (event) => {
      const payload = event?.payload;
      if (!payload || payload.id !== id) return;
      if (payload.data) {
        const bytes = encoder.encode(String(payload.data));
        if (streamController && !streamClosed) {
          try {
            streamController.enqueue(bytes);
          } catch {
            // ignore
          }
        } else if (!streamClosed) {
          bufferedChunks.push(bytes);
        }
      }
      if (payload.done) {
        closeStream(payload.error || null);
      }
    });

    if (signal?.aborted) {
      cleanup();
      throw createAbortError();
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    let meta;
    try {
      meta = await invoke("http_proxy_stream", {
        req: { id, url: String(targetUrl), method, headers, body },
      });
    } catch (err) {
      cleanup();
      if (signal?.aborted) {
        const abortErr = new Error("Запрос отменён.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      throw new Error(typeof err === "string" ? err : err?.message || "Ошибка встроенного прокси.");
    }

    const readable = new ReadableStream({
      start(controller) {
        streamController = controller;
        while (bufferedChunks.length > 0) {
          controller.enqueue(bufferedChunks.shift());
        }
        if (streamClosed) {
          try {
            if (closedError) {
              controller.error(new Error(closedError));
            } else {
              controller.close();
            }
          } catch {
            // ignore
          }
        }
      },
      cancel() {
        invoke("http_proxy_abort", { id }).catch(() => {});
        streamClosed = true;
        cleanup();
      },
    });

    const respHeaders = new Headers(meta?.headers || {});
    return new Response([204, 205, 304].includes(meta?.status) ? null : readable, {
      status: Number(meta?.status || 200),
      statusText: String(meta?.statusText || ""),
      headers: respHeaders,
    });
  }

  if (typeof listen === "function") {
    window.QChatDesktopHttp = { fetch: desktopDirectFetch };
  }

  const STORAGE_WORKSPACE = "qchat_desktop_workspace_v1";
  const STORAGE_TRUST = "qchat_desktop_trust_v1";
  const STORAGE_SKILLS = "qchat_desktop_skills_v1";
  const STORAGE_LEGACY_RECIPES = "qchat_desktop_recipes_v1";
  const STORAGE_SKILL_PREFS = "qchat_desktop_skill_prefs_v1";
  const STORAGE_AGENT_PREFS = "qchat_desktop_agent_prefs_v1";
  const MAX_AGENT_ROUNDS_STANDARD = 12;
  const MAX_AGENT_ROUNDS_EXTENDED = 30;
  const CMD_TIMEOUT_STANDARD = 30;
  const CMD_TIMEOUT_EXTENDED = 120;
  const OFFICE_DOC_EXT_RE = /\.(pdf|docx|pptx|xlsx|xls|ods|xlsb)$/i;
  let lastServerExtended = false;

  const BUILTIN_SKILLS = [
    {
      id: "builtin_notes",
      title: "Конспект и шпаргалка",
      tag: "Учёба",
      prompt:
        "Изучи материалы (PDF, DOCX, PPTX, текстовые файлы) в этой папке и сделай понятный конспект с ключевыми терминами, выводами и 5 вопросами для самопроверки. Сохрани результат в файл Конспект.md.",
      fillOnly: false,
    },
    {
      id: "builtin_docs_summary",
      title: "Сводка по документам",
      tag: "Работа",
      prompt:
        "Сделай обзор папки через inspect_folder, прочитай документы (PDF, DOCX, таблицы, презентации) и собери краткую сводку: о чём каждый файл, важные даты, суммы, дедлайны и риски.",
      fillOnly: false,
    },
    {
      id: "builtin_table",
      title: "Собрать таблицу (CSV)",
      tag: "Данные",
      prompt:
        "Извлеки структурированные данные из файлов этой папки и сохрани аккуратную таблицу Сводка.csv (UTF-8, с заголовками), готовую для открытия в Excel или Google Таблицах.",
      fillOnly: false,
    },
    {
      id: "builtin_find",
      title: "Найти нужное в файлах",
      tag: "Поиск",
      prompt: "Найди во всех файлах и документах этой папки информацию про: ",
      fillOnly: true,
    },
    {
      id: "builtin_organize",
      title: "Навести порядок в папке",
      tag: "Файлы",
      prompt:
        "Посмотри содержимое папки через inspect_folder и аккуратно разложи файлы по понятным подпапкам (например: Документы, Таблицы, Презентации, Изображения, Прочее). Ничего не удаляй — только перемещение.",
      fillOnly: false,
    },
    {
      id: "builtin_proofread",
      title: "Вычитать и улучшить текст",
      tag: "Текст",
      prompt:
        "Прочитай текстовый или Word-документ в папке, найди опечатки, повторы и тяжёлые формулировки, и предложи улучшенный вариант (укажи файл, если их несколько): ",
      fillOnly: true,
    },
  ];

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
      desc: "Агент читает файлы сам. Для изменений и запуска команд он спросит разрешение.",
    },
    {
      id: "auto_edit",
      label: "Автоправки",
      desc: "Агент сам правит файлы и создаёт коммиты и ветки. Удаление, команды и запросы на слияние требуют разрешения.",
    },
    {
      id: "auto_all",
      label: "Автономно",
      desc: "Все действия без подтверждения, включая удаление файлов, команды, GitHub и MCP.",
    },
  ];

  const TOOL_DEFS_BASE = [
    {
      type: "function",
      function: {
        name: "inspect_folder",
        description:
          "Быстрый обзор рабочей папки за 1 шаг: дерево файлов (до глубины 2–3), счётчик по расширениям, недавно изменённые файлы и общий размер.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Подпапка (пусто — корень рабочей папки)." },
            max_depth: { type: "number", description: "Глубина дерева (1–4, по умолчанию 2)." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_document",
        description:
          "Прочитать офисный документ внутри рабочей папки: PDF, DOCX, PPTX, XLSX, XLS, ODS, CSV, TSV.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к документу." },
            sheet: { type: "string", description: "Имя листа для таблиц XLSX/ODS (необязательно)." },
            start_row: { type: "number", description: "Начальная строка для таблиц/CSV (1-indexed)." },
            max_rows: { type: "number", description: "Максимум строк для таблиц/CSV (по умолчанию 80)." },
            offset_chars: { type: "number", description: "Смещение в символах для PDF/DOCX/PPTX." },
            max_chars: { type: "number", description: "Максимум символов (по умолчанию 10000)." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_dir",
        description: "Показать список файлов и папок внутри рабочей папки.",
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
        description: "Поиск файлов по имени или маске (например *.pdf, *.docx, *.xlsx, config).",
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
        name: "run_script",
        description:
          "Сохранить и выполнить скрипт автоматизации (python, node или shell) внутри рабочей папки. Возвращает вывод и список созданных/изменённых файлов.",
        parameters: {
          type: "object",
          properties: {
            runtime: { type: "string", enum: ["python", "node", "shell"], description: "Среда выполнения: python, node или shell." },
            filename: { type: "string", description: "Путь скрипта внутри папки (необязательно, по умолчанию _scripts/run_*.ext)." },
            code: { type: "string", description: "Код скрипта (можно опустить, если запускаешь существующий filename)." },
            args: { type: "array", items: { type: "string" }, description: "Аргументы командной строки (необязательно)." },
            timeout_secs: { type: "number", description: "Таймаут в секундах (необязательно)." },
          },
          required: ["runtime"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "configure_harness",
        description:
          "Посмотреть или изменить безопасные настройки харнесса агента: навыки (добавить/удалить/вкл-выкл встроенный), личные правила агента, таймаут скриптов (30/60/120), автозапуск навыков и запоминание рабочей папки. Режим подтверждений (trust_mode) менять нельзя.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["get", "add_skill", "remove_skill", "toggle_builtin_skill", "set_rules", "set_prefs"],
              description: "Действие над настройками харнесса.",
            },
            title: { type: "string", description: "Название навыка (для add_skill / remove_skill)." },
            prompt: { type: "string", description: "Инструкция навыка (для add_skill)." },
            tag: { type: "string", description: "Тег/категория навыка (необязательно)." },
            fill_only: { type: "boolean", description: "Только подставлять в поле ввода (для add_skill)." },
            skill_id: { type: "string", description: "ID встроенного или пользовательского навыка." },
            enabled: { type: "boolean", description: "Включить или выключить встроенный навык." },
            custom_instructions: { type: "string", description: "Личные правила агента (для set_rules)." },
            auto_run_skills: { type: "boolean", description: "Запускать навыки сразу по клику (для set_prefs)." },
            remember_workspace: { type: "boolean", description: "Запоминать рабочую папку при запуске (для set_prefs)." },
            script_timeout_secs: { type: "number", description: "Таймаут скриптов: 30, 60 или 120 (для set_prefs)." },
          },
          required: ["action"],
        },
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
    {
      type: "function",
      function: {
        name: "read_image",
        description:
          "Прочитать изображение (PNG, JPG, WebP, GIF) из рабочей папки, чтобы увидеть его глазами (для моделей с поддержкой зрения).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к изображению." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_archive",
        description:
          "Посмотреть список файлов внутри ZIP-архива (.zip, .locus, .docx, .epub и др.) или прочитать текстовый файл внутри архива (например scene.json).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь к архиву." },
            entry: { type: "string", description: "Путь к файлу внутри архива для чтения (если пусто — вернёт список файлов)." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "remember_project_note",
        description:
          "Сохранить постоянное правило или заметку в файл правил рабочей папки (AGENTS.md), когда пользователь просит что-то запомнить для этой папки.",
        parameters: {
          type: "object",
          properties: {
            note: { type: "string", description: "Краткое правило или факт для запоминания." },
          },
          required: ["note"],
        },
      },
    },
  ];

  const TOOL_DEFS_COMMON = [
    {
      type: "function",
      function: {
        name: "fetch_url",
        description:
          "Загрузить веб-страницу, документацию или JSON API по URL (HTTP/HTTPS GET, HTML очищается до читаемого текста).",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "Полный URL (http:// или https://)." },
            max_chars: { type: "number", description: "Максимум символов ответа (по умолчанию 16000)." },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_todo",
        description:
          "Обновить живой чеклист подзадач над ответом, чтобы пользователь видел прогресс на многошаговой задаче.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Краткое название всей задачи." },
            items: {
              type: "array",
              description: "Полный список шагов в порядке выполнения.",
              items: {
                type: "object",
                properties: {
                  title: { type: "string", description: "Короткое название шага." },
                  status: {
                    type: "string",
                    enum: ["pending", "in_progress", "done", "failed"],
                    description: "Статус шага.",
                  },
                },
                required: ["title", "status"],
              },
            },
          },
          required: ["items"],
        },
      },
    },
  ];

  const TOOL_DEFS_GIT = [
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
  ];

  const GITHUB_SEARCH_HINT = "Поиск кода охватывает только индекс основной ветки. Для приватных репозиториев проверь доступ. Имена и бинарные файлы ищи через github_find_files, установщики и сборки через github_list_releases.";
  const GITHUB_DISCOVERY_PROMPT = [
    '- github_list_releases({ tag?, limit?, repo? }): для APK, установщиков и готовых сборок сначала проверь assets релизов, дай точный browser_download_url.',
    '- github_find_files({ pattern, branch?, limit?, repo? }): поиск по пути, например "*.apk", включая бинарные файлы. Если tree_truncated, дерево неполное.',
  ];
  const TOOL_DEFS_GITHUB = [
    {
      type: "function",
      function: {
        name: "github_list_releases",
        description: "Релизы GitHub и ссылки на файлы. Начинай с этого инструмента для APK, установщиков и готовых сборок.",
        parameters: {
          type: "object",
          properties: {
            tag: { type: "string", description: "Точный тег одного релиза, например v1.0.0." },
            limit: { type: "integer", minimum: 1, maximum: 20, description: "По умолчанию 3 последних релиза." },
            repo: { type: "string", description: "owner/repo" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_find_files",
        description: "Рекурсивный поиск по дереву ветки, включая бинарные файлы. Для сборок проверь также github_list_releases.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Часть пути, расширение (.apk) или маска (* и ?)." },
            branch: { type: "string", description: "По умолчанию выбранная ветка." },
            repo: { type: "string", description: "owner/repo" },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_list_dir",
        description: "Показать файлы и папки в подключённом облачном репозитории GitHub.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Относительный путь папки (пусто = корень)." },
            repo: { type: "string", description: "Необязательно: owner/repo (по умолчанию выбранный репозиторий)." },
            branch: { type: "string", description: "Необязательно: ветка." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_read_file",
        description: "Прочитать текстовый файл из подключённого репозитория GitHub (возвращает content и sha).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Путь к файлу в репозитории." },
            repo: { type: "string", description: "Необязательно: owner/repo." },
            branch: { type: "string", description: "Необязательно: ветка." },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_search_code",
        description: GITHUB_SEARCH_HINT,
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Поисковый запрос." },
            repo: { type: "string", description: "Необязательно: owner/repo." },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_list_branches",
        description: "Показать список веток в подключённом репозитории GitHub.",
        parameters: {
          type: "object",
          properties: {
            repo: { type: "string", description: "Необязательно: owner/repo." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_write_file",
        description: "Создать или обновить файл в репозитории GitHub (сразу коммитом).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Путь к файлу." },
            content: { type: "string", description: "Полное новое содержимое файла." },
            message: { type: "string", description: "Сообщение коммита (Conventional Commits)." },
            branch: { type: "string", description: "Необязательно: ветка." },
            sha: { type: "string", description: "SHA существующего файла (необязательно — подтянется сам)." },
            repo: { type: "string", description: "Необязательно: owner/repo." },
          },
          required: ["path", "content", "message"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_create_branch",
        description: "Создать новую ветку в подключённом репозитории GitHub.",
        parameters: {
          type: "object",
          properties: {
            branch: { type: "string", description: "Имя новой ветки." },
            from_branch: { type: "string", description: "Базовая ветка (необязательно)." },
            repo: { type: "string", description: "Необязательно: owner/repo." },
          },
          required: ["branch"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "github_create_pr",
        description: "Создать Pull Request в подключённом репозитории GitHub.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Заголовок PR." },
            body: { type: "string", description: "Описание PR." },
            head: { type: "string", description: "Исходная ветка." },
            base: { type: "string", description: "Целевая ветка. По умолчанию основная ветка репозитория." },
            repo: { type: "string", description: "Необязательно: owner/repo." },
          },
          required: ["title", "head"],
        },
      },
    },
  ];

  const TOOL_DEFS_MCP = [
    {
      type: "function",
      function: {
        name: "mcp_list_tools",
        description:
          "Показать список подключённых MCP-серверов, их инструментов (со схемами параметров) и ресурсов. Можно фильтровать по server или query.",
        parameters: {
          type: "object",
          properties: {
            server: { type: "string", description: "ID MCP-сервера (необязательно)." },
            query: { type: "string", description: "Поиск по имени/описанию инструмента (необязательно)." },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "mcp_call_tool",
        description:
          "Вызвать любой инструмент на подключённом MCP-сервере (например locus_status, locus_get_scene, locus_batch, locus_render_preview).",
        parameters: {
          type: "object",
          properties: {
            server: { type: "string", description: "ID MCP-сервера (например locus)." },
            tool: { type: "string", description: "Точное имя инструмента MCP." },
            arguments: { type: "object", description: "JSON-объект аргументов инструмента." },
          },
          required: ["server", "tool"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "mcp_read_resource",
        description: "Прочитать ресурс MCP-сервера по URI (например locus://scene или locus://tools).",
        parameters: {
          type: "object",
          properties: {
            server: { type: "string", description: "ID MCP-сервера." },
            uri: { type: "string", description: "URI ресурса." },
          },
          required: ["server", "uri"],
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

  let mcpSnapshot = { servers: [], tools: [], resources: [] };
  let mcpDetected = [];
  let quickWorkspaces = [];
  const mcpToolMap = new Map(); // normalizedToolName -> { serverId, toolName, tool }

  function normalizeMcpFnName(serverId, toolName) {
    const raw = `mcp__${serverId}__${toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    return raw.slice(0, 64);
  }

  function canUseMcpServer(server) {
    return server.connected && (server.transport === "stdio" ? agentCapabilities.mcpStdio : agentCapabilities.mcpHttp);
  }

  function rebuildMcpToolMap() {
    mcpToolMap.clear();
    const tools = Array.isArray(mcpSnapshot?.tools) ? mcpSnapshot.tools : [];
    for (const t of tools) {
      if (!mcpSnapshot.servers.some((s) => s.id === t.serverId && canUseMcpServer(s))) continue;
      const base = normalizeMcpFnName(t.serverId, t.name);
      let fnName = base;
      for (let i = 2; mcpToolMap.has(fnName); i++) {
        const suffix = "_" + i;
        fnName = base.slice(0, 64 - suffix.length) + suffix;
      }
      mcpToolMap.set(fnName, { serverId: t.serverId, toolName: t.name, tool: t });
    }
  }

  function hasConnectedMcp() {
    return Array.isArray(mcpSnapshot?.servers) && mcpSnapshot.servers.some(canUseMcpServer);
  }

  function isAgentActive() {
    return Boolean(workspace) || hasConnectedMcp() || hasActiveGitHubRepo();
  }

  function buildMcpPromptSection(compact = false) {
    const connected = (mcpSnapshot?.servers || []).filter(canUseMcpServer);
    if (connected.length === 0) return "";
    if (agentMode === "plan") return "MCP, только чтение: mcp_list_tools и mcp_read_resource. Серверы: " + connected.map((s) => s.id).join(", ");
    const lines = [
      "## Подключённые MCP-серверы",
      "У тебя ЕСТЬ прямой доступ к следующим MCP-серверам (вызывай их через mcp_call_tool / mcp_list_tools / mcp_read_resource или прямые mcp__* инструменты):",
    ];
    for (const s of connected) {
      const sTools = (mcpSnapshot.tools || []).filter((t) => t.serverId === s.id);
      const sRes = (mcpSnapshot.resources || []).filter((r) => r.serverId === s.id);
      const namesPreview = sTools
        .slice(0, compact ? 18 : 30)
        .map((t) => t.name)
        .join(", ");
      const more = sTools.length > (compact ? 18 : 30) ? ` (+ ещё ${sTools.length - (compact ? 18 : 30)}, см. mcp_list_tools)` : "";
      lines.push(`- Сервер "${s.id}" (${s.name}${s.serverInfo ? `, ${s.serverInfo}` : ""}): ${sTools.length} инструментов: ${namesPreview}${more}`);
      if (sRes.length > 0) {
        lines.push(`  Ресурсы: ${sRes.slice(0, 8).map((r) => r.uri).join(", ")}`);
      }
    }
    lines.push(
      "Правила работы с MCP:",
      "- Если пользователь просит поработать с приложением (например Locus) или MCP-сервером — СРАЗУ используй его MCP-инструменты, НЕ пытайся вручную редактировать бинарные файлы проекта через shell.",
      "- Если нужно узнать точные параметры MCP-инструмента — вызови mcp_list_tools({ server, query }).",
      "- Для вызова инструмента: mcp_call_tool({ server: \"<id>\", tool: \"<name>\", arguments: {...} })."
    );
    return lines.join("\n");
  }

  const STORAGE_AGENT_MODE = "qchat_desktop_mode_v1";
  const PLAN_MODE_READONLY_TOOLS = new Set([
    "inspect_folder",
    "list_dir",
    "read_file",
    "read_document",
    "search_text",
    "find_files",
    "read_image",
    "inspect_archive",
    "fetch_url",
    "git_status",
    "git_diff",
    "git_log",
    "update_todo",
    "mcp_list_tools",
    "mcp_read_resource",
    "github_list_dir",
    "github_read_file",
    "github_search_code",
    "github_list_releases",
    "github_find_files",
    "github_list_branches",
  ]);

  const DEFAULT_AGENT_CAPABILITIES = {
    platform: androidBridge ? "android" : "desktop",
    files: true,
    documents: true,
    images: true,
    archives: true,
    fetchUrl: true,
    terminal: !androidBridge,
    scripts: !androidBridge,
    git: !androidBridge,
    mcpStdio: !androidBridge,
    mcpHttp: true,
    folderPicker: !androidBridge,
    openInOs: !androidBridge,
    github: true,
  };
  let agentCapabilities = { ...DEFAULT_AGENT_CAPABILITIES };

  function getToolDefs(isExtended, isGitRepo = false) {
    const caps = agentCapabilities;
    const out = [];
    if (workspace && caps.files) {
      const wsTools = TOOL_DEFS_BASE.filter((t) => {
        const n = t?.function?.name;
        if (n === "read_document" && !caps.documents) return false;
        if (n === "read_image" && !caps.images) return false;
        if (n === "inspect_archive" && !caps.archives) return false;
        if (n === "run_command" && !caps.terminal) return false;
        if (n === "run_script" && !caps.scripts) return false;
        return true;
      });
      out.push(...wsTools);
      if (isGitRepo && caps.git) out.push(...TOOL_DEFS_GIT);
      if (isExtended) out.push(TOOL_DEF_MULTI_EDIT);
    }
    out.push(...TOOL_DEFS_COMMON.filter((t) => caps.fetchUrl || t.function.name !== "fetch_url"));
    if (hasActiveGitHubRepo() && caps.github) {
      out.push(...TOOL_DEFS_GITHUB);
    }
    if (hasConnectedMcp()) {
      out.push(...TOOL_DEFS_MCP);
      // Expose up to 36 direct MCP tools for native function-calling models
      let count = 0;
      for (const [fnName, entry] of mcpToolMap.entries()) {
        if (count >= 36) break;
        const schema =
          entry.tool?.inputSchema && typeof entry.tool.inputSchema === "object"
            ? entry.tool.inputSchema
            : { type: "object", properties: {} };
        out.push({
          type: "function",
          function: {
            name: fnName,
            description: `[MCP ${entry.serverId}] ${entry.tool?.description || entry.toolName}`.slice(0, 400),
            parameters: schema,
          },
        });
        count++;
      }
    }
    if (agentMode === "plan") {
      return out.filter((t) => PLAN_MODE_READONLY_TOOLS.has(t?.function?.name));
    }
    return out;
  }

  let workspace = null; // { path, name, is_git_repo }
  let trustMode = localStorage.getItem(STORAGE_TRUST) || "ask";
  if (!TRUST_MODES.some((m) => m.id === trustMode)) trustMode = "ask";
  let agentMode = localStorage.getItem(STORAGE_AGENT_MODE) === "plan" ? "plan" : "act";
  const todosByMsgId = new Map();
  const planMsgIds = new Set();

  function setAgentMode(nextMode) {
    agentMode = nextMode === "plan" ? "plan" : "act";
    try {
      localStorage.setItem(STORAGE_AGENT_MODE, agentMode);
    } catch {
      // ignore
    }
    updateDesktopUI();
  }

  function syncTrustModeToRust(mode) {
    return invoke("set_trust_mode", { mode });
  }
  syncTrustModeToRust(trustMode).catch((err) => { trustMode = "ask"; showAgentError(err); });

  let lastTurnSteps = [];
  let folderBtn = null;
  let folderMenuClearBtn = null;
  let githubMenuRow = null;
  let githubMenuLabel = null;
  let githubMenuClearBtn = null;
  let rootFolderBtn = null;
  let folderChip = null;
  let folderChipName = null;
  let githubChip = null;
  let githubChipName = null;
  let mcpChip = null;
  let trustBtn = null;
  let trustPopover = null;
  let modeSegWrap = null;
  let modeActBtn = null;
  let modePlanBtn = null;
  let planModeBadge = null;
  let emptyFolderBtn = null;
  let modeMenuRow = null;
  let modeMenuActBtn = null;
  let modeMenuPlanBtn = null;
  let menuAgentDivider = null;
  let rulesBtn = null;
  let rulesMenuBtn = null;
  let skillsBtn = null;
  let skillsMenuBtn = null;
  let skillsPopover = null;
  let settingsSkillsTabBtn = null;
  let settingsSkillsPane = null;
  let editingSkillId = null;
  let showSkillEditor = false;
  let showMcpEditor = false;
  let showMcpJsonImport = false;
  let editingMcpServer = null;
  let agentSettingsSection = "connections";
  let agentErrorToast = null;
  let appUpdateState = null; // null | { kind: "latest" | "available" | "error", text: string, url?: string, assetName?: string }

  function showAgentError(err) {
    agentErrorToast?.remove();
    const toast = document.createElement("div");
    toast.className = "toast visible error agent-error-toast";
    toast.setAttribute("role", "alert");
    toast.textContent = typeof err === "string" ? err : err?.message || "Не удалось выполнить действие. Попробуй ещё раз.";
    document.body.appendChild(toast);
    agentErrorToast = toast;
    setTimeout(() => toast.remove(), 5500);
  }

  async function withBusyButton(button, action) {
    if (button.disabled || button.hasAttribute("aria-busy")) return;
    button.style.setProperty("--agent-spinner-color", getComputedStyle(button).color);
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.classList.add("agent-busy");
    try {
      await action();
    } catch (err) {
      showAgentError(err);
    } finally {
      button.classList.remove("agent-busy");
      button.style.removeProperty("--agent-spinner-color");
      button.removeAttribute("aria-busy");
      button.disabled = button.dataset.completed === "true";
    }
  }

  function onBusyClick(button, action) {
    button.addEventListener("click", (event) => withBusyButton(button, () => action(event)));
  }

  function loadAgentPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_AGENT_PREFS) || "{}");
      const timeout = Number(raw?.scriptTimeoutSecs);
      return {
        rememberWorkspace: raw?.rememberWorkspace !== false,
        scriptTimeoutSecs: [30, 60, 120].includes(timeout) ? timeout : 30,
        customInstructions: typeof raw?.customInstructions === "string" ? raw.customInstructions : "",
      };
    } catch {
      return { rememberWorkspace: true, scriptTimeoutSecs: 30, customInstructions: "" };
    }
  }

  function saveAgentPrefs(next) {
    try {
      localStorage.setItem(
        STORAGE_AGENT_PREFS,
        JSON.stringify({
          rememberWorkspace: next.rememberWorkspace !== false,
          scriptTimeoutSecs: [30, 60, 120].includes(Number(next.scriptTimeoutSecs))
            ? Number(next.scriptTimeoutSecs)
            : 30,
          customInstructions: String(next.customInstructions || "").slice(0, 1500),
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  function createM3Toggle({ id, checked, onChange, ariaLabel }) {
    const wrap = document.createElement("button");
    wrap.type = "button";
    wrap.className = "toggle-wrap agent-switch";
    wrap.setAttribute("role", "switch");
    wrap.setAttribute("aria-checked", String(Boolean(checked)));
    if (id) wrap.id = id;
    if (ariaLabel) wrap.setAttribute("aria-label", ariaLabel);
    onBusyClick(wrap, async () => {
      const next = wrap.getAttribute("aria-checked") !== "true";
      await onChange(next);
      wrap.setAttribute("aria-checked", String(next));
    });

    const track = document.createElement("span");
    track.className = "toggle-track";
    track.setAttribute("aria-hidden", "true");
    track.innerHTML =
      `<span class="toggle-thumb">` +
      `<svg class="toggle-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
      `<polyline points="20 6 9 17 4 12"/></svg>` +
      `</span>`;

    wrap.appendChild(track);
    return wrap;
  }

  function createM3SwitchCard({ id, label, sub, checked, onChange }) {
    const card = document.createElement("label");
    card.className = "switch-card";
    if (id) card.htmlFor = id;

    const meta = document.createElement("span");
    meta.className = "switch-meta";
    const lbl = document.createElement("span");
    lbl.className = "switch-label";
    lbl.textContent = label;
    meta.appendChild(lbl);
    if (sub) {
      const subEl = document.createElement("span");
      subEl.className = "switch-sub";
      subEl.textContent = sub;
      meta.appendChild(subEl);
    }

    card.append(meta, createM3Toggle({ id, checked, onChange, ariaLabel: label }));
    return card;
  }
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

  const GITHUB_ICON_SVG =
    `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`;

  function getTrustIconSvg(modeId) {
    if (modeId === "auto_all") {
      return `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`;
    }
    if (modeId === "auto_edit") {
      return `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    }
    return `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`;
  }

  function detectStepIcon(stepOrText) {
    const raw = typeof stepOrText === "string" ? stepOrText : `${stepOrText?.desc || ""} ${stepOrText?.target || ""}`;
    if (/github/i.test(raw)) return GITHUB_ICON_SVG;
    if (/команд|скрипт|git\b|shell|терминал/i.test(raw)) {
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`;
    }
    if (/http|url|загружаю|ссылк|сайт/i.test(raw)) {
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`;
    }
    if (/поиск|ищу/i.test(raw)) {
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;
    }
    if (/mcp/i.test(raw)) {
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v6"/><path d="M8 2v6"/><path d="M16 2v6"/><rect x="6" y="8" width="12" height="8" rx="4"/><path d="M12 16v6"/></svg>`;
    }
    if (/папк|список файлов|архив|изучаю/i.test(raw)) {
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
    }
    return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }

  function formatRussianStepsCount(n) {
    const m10 = n % 10;
    const m100 = n % 100;
    const w = m10 === 1 && m100 !== 11 ? "шаг" : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? "шага" : "шагов";
    return `${n} ${w}`;
  }

  function humanStepTitle(step) {
    const desc = String(step?.desc || "").trim();
    const target = String(step?.target || "").trim();
    if (/^github папка$/i.test(desc)) return target === "/" || !target ? "Открыл корень GitHub" : `Открыл папку GitHub · ${target}`;
    if (/^github файл$/i.test(desc)) return `Прочитал ${target}`;
    if (/^github поиск$/i.test(desc)) return `Искал в коде GitHub: ${target}`;
    if (/^github ветки$/i.test(desc)) return `Проверил ветки GitHub`;
    if (/^список файлов$/i.test(desc)) return target === "." || !target ? "Открыл рабочую папку" : `Открыл папку ${target}`;
    if (desc && target) return `${desc} · ${target}`;
    return desc || target || "Выполнил действие";
  }

  function summarizeSteps(steps) {
    if (!Array.isArray(steps) || steps.length === 0) return "";
    const last = steps[steps.length - 1];
    const errs = steps.filter((s) => s?.kind === "error").length;
    if (steps.length === 1) return humanStepTitle(last);
    const hasGh = steps.some((s) => /github/i.test(String(s?.desc || "")));
    const hasEdit = steps.some((s) => s?.kind === "edit");
    const hasCmd = steps.some((s) => s?.kind === "cmd");
    if (errs > 0) return `${humanStepTitle(last)}`;
    if (hasGh) return `Работа с GitHub · ${humanStepTitle(last)}`;
    if (hasEdit) return `Обновил файлы · ${humanStepTitle(last)}`;
    if (hasCmd) return `Выполнил команды · ${humanStepTitle(last)}`;
    return humanStepTitle(last);
  }

  function buildStepsDetailsEl(steps, todo, live) {
    const items = todo?.items || [];
    const active = items.find((item) => item.status === "in_progress");
    const hasErr = steps.some((s) => s.kind === "error") || items.some((item) => item.status === "failed");
    const primaryStep = steps[steps.length - 1];
    const current = live || (todo?.running && active?.title);
    const done = items.filter((item) => item.status === "done").length;
    const progress = items.length ? done / items.length : live ? steps.length / (steps.length + 1) : 1;
    const taskTitle = todo?.title || (items.length ? "План работы"
      : /github/i.test(live || primaryStep?.desc) ? "Работа с GitHub"
      : /mcp/i.test(live || primaryStep?.desc) ? "Работа с MCP"
      : /команд|скрипт|git\b/i.test(live || primaryStep?.desc) ? "Выполнение команд"
      : /http|загружаю/i.test(live || primaryStep?.desc) ? "Поиск в интернете" : "Работа с файлами");
    const wrap = document.createElement("div");
    wrap.className = `aez-activity agent-steps-wrap${hasErr ? " has-error" : ""}`;
    wrap.dataset.agentSteps = "1";
    wrap.classList.toggle("is-running", Boolean(current));

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "aez-activity-trigger";
    trigger.setAttribute("aria-expanded", "false");

    const ring = document.createElement("span");
    ring.className = "aez-activity-ring";
    ring.setAttribute("aria-hidden", "true");
    const brand = document.querySelector("#sidebarToggleBtn svg, .brand-icon")?.cloneNode(true);
    if (brand) {
      brand.setAttribute("class", "agent-activity-logo");
      ring.appendChild(brand);
    } else {
      ring.textContent = "α";
    }

    const copy = document.createElement("span");
    copy.className = "aez-activity-copy";
    const titleEl = document.createElement("span");
    titleEl.className = "aez-activity-title";
    titleEl.textContent = current || (items.length
      ? done === items.length ? "Задача выполнена" : `Выполнено шагов: ${done} из ${items.length}`
      : summarizeSteps(steps));
    copy.appendChild(titleEl);

    const chev = document.createElement("span");
    chev.className = "aez-activity-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML =
      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;

    trigger.append(ring, copy, chev);
    trigger.addEventListener("click", () => {
      const open = wrap.classList.toggle("is-open");
      trigger.setAttribute("aria-expanded", String(open));
      drawer.inert = !open;
    });

    const drawer = document.createElement("div");
    drawer.className = "aez-activity-drawer";
    const drawerInner = document.createElement("div");
    drawerInner.className = "aez-activity-drawer-inner";
    const card = document.createElement("div");
    card.className = "agent-task-card";
    const header = document.createElement("div");
    header.className = "agent-task-header";
    const progressRing = document.createElement("span");
    progressRing.className = "agent-task-ring";
    progressRing.style.setProperty("--task-progress", `${progress * 100}%`);
    progressRing.setAttribute("aria-hidden", "true");
    progressRing.innerHTML = detectStepIcon(live || primaryStep || taskTitle);
    const heading = document.createElement("strong");
    heading.textContent = taskTitle;
    header.append(progressRing, heading);
    card.appendChild(header);
    const timeline = document.createElement("div");
    timeline.className = "aez-timeline";

    const checkSvg =
      `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
    const errSvg =
      `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

    const plan = items.map((item, index) => ({
      desc: item.title,
      kind: item.status === "failed" ? "error" : item.status,
      number: index + 1,
    }));
    const visibleSteps = items.length ? [...plan, ...steps]
      : live ? [...steps, { desc: live, kind: "in_progress", number: steps.length + 1 }] : steps;
    const history = document.createElement("div");
    history.className = "aez-timeline";
    for (const step of visibleSteps) {
      const row = document.createElement("div");
      row.className = "aez-t-step";

      const dot = document.createElement("span");
      dot.className = `aez-t-dot${step.kind === "error" ? " is-err" : ""}`;
      if (step.kind === "pending" || step.kind === "in_progress") {
        dot.textContent = String(step.number);
        row.classList.toggle("is-current", step.kind === "in_progress");
      } else {
        dot.innerHTML = step.kind === "error" ? errSvg : checkSvg;
        dot.setAttribute("aria-label", step.kind === "error" ? "Ошибка" : "Готово");
      }

      const body = document.createElement("div");
      body.className = "aez-t-body";

      const head = document.createElement("div");
      head.className = "aez-t-head";
      const tTitle = document.createElement("span");
      tTitle.className = "aez-t-title";
      tTitle.textContent = humanStepTitle(step);
      head.appendChild(tTitle);

      if (step.snapshotId) {
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "agent-step-undo-btn";
        undoBtn.textContent = step.undone ? "Отменено" : "Откатить";
        undoBtn.disabled = Boolean(step.undone);
        onBusyClick(undoBtn, async (e) => {
          e.stopPropagation();
          await invoke("undo_snapshot", { id: step.snapshotId });
          step.undone = true;
          undoBtn.dataset.completed = "true";
          undoBtn.textContent = "Отменено";
        });
        head.appendChild(undoBtn);
      }

      body.appendChild(head);

      const firstLine = step.detail ? String(step.detail).split("\n")[0].trim() : "";
      if (firstLine) {
        const meta = document.createElement("div");
        meta.className = "aez-t-meta";
        meta.textContent = firstLine.slice(0, 120);
        body.appendChild(meta);
      }

      if (step.detail && (step.isDiff || String(step.detail).includes("\n") || String(step.detail).length > 100)) {
        const rawDet = document.createElement("details");
        rawDet.className = "aez-t-raw";
        const rawSum = document.createElement("summary");
        rawSum.textContent = step.isDiff ? "Показать правки" : "Детали";
        const pre = document.createElement("pre");
        pre.className = "agent-step-pre";
        if (step.isDiff) pre.innerHTML = formatDiffHtml(step.detail);
        else pre.textContent = step.detail;
        rawDet.append(rawSum, pre);
        body.appendChild(rawDet);
      }

      if (Array.isArray(step.images) && step.images.length > 0) {
        const imgRow = document.createElement("div");
        imgRow.className = "agent-step-images";
        for (const src of step.images) {
          const img = document.createElement("img");
          img.className = "agent-step-img";
          img.src = src;
          img.alt = step.target || "Превью";
          img.addEventListener("click", () => {
            window.open(src, "_blank", "noopener");
          });
          imgRow.appendChild(img);
        }
        body.appendChild(imgRow);
      }

      row.append(dot, body);
      (items.length && !step.number ? history : timeline).appendChild(row);
    }
    card.appendChild(timeline);
    if (history.childElementCount) {
      const details = document.createElement("details");
      details.className = "agent-task-history";
      const summary = document.createElement("summary");
      summary.textContent = `Действия агента · ${formatRussianStepsCount(steps.length)}`;
      details.append(summary, history);
      card.appendChild(details);
    }
    drawerInner.appendChild(card);
    drawer.appendChild(drawerInner);
    wrap.append(trigger, drawer);

    const openable = [];
    const seen = new Set();
    for (const step of steps) {
      if (Array.isArray(step.openableFiles)) {
        for (const p of step.openableFiles) {
          const clean = String(p || "").trim();
          if (clean && !seen.has(clean)) {
            seen.add(clean);
            openable.push(clean);
          }
        }
      }
    }
    if (openable.length > 0 && (androidBridge || agentCapabilities.openInOs)) {
      const bar = document.createElement("div");
      bar.className = "agent-files-bar";
      for (const filePath of openable.slice(0, 8)) {
        const chip = document.createElement("span");
        chip.className = "agent-file-chip";

        if (androidBridge) {
          const shareBtn = document.createElement("button");
          shareBtn.type = "button";
          shareBtn.className = "agent-file-chip-open";
          shareBtn.title = `Поделиться ${filePath}`;
          shareBtn.innerHTML =
            `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
            `<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>` +
            `<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>` +
            `<span class="agent-file-chip-name">${escHtml(filePath)}</span>`;
          onBusyClick(shareBtn, async (e) => {
            e.stopPropagation();
            const abs = await invoke("resolve_workspace_file_abs", { path: filePath });
            if (abs) androidBridge.shareFile(String(abs));
          });
          chip.append(shareBtn);
          bar.appendChild(chip);
          continue;
        }

        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "agent-file-chip-open";
        openBtn.title = `Открыть ${filePath}`;
        openBtn.innerHTML =
          `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
          `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>` +
          `<span class="agent-file-chip-name">${escHtml(filePath)}</span>`;
        onBusyClick(openBtn, (e) => {
          e.stopPropagation();
          return invoke("open_in_os", { path: filePath, reveal: false });
        });

        const revealBtn = document.createElement("button");
        revealBtn.type = "button";
        revealBtn.className = "agent-file-chip-reveal";
        revealBtn.title = "Показать в папке";
        revealBtn.setAttribute("aria-label", `Показать ${filePath} в папке`);
        revealBtn.innerHTML =
          `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
          `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
        onBusyClick(revealBtn, (e) => {
          e.stopPropagation();
          return invoke("open_in_os", { path: filePath, reveal: true });
        });

        chip.append(openBtn, revealBtn);
        bar.appendChild(chip);
      }
      wrap.appendChild(bar);
    }

    return wrap;
  }

  function showApprovalDialog({
    title,
    subtitle,
    riskLabel = "Файл",
    riskLevel = "normal",
    previewHtml,
    isDiff = false,
    expandDetails = false,
    detailsLabel = "детали",
    signal,
    approvalAction,
  }) {
    return new Promise((resolve) => {
      if (activeConfirmCleanup) {
        try {
          activeConfirmCleanup(false);
        } catch {
          // ignore superseded dock cleanup errors
        }
        activeConfirmCleanup = null;
      }
      if (signal?.aborted) {
        resolve(false);
        return;
      }

      const dock = document.createElement("div");
      dock.className = "agent-confirm-dock";
      dock.dataset.risk = riskLevel;
      dock.setAttribute("role", "dialog");
      dock.setAttribute("aria-label", title);

      const head = document.createElement("div");
      head.className = "agent-confirm-head";

      const risk = document.createElement("span");
      risk.className = "agent-confirm-risk";
      risk.textContent = riskLabel;

      const meta = document.createElement("div");
      meta.className = "agent-confirm-meta";

      const h = document.createElement("h3");
      h.className = "agent-confirm-title";
      h.textContent = title;

      meta.appendChild(h);
      if (subtitle) {
        const sub = document.createElement("p");
        sub.className = "agent-confirm-sub";
        sub.textContent = subtitle;
        meta.appendChild(sub);
      }
      head.append(risk, meta);
      dock.appendChild(head);

      if (previewHtml) {
        const detailsEl = document.createElement("details");
        detailsEl.className = "agent-confirm-details";
        if (expandDetails) detailsEl.open = true;

        const sum = document.createElement("summary");
        sum.textContent = expandDetails ? `Скрыть ${detailsLabel}` : `Показать ${detailsLabel}`;
        detailsEl.addEventListener("toggle", () => {
          sum.textContent = detailsEl.open ? `Скрыть ${detailsLabel}` : `Показать ${detailsLabel}`;
        });

        const pre = document.createElement("div");
        pre.className = "agent-confirm-preview";
        if (isDiff) pre.innerHTML = formatDiffHtml(previewHtml);
        else pre.textContent = previewHtml;

        detailsEl.append(sum, pre);
        dock.appendChild(detailsEl);
      }

      const actions = document.createElement("div");
      actions.className = "agent-confirm-actions";

      const hint = document.createElement("span");
      hint.className = "agent-confirm-hint";
      hint.textContent = "Esc — отклонить";

      const btns = document.createElement("div");
      btns.className = "agent-confirm-btns";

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
        dock.remove();
        if (activeConfirmCleanup === cancelFn) activeConfirmCleanup = null;
        resolve(ok);
      };
      cancelFn = (ok) => finish(ok);
      activeConfirmCleanup = cancelFn;

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          finish(false);
        }
      };
      onAbort = () => finish(false);

      denyBtn.addEventListener("click", () => finish(false));
      onBusyClick(allowBtn, async () => {
        const token = approvalAction ? await invoke("grant_action_approval", { action: approvalAction }) : true;
        finish(token);
      });
      document.addEventListener("keydown", onKey);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      btns.append(denyBtn, allowBtn);
      actions.append(hint, btns);
      dock.appendChild(actions);

      const composerBox = document.getElementById("composerBox");
      if (composerBox && composerBox.parentElement) {
        composerBox.parentElement.insertBefore(dock, composerBox);
      } else {
        document.body.appendChild(dock);
      }
      if (signal?.aborted) finish(false);
      else allowBtn.focus();
    });
  }

  async function requestActionApproval(action, needsApproval, dialogOpts) {
    if (!needsApproval) {
      return { approved: true, token: null };
    }
    const token = await showApprovalDialog({ ...dialogOpts, approvalAction: action });
    return { approved: Boolean(token), token: token || null };
  }

  function buildAgentSystemPrompt(baseSystem, ws, isExtended = false) {
    const caps = agentCapabilities;
    const isGit = Boolean(ws?.is_git_repo) && caps.git;
    const available = new Set(getToolDefs(isExtended, isGit).map((tool) => tool.function.name));
    if (!caps.files) ws = null;
    const allowedLine = (line) => {
      const name = line.match(/^- (\w+)\(/)?.[1];
      return !name || available.has(name);
    };
    const wsToolLines = ws
      ? [
          "- inspect_folder({ path?, max_depth? }) — быстрый обзор папки за 1 шаг (дерево, типы файлов, недавно изменённые). Всегда начинай знакомство с папкой с него!",
          "- read_document({ path, sheet?, start_row?, max_rows?, offset_chars?, max_chars? }) — прочитать PDF, DOCX, PPTX, XLSX/XLS/ODS, CSV/TSV",
          "- read_image({ path }) — открыть PNG/JPG/WebP/GIF изображение в папке, чтобы увидеть его глазами",
          "- inspect_archive({ path, entry? }) — посмотреть содержимое ZIP/.locus архива или прочитать текстовый файл внутри (например scene.json)",
          "- list_dir({ path? }) — список файлов в конкретной подпапке",
          "- read_file({ path, start_line?, end_line? }) — прочитать текстовый файл UTF-8",
          "- search_text({ query, path?, max_results? }) — быстрый поиск текста по файлам",
          "- find_files({ pattern, path?, max_results? }) — поиск файлов по имени или маске (*.pdf, *.docx, *.xlsx)",
          "- edit_file({ path, target?, replacement?, content?, replace_all? }) — изменить или создать файл",
          ...(isExtended
            ? ["- multi_edit({ path, edits: [{ target, replacement }] }) — атомарно применить несколько замен в файле"]
            : []),
          "- move_file({ from, to }) — переместить или переименовать файл/папку",
          "- delete_file({ path }) — удалить файл (с возможностью отката)",
          ...(isGit
            ? ["- git_status() / git_diff({ full? }) / git_log() — проверка состояния git"]
            : []),
          ...(caps.scripts
            ? [`- run_script({ runtime: "python"|"node"|"shell", filename?, code?, args?, timeout_secs? }) — сохранить и выполнить скрипт автоматизации; возвращает вывод и список созданных/изменённых файлов`]
            : []),
          `- configure_harness({ action: "get"|"add_skill"|"remove_skill"|"toggle_builtin_skill"|"set_rules"|"set_prefs", ... }) — посмотреть или обновить настройки харнесса`,
          ...(caps.terminal
            ? [`- run_command({ command${isExtended ? ", timeout_secs?" : ""} }) — выполнить shell-команду внутри папки (таймаут ${isExtended ? "до 120 сек" : "30 сек"})`]
            : []),
        ]
      : [];
    const commonTools = [
      "- fetch_url({ url, max_chars? }) — загрузить веб-страницу, документацию или JSON по HTTP/HTTPS",
      "- update_todo({ title?, items: [{ title, status: \"pending\"|\"in_progress\"|\"done\"|\"failed\" }] }) — вести живой чеклист шагов на задачах от 3 шагов",
      ...(ws
        ? ["- remember_project_note({ note }) — сохранить правило в AGENTS.md этой папки по просьбе пользователя"]
        : []),
    ];
    const mcpBlock = buildMcpPromptSection(false);
    const ghBlock = hasActiveGitHubRepo() && caps.github
      ? [
          `## Облачный GitHub (${githubStatus.activeRepo}${githubStatus.activeBranch ? ` @ ${githubStatus.activeBranch}` : ""})`,
          "У тебя ЕСТЬ прямой доступ к этому репозиторию на GitHub:",
          "- github_list_dir({ path?, repo?, branch? }) — файлы и папки репозитория",
          "- github_read_file({ path, repo?, branch? }) — прочитать файл (вернёт content и sha)",
          ...GITHUB_DISCOVERY_PROMPT,
          `- github_search_code({ query, repo? }) — ${GITHUB_SEARCH_HINT}`,
          "- github_list_branches({ repo? }) — список веток",
          "- github_write_file({ path, content, message, branch?, sha?, repo? }) — создать/обновить файл коммитом",
          "- github_create_branch({ branch, from_branch?, repo? }) — создать ветку",
          "- github_create_pr({ title, body?, head, base?, repo? }) — открыть Pull Request",
        ].filter(allowedLine).join("\n")
      : "";
    const headerLine = ws
      ? `## Режим автономного агента (рабочая папка: ${ws.name})\nПуть: ${ws.path}\nУ тебя ЕСТЬ реальный доступ к выбранной папке. Никогда не говори, что доступа нет.`
      : hasActiveGitHubRepo()
        ? `## Режим автономного агента (облачный GitHub: ${githubStatus.activeRepo})\nУ тебя ЕСТЬ реальный доступ к подключённому репозиторию GitHub. Работай через github_* инструменты.`
        : `## Режим автономного агента (MCP-инструменты)\nРабочая папка не выбрана, но подключены MCP-серверы — используй их инструменты напрямую.`;
    const planModeBlock =
      agentMode === "plan"
        ? "## РЕЖИМ ПЛАНА (ТОЛЬКО ЧТЕНИЕ)\nСейчас включён режим «План». Изменения файлов, удаление и запуск команд ЗАБЛОКИРОВАНЫ. Сначала изучи нужные файлы инструментами чтения, затем выдай короткий, понятный пошаговый план работ на русском языке. Не пытайся редактировать файлы до переключения в режим «Действие»."
        : "";

    const agentBlock = [
      headerLine,
      "Инструменты:",
      ...wsToolLines.filter(allowedLine),
      ...commonTools.filter(allowedLine),
      ...(ghBlock ? ["", ghBlock] : []),
      ...(mcpBlock ? ["", mcpBlock] : []),
      "Правила поведения агента:",
      ...(ws
        ? [
            "- Чтобы понять содержимое папки, сначала вызови inspect_folder (экономит шаги и лимиты).",
            ...(hasActiveGitHubRepo() && caps.github
              ? [
                  "- Для файлов подключённого GitHub-репозитория используй github_list_dir / github_find_files / github_read_file (не локальные list_dir / read_file, если файла нет в рабочей папке).",
                ]
              : []),
            ...(available.has("run_script")
              ? ["- Для автоматизаций, обработки таблиц, графиков, конвертации или массовой обработки используй run_script (Python/Node/Shell) — пользователь сразу увидит созданные файлы и сможет их открыть."]
              : []),
          ]
        : []),
      "- Действуй сам и сразу: сразу вызывай нужные инструменты (не задавай лишних вопросов до изучения данных!).",
      "- Не переспрашивай про формат, структуру или объём — выбирай разумный дефолт сам.",
      "- Уточняй максимум 1 короткий вопрос, только если без ответа реально нельзя продолжить.",
      "- Сначала читай файл или состояние MCP перед правкой; не выдумывай содержимое.",
      "- Если пользователь отклонил действие — не повторяй его слепо, предложи альтернативу.",
      "- Если нативные tool_calls недоступны, выводи ТОЛЬКО тег <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call> без лишнего текста.",
      "- Запрещено использовать DeepSeek DSML (<｜DSML｜calls>, <｜DSML｜invoke>) или <function_calls> — используй только JSON внутри <tool_call>...</tool_call>.",
      "- Отвечай кратко, структурно и понятным языком без лишнего жаргона.",
    ].join("\n");
    const customInstr = loadAgentPrefs().customInstructions.trim();
    const customBlock = customInstr ? `## Личные правила пользователя для агента\n${customInstr}` : "";
    return [agentBlock, planModeBlock, customBlock, baseSystem].filter(Boolean).join("\n\n");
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

  function escapeRawNewlinesInJsonStrings(input) {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inString) {
        if (escaped) {
          out += ch;
          escaped = false;
        } else if (ch === "\\") {
          out += ch;
          escaped = true;
        } else if (ch === '"') {
          out += ch;
          inString = false;
        } else if (ch === "\n") {
          out += "\\n";
        } else if (ch === "\r") {
          out += "\\r";
        } else if (ch === "\t") {
          out += "\\t";
        } else {
          out += ch;
        }
        continue;
      }
      if (ch === '"') inString = true;
      out += ch;
    }
    return out;
  }

  function tryParseJsonObj(candidate) {
    if (!candidate) return null;
    const attempts = [
      candidate,
      removeTrailingJsonCommas(candidate),
      escapeRawNewlinesInJsonStrings(candidate),
      escapeRawNewlinesInJsonStrings(removeTrailingJsonCommas(candidate)),
    ];
    for (const s of attempts) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {
        // try next repair
      }
    }
    return null;
  }

  function parseJsonToolObject(raw) {
    const cleaned = String(raw || "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (!cleaned) return null;
    const direct = tryParseJsonObj(cleaned);
    if (direct) return direct;
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return tryParseJsonObj(cleaned.slice(start, end + 1));
    }
    return null;
  }

  const TOOL_WRAPPER_NAMES = new Set(["tool_call", "function_call", "tool_use", "call_tool", "invoke"]);

  function unwrapToolCall(rawName, rawArgs) {
    let name = String(rawName || "").trim();
    let args = rawArgs;
    for (let depth = 0; depth < 3; depth++) {
      if (!TOOL_WRAPPER_NAMES.has(name.toLowerCase())) break;
      const inner = typeof args === "string" ? parseJsonToolObject(args) : args;
      if (!inner || typeof inner !== "object" || Array.isArray(inner)) break;
      const nextName = String(inner.name || inner.tool || inner.function?.name || "").trim();
      if (!nextName) break;
      let nextArgs = inner.arguments ?? inner.args ?? inner.parameters ?? inner.function?.arguments;
      if (typeof nextArgs === "string") {
        nextArgs = parseJsonToolObject(nextArgs) || {};
      } else if (!nextArgs || typeof nextArgs !== "object" || Array.isArray(nextArgs)) {
        nextArgs = {};
        for (const [k, v] of Object.entries(inner)) {
          if (k === "name" || k === "tool" || k === "function" || k === "type" || k === "id") continue;
          nextArgs[k] = v;
        }
      }
      name = nextName;
      args = nextArgs;
    }
    return { name, args: normalizeToolArgs(name, args) };
  }

  function normalizeToolArgs(fnName, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
    if (fnName === "run_command") {
      if (!String(args.command || "").trim()) {
        for (const alias of ["cmd", "command_line", "commandLine", "shell", "bash", "script", "input", "code"]) {
          if (typeof args[alias] === "string" && args[alias].trim()) {
            args.command = args[alias];
            break;
          }
        }
      }
    } else if (
      fnName === "read_file" ||
      fnName === "edit_file" ||
      fnName === "delete_file" ||
      fnName === "read_document" ||
      fnName === "read_image" ||
      fnName === "inspect_archive"
    ) {
      if (!String(args.path || "").trim()) {
        for (const alias of ["file_path", "filePath", "file", "filename", "target_file"]) {
          if (typeof args[alias] === "string" && args[alias].trim()) {
            args.path = args[alias];
            break;
          }
        }
      }
    } else if (fnName === "list_dir" || fnName === "inspect_folder") {
      if (args.path === undefined || args.path === null) {
        for (const alias of ["dir", "directory", "folder", "dir_path"]) {
          if (typeof args[alias] === "string") {
            args.path = args[alias];
            break;
          }
        }
      }
    }
    return args;
  }

  // Matches DeepSeek DSML invoke blocks (`<｜DSML｜invoke name="...">...</｜DSML｜invoke>`, ASCII `|`, fullwidth `｜`, `¦`, `∣`, optional spaces/double pipes)
  // and Anthropic-style `<invoke name="...">...</invoke>` blocks, including unclosed trailing invokes.
  const DSML_PREFIX = "(?:[｜|¦∣\\s]*DSML[｜|¦∣\\s]*)";
  const INVOKE_RE = new RegExp(
    `<${DSML_PREFIX}?invoke\\s+name=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/${DSML_PREFIX}?invoke\\s*>`,
    "gi"
  );
  const INVOKE_OPEN_RE = new RegExp(
    `<${DSML_PREFIX}?invoke\\s+name=["']([^"']+)["'][^>]*>`,
    "gi"
  );
  const INVOKE_END_RE = new RegExp(
    `<\\/${DSML_PREFIX}?invoke\\s*>|<${DSML_PREFIX}?invoke\\b|<\\/${DSML_PREFIX}?(?:calls|function_calls|tool_calls)\\s*>`,
    "gi"
  );
  const INVOKE_CLOSE_TAG_RE = new RegExp(`^<\\/${DSML_PREFIX}?invoke\\s*>$`, "i");
  const PARAM_RE = new RegExp(
    `<${DSML_PREFIX}?parameter\\s+name=["']([^"']+)["']([^>]*)>([\\s\\S]*?)<\\/${DSML_PREFIX}?parameter\\s*>`,
    "gi"
  );

  function parseInvokeBody(fnName, body, id, isClosed = true) {
    const args = {};
    let hasParam = false;
    PARAM_RE.lastIndex = 0;
    let pm;
    while ((pm = PARAM_RE.exec(body)) !== null) {
      const paramName = String(pm[1] || "").trim();
      const attrs = String(pm[2] || "");
      const rawVal = decodeXmlEntities(pm[3]);
      if (!paramName) continue;
      hasParam = true;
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
    let rawPayload = args;
    if (!hasParam) {
      const jsonObj = parseJsonToolObject(body);
      if (jsonObj && typeof jsonObj === "object" && !Array.isArray(jsonObj)) {
        rawPayload = jsonObj;
      } else if (!isClosed || TOOL_WRAPPER_NAMES.has(fnName.toLowerCase())) {
        // For unclosed/truncated blocks or generic wrappers, require a complete JSON or parameter payload
        return null;
      }
    }
    const unwrapped = unwrapToolCall(fnName, rawPayload);
    if (!unwrapped.name || TOOL_WRAPPER_NAMES.has(unwrapped.name.toLowerCase())) {
      return null;
    }
    return {
      id,
      name: unwrapped.name,
      args: unwrapped.args,
    };
  }

  function parseInvokeBlocks(text, startIdx) {
    const calls = [];
    INVOKE_OPEN_RE.lastIndex = 0;
    let m;
    while ((m = INVOKE_OPEN_RE.exec(text)) !== null) {
      const fnName = String(m[1] || "").trim();
      const bodyStart = m.index + m[0].length;
      INVOKE_END_RE.lastIndex = bodyStart;
      const endMatch = INVOKE_END_RE.exec(text);
      const bodyEnd = endMatch ? endMatch.index : text.length;
      const isClosed = Boolean(endMatch && INVOKE_CLOSE_TAG_RE.test(endMatch[0]));
      // Advance past closing </invoke>, or stop right before the next <invoke> so it is parsed cleanly
      INVOKE_OPEN_RE.lastIndex = isClosed ? endMatch.index + endMatch[0].length : bodyEnd;
      if (!fnName) continue;
      const body = text.slice(bodyStart, bodyEnd);
      const parsed = parseInvokeBody(fnName, body, `xml_${Date.now()}_${startIdx + calls.length}`, isClosed);
      if (parsed) calls.push(parsed);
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
      const fnName = String(parsed?.name || parsed?.tool || parsed?.function?.name || "").trim();
      if (parsed && fnName) {
        let rawArgs = parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.function?.arguments;
        let argsObj = {};
        if (typeof rawArgs === "string") {
          argsObj = parseJsonToolObject(rawArgs) || {};
        } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
          argsObj = rawArgs;
        } else {
          // Fallback: model placed tool parameters directly at the top level of the JSON object
          for (const [k, v] of Object.entries(parsed)) {
            if (k === "name" || k === "tool" || k === "function" || k === "type" || k === "id") continue;
            argsObj[k] = v;
          }
        }
        const unwrapped = unwrapToolCall(fnName, argsObj);
        calls.push({
          id: `xml_${Date.now()}_${calls.length}`,
          name: unwrapped.name,
          args: unwrapped.args,
        });
      }
    }

    // 1b. Fallback for unclosed <tool_call> / <function_call> / <tool_use> with complete JSON payload
    if (calls.length === 0) {
      const unclosedJsonTagRe = /<(tool_call|function_call|tool_use)(?:\s[^>]*)?>\s*(\{[\s\S]*\})\s*$/i;
      const um = unclosedJsonTagRe.exec(src);
      if (um) {
        const parsed = parseJsonToolObject(um[2]);
        const fnName = String(parsed?.name || parsed?.tool || parsed?.function?.name || "").trim();
        if (parsed && fnName) {
          let rawArgs = parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.function?.arguments;
          let argsObj = {};
          if (typeof rawArgs === "string") {
            argsObj = parseJsonToolObject(rawArgs) || {};
          } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
            argsObj = rawArgs;
          } else {
            for (const [k, v] of Object.entries(parsed)) {
              if (k === "name" || k === "tool" || k === "function" || k === "type" || k === "id") continue;
              argsObj[k] = v;
            }
          }
          const unwrapped = unwrapToolCall(fnName, argsObj);
          if (unwrapped.name && !TOOL_WRAPPER_NAMES.has(unwrapped.name.toLowerCase())) {
            calls.push({
              id: `xml_${Date.now()}_${calls.length}`,
              name: unwrapped.name,
              args: unwrapped.args,
            });
          }
        }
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
      /<(tool_call|function_call|tool_use|tool_result)(?:\s[^>]*)?>\s*[\s\S]*?<\/\1\s*>/gi,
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
    // Truncated/unclosed trailing DSML markup (including spaced/double-pipe `< | | DSML | | calls>`)
    out = out.replace(
      new RegExp(
        `<${DSML_PREFIX}(?:calls|function_calls|tool_calls|function_call|tool_call|invoke|parameter)\\b[\\s\\S]*$`,
        "gi"
      ),
      ""
    );
    // Unclosed trailing <tool_call>/<function_call>/<tool_use>/<tool_result>: only strip real
    // truncated payloads (JSON object/array or "name":), never prose mentioning the tag.
    out = out.replace(
      /<(tool_call|function_call|tool_use|tool_result)(?:\s[^>]*)?>\s*(?:\{|\[|"name"\s*:)[\s\S]*$/gi,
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
      new RegExp(`<\\/${DSML_PREFIX}?(?:calls|function_calls|tool_calls|function_call|tool_call|tool_result|invoke|parameter)\\s*>`, "gi"),
      ""
    );
    out = out.replace(/<\/(?:tool_call|tool_result|function_calls|function_call|tool_use|invoke|parameter)\s*>/gi, "");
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
    const head = s.slice(0, maxChars - 80).replace(/[\uD800-\uDBFF]$/, "");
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

  function renderStepsIntoAssistantEl(el, steps = [], live = "") {
    if (!el) return;
    const todo = todosByMsgId.get(el.dataset.msgId);
    const existing = el.querySelector(":scope > .agent-steps-wrap[data-agent-steps='1']");
    if (!steps.length && !todo && !live) {
      existing?.remove();
      return;
    }
    if (existing && existing.__agentStepsRef === steps && existing.__agentStepsCount === steps.length
        && existing.__todo === todo && existing.__live === live) return;
    const open = existing ? existing.classList.contains("is-open") : Boolean(todo || live);
    const wrap = buildStepsDetailsEl(steps, todo, live);
    wrap.__agentStepsRef = steps;
    wrap.__agentStepsCount = steps.length;
    wrap.__todo = todo;
    wrap.__live = live;
    wrap.classList.toggle("is-open", open);
    wrap.querySelector(".aez-activity-trigger").setAttribute("aria-expanded", String(open));
    wrap.querySelector(".aez-activity-drawer").inert = !open;
    if (existing?.querySelector(".agent-task-history[open]")) {
      const history = wrap.querySelector(".agent-task-history");
      if (history) history.open = true;
    }
    if (existing) existing.replaceWith(wrap);
    else el.prepend(wrap);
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
    if (typeof window.QChatScrollToBottom === "function") {
      window.QChatScrollToBottom(false);
    }
  }

  function renderCheckpointIntoAssistantEl(el, steps) {
    if (!el || !Array.isArray(steps)) return;
    const mutating = steps.filter((s) => s && s.snapshotId);
    const existing = el.querySelector(":scope > .agent-checkpoint-card[data-agent-checkpoint='1']");
    if (mutating.length === 0) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.__cpCount === mutating.length) return;
    if (existing) existing.remove();

    const card = document.createElement("div");
    card.className = "agent-checkpoint-card";
    card.dataset.agentCheckpoint = "1";
    card.__cpCount = mutating.length;

    const uniqueFiles = [];
    const seen = new Set();
    for (const s of mutating) {
      const key = String(s.target || s.desc || "");
      if (key && !seen.has(key)) {
        seen.add(key);
        uniqueFiles.push(s);
      }
    }

    const head = document.createElement("div");
    head.className = "agent-checkpoint-head";
    const meta = document.createElement("div");
    meta.className = "agent-checkpoint-meta";
    meta.innerHTML =
      `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
      `<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>` +
      `<span>Изменено файлов: ${uniqueFiles.length}</span>`;

    const allUndone = mutating.every((s) => s.undone);
    const undoAllBtn = document.createElement("button");
    undoAllBtn.type = "button";
    undoAllBtn.className = "agent-checkpoint-undo-btn";
    undoAllBtn.textContent = allUndone ? "Изменения отменены" : "Отменить все правки";
    undoAllBtn.disabled = allUndone;
    onBusyClick(undoAllBtn, async () => {

      const toUndo = mutating.filter((s) => !s.undone).reverse();
      let failed = 0;
      for (const s of toUndo) {
        try {
          await invoke("undo_snapshot", { id: s.snapshotId });
          s.undone = true;
        } catch {
          failed++;
        }
      }
      if (failed === 0) {
        undoAllBtn.dataset.completed = "true";
        undoAllBtn.textContent = "Изменения отменены";
      } else {
        undoAllBtn.textContent = `Повторить отмену (${failed})`;
        showAgentError(`Не удалось отменить правки. Осталось: ${failed}.`);
      }
    });

    head.append(meta, undoAllBtn);

    const filesRow = document.createElement("div");
    filesRow.className = "agent-checkpoint-files";
    const diffBox = document.createElement("pre");
    diffBox.className = "agent-checkpoint-diff";
    diffBox.hidden = true;

    let activeDiffTarget = null;
    for (const s of uniqueFiles) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "agent-checkpoint-file-chip";
      chip.textContent = String(s.target || s.desc);
      chip.title = s.detail ? "Нажми, чтобы посмотреть diff" : String(s.target || "");
      chip.addEventListener("click", () => {
        if (!s.detail) return;
        if (activeDiffTarget === s) {
          activeDiffTarget = null;
          diffBox.hidden = true;
          chip.classList.remove("is-active");
          return;
        }
        filesRow.querySelectorAll(".agent-checkpoint-file-chip").forEach((c) => c.classList.remove("is-active"));
        activeDiffTarget = s;
        chip.classList.add("is-active");
        diffBox.textContent = String(s.detail).slice(0, 6000);
        diffBox.hidden = false;
      });
      filesRow.appendChild(chip);
    }

    card.append(head, filesRow, diffBox);
    const footer = el.querySelector(":scope > .msg-footer");
    if (footer) el.insertBefore(card, footer);
    else el.appendChild(card);
  }

  function renderPlanBarIntoAssistantEl(el, msgId) {
    if (!el || !msgId || !planMsgIds.has(msgId)) return;
    if (el.querySelector(":scope > .agent-plan-bar[data-agent-plan='1']")) return;

    const bar = document.createElement("div");
    bar.className = "agent-plan-bar";
    bar.dataset.agentPlan = "1";

    const label = document.createElement("span");
    label.className = "agent-plan-bar-label";
    label.textContent = 'План готов. Перейти в режим "Действие" и выполнить его?';

    const actions = document.createElement("div");
    actions.className = "agent-plan-bar-actions";

    const refineBtn = document.createElement("button");
    refineBtn.type = "button";
    refineBtn.className = "btn-secondary agent-plan-btn";
    refineBtn.textContent = "Уточнить";
    refineBtn.addEventListener("click", () => {
      const inp = document.getElementById("promptInput");
      focusInputDesktopOnly(inp);
    });

    const execBtn = document.createElement("button");
    execBtn.type = "button";
    execBtn.className = "save-btn agent-plan-btn";
    execBtn.textContent = "Выполнить план";
    execBtn.addEventListener("click", () => {
      setAgentMode("act");
      planMsgIds.delete(msgId);
      bar.remove();
      const inp = document.getElementById("promptInput");
      const sendBtn = document.getElementById("sendBtn");
      if (inp && sendBtn) {
        inp.value = "Выполняй согласованный план по шагам.";
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        sendBtn.click();
      }
    });

    actions.append(refineBtn, execBtn);
    bar.append(label, actions);
    const footer = el.querySelector(":scope > .msg-footer");
    if (footer) el.insertBefore(bar, footer);
    else el.appendChild(bar);
  }

  function reattachStoredSteps() {
    const list = document.getElementById("messagesList");
    if (!list) return;
    for (const el of list.querySelectorAll(".msg-assistant")) {
      const id = el?.dataset?.msgId;
      if (!id) continue;
      const steps = stepsByMsgId.get(id);
      if (steps?.length || todosByMsgId.has(id)) {
        renderStepsIntoAssistantEl(el, steps, el.querySelector(".agent-steps-wrap")?.__live);
        if (steps?.length) renderCheckpointIntoAssistantEl(el, steps);
      }
      if (planMsgIds.has(id)) renderPlanBarIntoAssistantEl(el, id);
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
    renderStepsIntoAssistantEl(last, lastTurnSteps, text);
    if (!text) return;
    if (typeof window.QChatScrollToBottom === "function") {
      window.QChatScrollToBottom(false);
    }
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

  async function executeTool(rawName, rawArgs, steps, signal, opts = {}) {
    const unwrappedCall = unwrapToolCall(rawName, rawArgs);
    const name = unwrappedCall.name;
    const args = unwrappedCall.args;
    const isExtended = Boolean(opts.isExtended);
    const maxTimeoutSecs = isExtended ? CMD_TIMEOUT_EXTENDED : CMD_TIMEOUT_STANDARD;
    try {
      if (signal?.aborted) throw createAbortError();

      if (agentMode === "plan" && !PLAN_MODE_READONLY_TOOLS.has(name)) {
        return JSON.stringify({
          error:
            "Включён режим «План» (только чтение). Изменения файлов и запуск команд заблокированы — сначала согласуй план с пользователем.",
        });
      }

      const available = getToolDefs(isExtended, Boolean(workspace?.is_git_repo));
      const isListed = available.some((tool) => tool.function.name === name);
      if (!isListed) {
        const builtIn = [TOOL_DEFS_BASE, TOOL_DEFS_COMMON, TOOL_DEFS_GIT, TOOL_DEFS_GITHUB, TOOL_DEFS_MCP, [TOOL_DEF_MULTI_EDIT]]
          .some((group) => group.some((tool) => tool.function.name === name));
        if (builtIn || !hasConnectedMcp()) {
          return JSON.stringify({ error: `Инструмент ${name} недоступен. Проверь режим, платформу и активные подключения.` });
        }
      }

      if (name === "update_todo") {
        const rawItems = Array.isArray(args?.items) ? args.items : [];
        const clean = rawItems
          .map((it) => ({
            title: String(it?.title || "").trim().slice(0, 120),
            status: ["pending", "in_progress", "done", "failed"].includes(it?.status)
              ? it.status
              : "pending",
          }))
          .filter((it) => it.title)
          .slice(0, 14);
        if (!clean.length) return JSON.stringify({ error: "Укажи хотя бы один шаг с названием." });
        const targetMsgId = activeAgentMsgId || getActiveAssistantMsgId();
        if (targetMsgId) {
          const title = String(args.title || todosByMsgId.get(targetMsgId)?.title || "").trim().slice(0, 100);
          todosByMsgId.set(targetMsgId, { title, items: clean, running: true });
          const el = findAssistantElByMsgId(targetMsgId);
          if (el) renderStepsIntoAssistantEl(el, steps);
          if (typeof window.QChatScrollToBottom === "function") window.QChatScrollToBottom(false);
        }
        return JSON.stringify({ ok: true, count: clean.length });
      }

      if (name === "remember_project_note") {
        const note = String(args?.note || "").trim();
        if (!note) return JSON.stringify({ error: "Пустая заметка" });
        const existing = await invoke("read_project_rules");
        const filename = existing?.filename || "AGENTS.md";
        const hasExisting = Boolean(existing?.filename);
        let approvalToken = null;
        if (trustMode === "ask") {
          const gate = await requestActionApproval("edit_file", true, {
            title: `Сохранить правило в ${filename}?`,
            subtitle: note,
            riskLabel: "Память проекта",
            riskLevel: "normal",
            previewHtml: `+ - ${note}`,
            isDiff: true,
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            return JSON.stringify({ error: "Пользователь отклонил сохранение правила." });
          }
          approvalToken = gate.token;
        }
        const res = await invoke("edit_file", {
          path: filename,
          content: hasExisting ? `- ${note}` : `# Правила проекта\n\n- ${note}\n`,
          append: true,
          approvalToken,
        });
        steps.push({
          kind: "edit",
          desc: "Память проекта",
          target: filename,
          detail: `+ - ${note}`,
          snapshotId: res?.snapshot_id || null,
        });
        return JSON.stringify({ ok: true, filename, saved: note });
      }
      if (name === "inspect_folder") {
        const rel = typeof args?.path === "string" ? args.path : "";
        const maxDepth = parsePositiveLine(args?.max_depth);
        setLiveStepStatus(`Изучаю папку: ${rel || workspace?.name || "."}`);
        const res = await invoke("inspect_folder", {
          path: rel || null,
          maxDepth,
        });
        const extSummary = (res.by_extension || [])
          .slice(0, 6)
          .map((x) => `${x.ext}: ${x.count}`)
          .join(", ");
        const detail = [
          `Файлов: ${res.total_files}, папок: ${res.total_dirs}`,
          extSummary ? `Типы: ${extSummary}` : "",
          (res.tree || []).slice(0, 35).join("\n"),
        ]
          .filter(Boolean)
          .join("\n");
        steps.push({
          kind: "read",
          desc: "Обзор папки",
          target: rel || workspace?.name || ".",
          detail: detail || "(пустая папка)",
        });
        return JSON.stringify(res);
      }

      if (name === "read_document") {
        const filePath = String(args?.path || "").trim();
        setLiveStepStatus(`Читаю документ: ${filePath}`);
        const res = await invoke("read_document", {
          path: filePath,
          sheet: typeof args?.sheet === "string" ? args.sheet : null,
          startRow: parsePositiveLine(args?.start_row),
          maxRows: parsePositiveLine(args?.max_rows),
          offsetChars: Number.isFinite(Number(args?.offset_chars)) && Number(args?.offset_chars) >= 0
            ? Math.trunc(Number(args.offset_chars))
            : null,
          maxChars: parsePositiveLine(args?.max_chars),
        });
        const infoParts = [String(res.format || "").toUpperCase()];
        if (res.active_sheet) infoParts.push(`лист «${res.active_sheet}»`);
        if (res.total_rows != null) infoParts.push(`${res.total_rows} строк`);
        else infoParts.push(`${res.total_chars} симв.`);
        if (res.truncated) infoParts.push("обрезано");
        steps.push({
          kind: "read",
          desc: "Документ",
          target: res.path,
          detail: infoParts.join(" · ") + (res.note ? `\n${res.note}` : ""),
        });
        return JSON.stringify(res);
      }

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
        // Auto-route office documents to read_document to save rounds
        if (OFFICE_DOC_EXT_RE.test(filePath)) {
          return await executeTool("read_document", { path: filePath }, steps, signal, opts);
        }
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
        if (!filePath || (target === null ? content === null : replacement === null || content !== null)) {
          return JSON.stringify({ error: "Для записи укажи path и content, для замены укажи path, target и replacement." });
        }
        const replaceAll = parseBoolArg(args?.replace_all);

        let approvalToken = null;
        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения: ${filePath}`);
          const isCreateOrOverwrite = target === null;
          const previewText =
            target !== null
              ? buildEditPreviewDiff(target, replacement ?? "")
              : String(content ?? "").slice(0, 4000);
          const gate = await requestActionApproval("edit_file", true, {
            title: isCreateOrOverwrite ? `Создать или обновить «${filePath}»?` : `Изменить файл «${filePath}»?`,
            subtitle: `Папка: ${workspace?.name || ""}`,
            riskLabel: isCreateOrOverwrite ? "Запись" : "Правка",
            riskLevel: "normal",
            previewHtml: previewText,
            isDiff: target !== null,
            expandDetails: false,
            detailsLabel: target !== null ? "изменения" : "содержимое",
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Правка отклонена", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил изменение файла." });
          }
          approvalToken = gate.token;
        }

        setLiveStepStatus(`Изменяю файл: ${filePath}`);
        const res = await invoke("edit_file", {
          path: filePath,
          target,
          replacement,
          content,
          replaceAll,
          approvalToken,
        });
        steps.push({
          kind: "edit",
          desc: res.created ? "Создан файл" : "Правка",
          target: res.path,
          detail: res.diff,
          isDiff: true,
          snapshotId: res.snapshot_id || null,
          openableFiles: [res.path],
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
        let approvalToken = null;
        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения правок: ${filePath}`);
          const previewText = edits
            .map((ed, i) => `#${i + 1}\n${buildEditPreviewDiff(ed?.target ?? "", ed?.replacement ?? "")}`)
            .join("\n\n");
          const gate = await requestActionApproval("multi_edit", true, {
            title: `Внести ${edits.length} правок в «${filePath}»?`,
            subtitle: `Папка: ${workspace?.name || ""}`,
            riskLabel: "Правки",
            riskLevel: "normal",
            previewHtml: previewText,
            isDiff: true,
            expandDetails: false,
            detailsLabel: "изменения",
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Правки отклонены", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил изменения." });
          }
          approvalToken = gate.token;
        }
        setLiveStepStatus(`Пакетная правка: ${filePath}`);
        const res = await invoke("multi_edit", { path: filePath, edits, approvalToken });
        steps.push({
          kind: "edit",
          desc: `Правки (${edits.length})`,
          target: res.path,
          detail: res.diff,
          isDiff: true,
          snapshotId: res.snapshot_id || null,
          openableFiles: [res.path],
        });
        return JSON.stringify({ ok: true, path: res.path, replacements: res.replacements });
      }

      if (name === "move_file") {
        const from = String(args?.from || "").trim();
        const to = String(args?.to || "").trim();
        let approvalToken = null;
        if (trustMode === "ask") {
          setLiveStepStatus(`Жду подтверждения: ${from} → ${to}`);
          const gate = await requestActionApproval("move_file", true, {
            title: `Переместить «${from}» → «${to}»?`,
            subtitle: `Рабочая папка: ${workspace?.name || ""}`,
            riskLabel: "Перемещение",
            riskLevel: "normal",
            previewHtml: `${from}\n→ ${to}`,
            isDiff: false,
            expandDetails: false,
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Отклонено", target: `${from} → ${to}`, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил перемещение." });
          }
          approvalToken = gate.token;
        }
        setLiveStepStatus(`Перемещаю: ${from}`);
        const res = await invoke("move_file", { from, to, approvalToken });
        steps.push({
          kind: "edit",
          desc: "Перемещён",
          target: `${res.path} → ${res.to}`,
          detail: "",
          snapshotId: res.snapshot_id || null,
          openableFiles: res.to ? [res.to] : [],
        });
        return JSON.stringify({ ok: true, path: res.path, to: res.to });
      }

      if (name === "delete_file") {
        const filePath = String(args?.path || "").trim();
        let approvalToken = null;
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения удаления: ${filePath}`);
          const gate = await requestActionApproval("delete_file", true, {
            title: `Удалить файл «${filePath}»?`,
            subtitle: "После удаления файл можно вернуть кнопкой «Откатить»",
            riskLabel: "Удаление",
            riskLevel: "high",
            previewHtml: `Будет удалён файл: ${filePath}`,
            isDiff: false,
            expandDetails: false,
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Удаление отклонено", target: filePath, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил удаление." });
          }
          approvalToken = gate.token;
        }
        setLiveStepStatus(`Удаляю: ${filePath}`);
        const res = await invoke("delete_file", { path: filePath, approvalToken });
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
        if (!workspace?.is_git_repo) {
          return JSON.stringify({ error: "Текущая папка не является git-репозиторием." });
        }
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

      if (name === "run_script") {
        const runtime = String(args?.runtime || "python").trim().toLowerCase();
        const filename = typeof args?.filename === "string" && args.filename.trim() ? args.filename.trim() : null;
        const code = typeof args?.code === "string" ? args.code : null;
        const scriptArgs = Array.isArray(args?.args) ? args.args.map((x) => String(x)) : null;
        const prefTimeout = Math.min(maxTimeoutSecs, loadAgentPrefs().scriptTimeoutSecs || maxTimeoutSecs);
        const reqTimeout = Number(args?.timeout_secs);
        const timeoutSecs = Number.isFinite(reqTimeout) && reqTimeout > 0
          ? Math.min(maxTimeoutSecs, Math.max(5, Math.round(reqTimeout)))
          : prefTimeout;
        const rtLabel = runtime === "python" ? "Python" : runtime === "node" ? "Node.js" : "Shell";

        let approvalToken = null;
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения скрипта (${rtLabel})`);
          const preview = code
            ? `${filename ? `# ${filename}\n` : ""}${code.slice(0, 4000)}`
            : `Запуск файла: ${filename || "(не указан)"}`;
          const gate = await requestActionApproval("run_script", true, {
            title: `Запустить ${rtLabel}-скрипт${filename ? ` «${filename}»` : ""}?`,
            subtitle: `Папка: ${workspace?.name || ""} · таймаут ${timeoutSecs} сек · выполнится с правами пользователя`,
            riskLabel: "Скрипт",
            riskLevel: "exec",
            previewHtml: preview,
            isDiff: false,
            expandDetails: true,
            detailsLabel: "код скрипта",
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Скрипт отклонён", target: filename || rtLabel, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил запуск скрипта." });
          }
          approvalToken = gate.token;
        }

        setLiveStepStatus(`Запускаю ${rtLabel}-скрипт…`);
        const res = await invoke("run_script", {
          runtime,
          filename,
          code,
          args: scriptArgs,
          timeoutSecs,
          approvalToken,
        });
        const meta = res.timed_out
          ? "Остановлено по таймауту"
          : res.exit_code === 0
          ? "Готово"
          : `Ошибка (код ${res.exit_code ?? "?"})`;
        const touched = [...(res.created_files || []), ...(res.modified_files || [])];
        const filesNote = touched.length > 0 ? `\nСоздано/изменено: ${touched.join(", ")}` : "";
        steps.push({
          kind: res.timed_out || (res.exit_code && res.exit_code !== 0) ? "error" : "cmd",
          desc: `Скрипт (${rtLabel})`,
          target: res.script_path,
          detail: `${meta}${filesNote}\n${res.output || "(без вывода)"}`,
          snapshotId: res.snapshot_id || null,
          openableFiles: touched,
        });
        return JSON.stringify(res);
      }

      if (name === "configure_harness") {
        const action = String(args?.action || "get").trim().toLowerCase();
        if (action === "get") {
          const ap = loadAgentPrefs();
          const sp = loadSkillPrefs();
          const custom = loadCustomSkills();
          const disabled = new Set(sp.disabledBuiltins);
          const snapshot = {
            trust_mode: trustMode,
            auto_run_skills: sp.autoRun,
            remember_workspace: ap.rememberWorkspace,
            script_timeout_secs: ap.scriptTimeoutSecs,
            custom_instructions: ap.customInstructions,
            custom_skills: custom,
            builtin_skills: BUILTIN_SKILLS.map((s) => ({
              id: s.id,
              title: s.title,
              tag: s.tag,
              enabled: !disabled.has(s.id),
            })),
          };
          steps.push({
            kind: "read",
            desc: "Настройки агента",
            target: "Правила и навыки",
            detail: `Режим: ${trustMode} · Таймаут: ${ap.scriptTimeoutSecs}с · Своих навыков: ${custom.length}`,
          });
          return JSON.stringify(snapshot);
        }

        const confirmChange = async (title, detailText) => {
          if (trustMode === "auto_all") return true;
          setLiveStepStatus("Жду подтверждения настройки…");
          const ok = await showApprovalDialog({
            title,
            subtitle: "Настройки агента (вкладка «Настройки → Агент»)",
            riskLabel: "Настройка",
            riskLevel: "normal",
            previewHtml: detailText,
            isDiff: false,
            expandDetails: true,
            detailsLabel: "подробности",
            signal,
          });
          if (!ok && signal?.aborted) throw createAbortError();
          return ok;
        };

        const refreshUiIfOpen = () => {
          if (settingsSkillsPane && !settingsSkillsPane.hidden) renderSettingsSkillsTab();
        };

        if (action === "add_skill") {
          const title = String(args?.title || "").trim().slice(0, 60);
          const prompt = String(args?.prompt || "").trim();
          const tag = typeof args?.tag === "string" ? args.tag.trim().slice(0, 24) : "";
          const fillOnly = parseBoolArg(args?.fill_only);
          if (!title || !prompt) {
            return JSON.stringify({ error: "Для add_skill нужны непустые title и prompt." });
          }
          const ok = await confirmChange(
            `Добавить навык «${title}»?`,
            `${tag ? `Тег: ${tag}\n` : ""}${fillOnly ? "Режим: только подставлять в поле ввода\n" : ""}${prompt}`
          );
          if (!ok) {
            steps.push({ kind: "error", desc: "Настройка отклонена", target: title, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил добавление навыка." });
          }
          const skill = { id: `u_${Date.now()}`, title, tag, prompt, fillOnly };
          saveCustomSkills([skill, ...loadCustomSkills()]);
          refreshUiIfOpen();
          steps.push({ kind: "edit", desc: "Добавлен навык", target: title, detail: prompt });
          return JSON.stringify({ ok: true, skill });
        }

        if (action === "remove_skill") {
          const id = String(args?.skill_id || "").trim();
          const title = String(args?.title || "").trim().toLowerCase();
          const list = loadCustomSkills();
          const found = list.find((s) => (id && s.id === id) || (title && s.title.toLowerCase() === title));
          if (!found) {
            return JSON.stringify({ error: "Навык не найден среди пользовательских навыков." });
          }
          const ok = await confirmChange(`Удалить навык «${found.title}»?`, found.prompt);
          if (!ok) {
            return JSON.stringify({ error: "Пользователь отклонил удаление навыка." });
          }
          saveCustomSkills(list.filter((s) => s.id !== found.id));
          refreshUiIfOpen();
          steps.push({ kind: "edit", desc: "Удалён навык", target: found.title, detail: "" });
          return JSON.stringify({ ok: true, removed: found.title });
        }

        if (action === "toggle_builtin_skill") {
          const id = String(args?.skill_id || "").trim();
          const title = String(args?.title || "").trim().toLowerCase();
          const targetSkill = BUILTIN_SKILLS.find(
            (s) => (id && s.id === id) || (title && s.title.toLowerCase() === title)
          );
          if (!targetSkill) {
            return JSON.stringify({
              error: `Встроенный навык не найден. Доступны: ${BUILTIN_SKILLS.map((s) => s.id).join(", ")}`,
            });
          }
          const enabled = parseBoolArg(args?.enabled);
          const ok = await confirmChange(
            `${enabled ? "Включить" : "Скрыть"} встроенный навык «${targetSkill.title}»?`,
            targetSkill.prompt
          );
          if (!ok) {
            return JSON.stringify({ error: "Пользователь отклонил изменение навыка." });
          }
          const sp = loadSkillPrefs();
          const set = new Set(sp.disabledBuiltins);
          if (enabled) set.delete(targetSkill.id);
          else set.add(targetSkill.id);
          saveSkillPrefs({ ...sp, disabledBuiltins: Array.from(set) });
          refreshUiIfOpen();
          steps.push({
            kind: "edit",
            desc: enabled ? "Включён навык" : "Скрыт навык",
            target: targetSkill.title,
            detail: "",
          });
          return JSON.stringify({ ok: true, skill_id: targetSkill.id, enabled });
        }

        if (action === "set_rules") {
          if (typeof args.custom_instructions !== "string") {
            return JSON.stringify({ error: "Для set_rules укажи custom_instructions." });
          }
          const rulesText = args.custom_instructions.trim().slice(0, 1500);
          const ok = await confirmChange(
            "Обновить личные правила для агента?",
            rulesText || "(очистить правила)"
          );
          if (!ok) {
            return JSON.stringify({ error: "Пользователь отклонил обновление правил." });
          }
          saveAgentPrefs({ ...loadAgentPrefs(), customInstructions: rulesText });
          refreshUiIfOpen();
          steps.push({
            kind: "edit",
            desc: "Личные правила",
            target: "Обновлены",
            detail: rulesText || "(очищено)",
          });
          return JSON.stringify({ ok: true, custom_instructions: rulesText });
        }

        if (action === "set_prefs") {
          const curA = loadAgentPrefs();
          const curS = loadSkillPrefs();
          const changes = [];
          const nextA = { ...curA };
          const nextS = { ...curS };
          if (args?.auto_run_skills !== undefined) {
            nextS.autoRun = parseBoolArg(args.auto_run_skills);
            changes.push(`Автозапуск навыков: ${nextS.autoRun ? "вкл" : "выкл"}`);
          }
          if (args?.remember_workspace !== undefined) {
            nextA.rememberWorkspace = parseBoolArg(args.remember_workspace);
            changes.push(`Запоминать рабочую папку: ${nextA.rememberWorkspace ? "вкл" : "выкл"}`);
          }
          if (args?.script_timeout_secs !== undefined) {
            if (!agentCapabilities.scripts) return JSON.stringify({ error: "На этом устройстве скрипты недоступны." });
            const rawT = Number(args.script_timeout_secs);
            const snapped = rawT >= 90 ? 120 : rawT >= 45 ? 60 : 30;
            nextA.scriptTimeoutSecs = snapped;
            changes.push(`Таймаут скриптов: ${snapped} сек`);
          }
          if (changes.length === 0) {
            return JSON.stringify({ error: "Не указано ни одного параметра для set_prefs." });
          }
          const ok = await confirmChange("Изменить настройки агента?", changes.join("\n"));
          if (!ok) {
            return JSON.stringify({ error: "Пользователь отклонил изменение настроек." });
          }
          saveAgentPrefs(nextA);
          saveSkillPrefs(nextS);
          if (!nextA.rememberWorkspace) localStorage.removeItem(STORAGE_WORKSPACE);
          else if (workspace) localStorage.setItem(STORAGE_WORKSPACE, JSON.stringify(workspace));
          refreshUiIfOpen();
          steps.push({ kind: "edit", desc: "Настройки агента", target: "Обновлены", detail: changes.join(" · ") });
          return JSON.stringify({ ok: true, applied: changes });
        }

        return JSON.stringify({
          error: "Неизвестное действие configure_harness (доступны: get, add_skill, remove_skill, toggle_builtin_skill, set_rules, set_prefs).",
        });
      }

      if (name === "run_command") {
        const command = String(args?.command || "").trim();
        if (!command) {
          return JSON.stringify({
            error:
              'Пустая команда: передай непустую shell-строку в аргументе "command", например {"name":"run_command","arguments":{"command":"ls -la"}}.',
          });
        }
        const reqTimeout = Number(args?.timeout_secs);
        const timeoutSecs = Number.isFinite(reqTimeout) && reqTimeout > 0
          ? Math.min(maxTimeoutSecs, Math.max(5, Math.round(reqTimeout)))
          : maxTimeoutSecs;
        let approvalToken = null;
        if (trustMode !== "auto_all") {
          setLiveStepStatus(`Жду подтверждения: ${command}`);
          const gate = await requestActionApproval("run_command", true, {
            title: "Выполнить команду в папке?",
            subtitle: `${workspace?.name || ""} · таймаут ${timeoutSecs} сек · выполнится с правами пользователя`,
            riskLabel: "Команда",
            riskLevel: "exec",
            previewHtml: command,
            isDiff: false,
            expandDetails: true,
            detailsLabel: "команду",
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: "Команда отклонена", target: command, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил выполнение команды." });
          }
          approvalToken = gate.token;
        }

        setLiveStepStatus(`Выполняю: ${command}`);
        const res = await invoke("run_command", { command, timeoutSecs, approvalToken });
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

      if (name === "read_image") {
        const path = String(args?.path || "").trim();
        setLiveStepStatus(`Открываю изображение ${path}…`);
        const res = await invoke("read_image", { path });
        if (Array.isArray(opts.pendingImages) && res?.dataUrl) {
          opts.pendingImages.push({ label: res.path || path, dataUrl: res.dataUrl });
        }
        steps.push({
          kind: "read",
          desc: "Изображение",
          target: res.path || path,
          detail: `${res.mimeType} · ${Math.round((res.sizeBytes || 0) / 1024)} КБ`,
          images: res?.dataUrl ? [res.dataUrl] : [],
        });
        return JSON.stringify({
          path: res.path,
          mime_type: res.mimeType,
          size_bytes: res.sizeBytes,
          note: "Изображение передано модели в следующем блоке для визуального анализа.",
        });
      }

      if (name === "inspect_archive") {
        const path = String(args?.path || "").trim();
        const entry = args?.entry ? String(args.entry).trim() : null;
        setLiveStepStatus(entry ? `Читаю ${entry} из ${path}…` : `Смотрю архив ${path}…`);
        const res = await invoke("inspect_archive", { path, entry });
        const detail =
          res.mode === "read"
            ? `${res.entryName}\n${String(res.content || "").slice(0, 1200)}`
            : `${(res.entries || []).length} файлов\n${(res.entries || [])
                .slice(0, 25)
                .map((e) => `${e.isDir ? "[dir] " : ""}${e.name} (${e.size} B)`)
                .join("\n")}`;
        steps.push({
          kind: "read",
          desc: entry ? "Файл из архива" : "Архив",
          target: entry ? `${res.path} → ${entry}` : res.path,
          detail,
        });
        return JSON.stringify(res);
      }

      if (name === "fetch_url") {
        const url = String(args?.url || "").trim();
        const maxChars = parsePositiveLine(args?.max_chars);
        setLiveStepStatus(`Загружаю ${url}…`);
        const res = await invoke("fetch_url", { url, maxChars });
        steps.push({
          kind: res.status >= 400 ? "error" : "read",
          desc: "HTTP-запрос",
          target: url,
          detail: `HTTP ${res.status} · ${res.contentType || "text"}\n${String(res.content || "").slice(0, 1000)}`,
        });
        return JSON.stringify(res);
      }

      if (name === "github_list_dir") {
        const path = args?.path ? String(args.path) : "";
        setLiveStepStatus(`GitHub: открываю ${path || "/"}…`);
        const res = await invoke("github_list_dir", {
          path,
          repo: args?.repo ? String(args.repo) : null,
          branch: args?.branch ? String(args.branch) : null,
        });
        steps.push({ kind: "read", desc: "GitHub папка", target: path || "/", detail: `${res.length} элементов` });
        return JSON.stringify(res);
      }

      if (name === "github_read_file") {
        const path = String(args?.path || "").trim();
        setLiveStepStatus(`GitHub: читаю ${path}…`);
        const res = await invoke("github_read_file", {
          path,
          repo: args?.repo ? String(args.repo) : null,
          branch: args?.branch ? String(args.branch) : null,
        });
        steps.push({ kind: "read", desc: "GitHub файл", target: `${res.repo}:${res.path}`, detail: `${res.size} байт · sha ${String(res.sha || "").slice(0, 7)}` });
        return JSON.stringify(res);
      }

      if (name === "github_list_releases") {
        const tag = String(args.tag || "").trim() || null;
        const repo = String(args.repo || "").trim() || githubStatus.activeRepo;
        setLiveStepStatus("Проверяю релизы GitHub…");
        const releases = await invoke("github_list_releases", { repo, tag, limit: parsePositiveLine(args.limit) });
        const assets = releases.flatMap((release) => release.assets.map((asset) => asset.name));
        steps.push({ kind: "read", desc: "Релизы GitHub", target: tag || repo,
          detail: `Релизов: ${releases.length}, файлов: ${assets.length}\n${assets.slice(0, 15).join("\n")}` });
        return JSON.stringify({ repo, releases });
      }

      if (name === "github_find_files") {
        const pattern = String(args.pattern || "").trim();
        setLiveStepStatus(`Ищу в дереве GitHub: ${pattern}…`);
        const result = await invoke("github_find_files", {
          pattern, repo: args.repo || null, branch: args.branch || null, limit: parsePositiveLine(args.limit),
        });
        const note = result.tree_truncated ? "GitHub вернул только часть дерева." : "";
        steps.push({ kind: "read", desc: "Файлы GitHub", target: pattern,
          detail: `Совпадений: ${result.matched} ${note}\n${result.files.map((file) => file.path).join("\n")}` });
        return JSON.stringify({ hint: "Файлы релизов ищи через github_list_releases.", ...result });
      }

      if (name === "github_search_code") {
        const query = String(args?.query || "").trim();
        setLiveStepStatus(`GitHub: ищу «${query}»…`);
        const res = await invoke("github_search_code", {
          query,
          repo: args?.repo ? String(args.repo) : null,
        }).catch((err) => { throw new Error(`${err?.message || err} ${GITHUB_SEARCH_HINT}`); });
        steps.push({ kind: "read", desc: "Поиск по коду GitHub", target: query, detail: `Совпадений: ${res.matches.length}. Только основная ветка.` });
        return JSON.stringify({ hint: GITHUB_SEARCH_HINT, ...res });
      }

      if (name === "github_list_branches") {
        setLiveStepStatus("GitHub: список веток…");
        const res = await invoke("github_list_branches", {
          repo: args?.repo ? String(args.repo) : null,
        });
        steps.push({ kind: "read", desc: "GitHub ветки", target: githubStatus.activeRepo || "repo", detail: res.join(", ") });
        return JSON.stringify(res);
      }

      if (name === "github_write_file") {
        const path = String(args?.path || "").trim();
        if (!path || typeof args.content !== "string" || !String(args.message || "").trim()) {
          return JSON.stringify({ error: "Для коммита нужны path, content и message." });
        }
        const message = String(args.message).trim();
        const content = String(args?.content ?? "");
        const repoName = args?.repo ? String(args.repo) : githubStatus.activeRepo || "GitHub";
        const ok = await requestActionApproval("github_write_file", trustMode === "ask", {
          title: "Коммит в GitHub?",
          subtitle: `${repoName} · ${args.branch || (repoName === githubStatus.activeRepo && githubStatus.activeBranch) || "основная ветка"} · ${path}`,
          riskLabel: "Коммит",
          riskLevel: "normal",
          previewHtml: `${message}\n\n${content.slice(0, 600)}`,
          detailsLabel: "содержимое коммита",
          signal,
        });
        if (!ok.approved) return JSON.stringify({ error: "Пользователь отклонил коммит в GitHub." });
        setLiveStepStatus(`GitHub: коммит ${path}…`);
        const res = await invoke("github_write_file", {
          path,
          content,
          message,
          branch: args?.branch ? String(args.branch) : null,
          sha: args?.sha ? String(args.sha) : null,
          repo: args?.repo ? String(args.repo) : null,
          approvalToken: ok.token,
        });
        steps.push({ kind: "edit", desc: "GitHub коммит", target: `${res.repo}:${res.path}`, detail: `${message}\nsha: ${res.commitSha || ""}` });
        return JSON.stringify(res);
      }

      if (name === "github_create_branch") {
        const branch = String(args?.branch || "").trim();
        const ok = await requestActionApproval("github_create_branch", trustMode === "ask", {
          title: "Создать ветку GitHub?",
          subtitle: `${args?.repo || githubStatus.activeRepo || "GitHub"} · ${branch}`,
          riskLabel: "Ветка",
          riskLevel: "normal",
          previewHtml: `Новая ветка: ${branch}`,
          detailsLabel: "детали",
          signal,
        });
        if (!ok.approved) return JSON.stringify({ error: "Пользователь отклонил создание ветки." });
        setLiveStepStatus(`GitHub: создаю ветку ${branch}…`);
        const res = await invoke("github_create_branch", {
          branch,
          fromBranch: args?.from_branch ? String(args.from_branch) : null,
          repo: args?.repo ? String(args.repo) : null,
          approvalToken: ok.token,
        });
        steps.push({ kind: "edit", desc: "GitHub ветка", target: branch, detail: `От ${res.fromBranch}` });
        return JSON.stringify(res);
      }

      if (name === "github_create_pr") {
        const title = String(args?.title || "").trim();
        const head = String(args?.head || "").trim();
        const ok = await requestActionApproval("github_create_pr", trustMode !== "auto_all", {
          title: "Открыть Pull Request?",
          subtitle: `${args?.repo || githubStatus.activeRepo || "GitHub"} · ${head} → ${args.base || "основная ветка"}`,
          riskLabel: "Pull Request",
          riskLevel: "high",
          previewHtml: `${title}\n\n${String(args?.body || "").slice(0, 600)}`,
          detailsLabel: "описание PR",
          signal,
        });
        if (!ok.approved) return JSON.stringify({ error: "Пользователь отклонил создание PR." });
        setLiveStepStatus(`GitHub: создаю PR…`);
        const res = await invoke("github_create_pr", {
          title,
          body: args?.body ? String(args.body) : null,
          head,
          base: args?.base ? String(args.base) : null,
          repo: args?.repo ? String(args.repo) : null,
          approvalToken: ok.token,
        });
        steps.push({ kind: "exec", desc: "GitHub PR", target: `#${res.number} ${res.title}`, detail: res.htmlUrl });
        return JSON.stringify(res);
      }

      if (name === "mcp_list_tools") {
        const serverFilter = String(args?.server || "").trim().toLowerCase();
        const queryFilter = String(args?.query || "").trim().toLowerCase();
        setLiveStepStatus("Читаю список MCP-инструментов…");
        const snap = await invoke("mcp_get_snapshot");
        if (snap && Array.isArray(snap.servers)) {
          mcpSnapshot = snap;
          rebuildMcpToolMap();
        }
        const servers = (mcpSnapshot.servers || [])
          .filter((s) => canUseMcpServer(s) && (!serverFilter || s.id.toLowerCase() === serverFilter || s.name.toLowerCase().includes(serverFilter)));
        let tools = (mcpSnapshot.tools || []).filter((t) => {
          if (!servers.some((s) => s.id === t.serverId)) {
            return false;
          }
          if (queryFilter) {
            return (
              t.name.toLowerCase().includes(queryFilter) ||
              (t.description || "").toLowerCase().includes(queryFilter)
            );
          }
          return true;
        });
        const totalMatched = tools.length;
        tools = tools.slice(0, 40).map((t) => ({
          server: t.serverId,
          name: t.name,
          description: (t.description || "").slice(0, 220),
          parameters: t.inputSchema,
        }));
        const resources = (mcpSnapshot.resources || [])
          .filter((r) => servers.some((s) => s.id === r.serverId))
          .slice(0, 20);
        steps.push({
          kind: "read",
          desc: "MCP-инструменты",
          target: serverFilter || "все серверы",
          detail: `Серверов: ${servers.length}, инструментов: ${totalMatched}`,
        });
        return JSON.stringify({
          servers: servers.map((s) => ({ id: s.id, name: s.name, toolCount: s.toolCount, info: s.serverInfo })),
          tools,
          totalMatched,
          resources,
        });
      }

      if (name === "mcp_read_resource") {
        const serverId = String(args?.server || args?.server_id || "").trim();
        const uri = String(args?.uri || "").trim();
        if (!uri || !mcpSnapshot.servers.some((s) => s.id === serverId && canUseMcpServer(s))) {
          return JSON.stringify({ error: "Укажи URI и ID подключённого сервера из mcp_list_tools." });
        }
        setLiveStepStatus(`MCP ресурс ${uri}…`);
        const res = await invoke("mcp_read_resource", { serverId, uri });
        steps.push({
          kind: "read",
          desc: `MCP (${serverId})`,
          target: uri,
          detail: String(res.text || "").slice(0, 1200),
        });
        return JSON.stringify(res);
      }

      // Direct MCP tool (mcp__<server>__<tool>), explicit mcp_call_tool, or bare MCP tool name fallback
      let resolvedMcp = null;
      if (name === "mcp_call_tool") {
        const params = typeof args.arguments === "string" ? parseJsonToolObject(args.arguments) : args.arguments;
        if (args.arguments !== undefined && (!params || Array.isArray(params) || typeof params !== "object")) {
          return JSON.stringify({ error: "Передай arguments как JSON-объект." });
        }
        resolvedMcp = {
          serverId: String(args?.server || args?.server_id || "").trim(),
          toolName: String(args?.tool || args?.name || "").trim(),
          toolArgs: params || {},
        };
      } else if (mcpToolMap.has(name)) {
        const entry = mcpToolMap.get(name);
        resolvedMcp = {
          serverId: entry.serverId,
          toolName: entry.toolName,
          toolArgs: args && typeof args === "object" ? args : {},
        };
      } else if (hasConnectedMcp()) {
        const matches = (mcpSnapshot.tools || []).filter((t) => t.name === name);
        if (matches.length > 1) return JSON.stringify({ error: "Уточни сервер через mcp_call_tool." });
        const directMatch = matches[0];
        if (directMatch) {
          resolvedMcp = {
            serverId: directMatch.serverId,
            toolName: directMatch.name,
            toolArgs: args && typeof args === "object" ? args : {},
          };
        }
      }

      if (resolvedMcp) {
        const { serverId, toolName, toolArgs } = resolvedMcp;
        if (!serverId || !toolName) {
          return JSON.stringify({ error: "Укажи server и tool для вызова MCP." });
        }
        const srvObj = (mcpSnapshot.servers || []).find((s) => s.id === serverId);
        if (!srvObj || !canUseMcpServer(srvObj)) {
          return JSON.stringify({ error: "Сервер недоступен. Проверь ID через mcp_list_tools." });
        }
        const needsApproval = !srvObj.autoApprove && trustMode !== "auto_all";
        let approvalToken = null;
        if (needsApproval) {
          setLiveStepStatus(`Жду подтверждения MCP: ${toolName}`);
          const previewJson = JSON.stringify(toolArgs, null, 2);
          const gate = await requestActionApproval("mcp_call_tool", true, {
            title: `Вызвать MCP «${toolName}»?`,
            subtitle: `Сервер: ${srvObj?.name || serverId}`,
            riskLabel: "MCP",
            riskLevel: "normal",
            previewHtml: previewJson.slice(0, 1800),
            isDiff: false,
            expandDetails: previewJson.length > 4,
            detailsLabel: "параметры",
            signal,
          });
          if (!gate.approved) {
            if (signal?.aborted) throw createAbortError();
            steps.push({ kind: "error", desc: `MCP (${serverId})`, target: toolName, detail: "Отклонено пользователем" });
            return JSON.stringify({ error: "Пользователь отклонил вызов MCP-инструмента." });
          }
          approvalToken = gate.token;
        }
        setLiveStepStatus(`MCP ${srvObj?.name || serverId}: ${toolName}…`);
        const res = await invoke("mcp_call_tool", {
          serverId,
          tool: toolName,
          arguments: toolArgs,
          approvalToken,
        });
        const stepImgs = [];
        if (Array.isArray(res.images)) {
          for (const img of res.images) {
            if (img?.data) {
              const url = `data:${img.mimeType || "image/png"};base64,${img.data}`;
              stepImgs.push(url);
              if (Array.isArray(opts.pendingImages)) {
                opts.pendingImages.push({ label: `${toolName} (${serverId})`, dataUrl: url });
              }
            }
          }
        }
        steps.push({
          kind: res.isError ? "error" : "edit",
          desc: `MCP · ${srvObj?.name || serverId}`,
          target: toolName,
          detail: String(res.text || "(пустой ответ)").slice(0, 1600),
          images: stepImgs,
        });
        return JSON.stringify({
          server: serverId,
          tool: toolName,
          is_error: Boolean(res.isError),
          truncated: Boolean(res.truncated),
          text: res.text,
          images_count: stepImgs.length,
        });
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

  let preferYandexForAgentWeb = false;

  function isAgentNetworkError(err) {
    const msg = String(err?.message || "");
    return (
      err instanceof TypeError ||
      /networkerror|network error|failed to fetch|fetch failed|load failed|err_network|connection reset|aborted unexpectedly|ошибка соединения|не ответил вовремя|таймаут|timed out|dns error|connection refused|unexpected eof|broken pipe/i.test(msg)
    );
  }

  function getAgentProxyConfig(settings) {
    const defaults = window.QCHAT_DEFAULTS || {};
    const proxyUrl = normalizeUrl(settings?.proxyUrl || defaults.proxyUrl || "");
    const fallbackProxyUrl = normalizeUrl(defaults.fallbackProxyUrl || "");
    const yandexProxyUrl = normalizeUrl(defaults.yandexProxyUrl || "");
    const proxyMode = String(settings?.proxyMode || "").trim();
    const customProxyUrl = normalizeUrl(settings?.customProxyUrl || "");
    const hasCustomProxy =
      proxyMode === "custom" ? Boolean(customProxyUrl) : !proxyMode && Boolean(customProxyUrl);
    const useCustomProxyForBuiltin = hasCustomProxy && settings?.useCustomProxyForBuiltin === true;
    return {
      proxyUrl,
      fallbackProxyUrl,
      yandexProxyUrl,
      customProxyUrl,
      hasCustomProxy,
      useCustomProxyForBuiltin,
    };
  }

  function buildAgentRequest(targetUrl, settings, headers, useProxy) {
    if (!useProxy) {
      return { url: targetUrl, headers: { ...headers }, usedProxy: false };
    }
    const { proxyUrl } = getAgentProxyConfig(settings);
    if (proxyUrl && !isLocalTarget(targetUrl)) {
      const nextHeaders = { ...headers, "X-Proxy-Target": targetUrl };
      if (/^https:\/\/functions\.yandexcloud\.net\//i.test(proxyUrl) && nextHeaders.Authorization) {
        nextHeaders["X-Upstream-Authorization"] = nextHeaders.Authorization;
        delete nextHeaders.Authorization;
      }
      return {
        url: proxyUrl,
        headers: nextHeaders,
        usedProxy: true,
      };
    }
    return { url: targetUrl, headers: { ...headers }, usedProxy: false };
  }

  async function shouldFallbackAgentProxy(res) {
    if (!res) return false;
    if (res.status === 451 || res.status === 502 || res.status === 503 || res.status === 504) {
      return true;
    }
    if (res.status === 403) {
      try {
        const body = await res.clone().text();
        return /country|region|territory|location|geo|not supported|not available|blocked|unsupported_country|access denied|forbidden:\s*not authorized|origin not allowed/i.test(
          String(body || "")
        );
      } catch {
        return false;
      }
    }
    return false;
  }

  async function fetchAgentResponse({ targetUrl, settings, headers, body, signal, useProxy }) {
    const init = {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    };
    const {
      fallbackProxyUrl,
      yandexProxyUrl,
      customProxyUrl,
      hasCustomProxy,
      useCustomProxyForBuiltin,
    } = getAgentProxyConfig(settings);
    const desktopFetch =
      typeof window.QChatDesktopHttp?.fetch === "function" ? window.QChatDesktopHttp.fetch : null;

    // Built-in / synced web API endpoints: direct (or opt-in custom proxy) with automatic Yandex Cloud fallback
    if (!useProxy) {
      const isWorkersWeb = /^https:\/\/nethers-gemini\.qualbyy\.workers\.dev\/web\//i.test(targetUrl);
      const canUseYandex = Boolean(yandexProxyUrl && isWorkersWeb);
      const isTransientRelayStatus = (res) =>
        Boolean(res && (res.status === 502 || res.status === 503 || res.status === 504));
      const delayAbortable = (ms) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(signal.reason || new DOMException("Aborted", "AbortError"));
          const t = setTimeout(resolve, ms);
          if (signal) {
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(signal.reason || new DOMException("Aborted", "AbortError"));
              },
              { once: true }
            );
          }
        });
      const doYandexWebOnce = () => {
        const yReq = buildAgentRequest(
          targetUrl,
          { ...settings, proxyUrl: yandexProxyUrl },
          headers,
          true
        );
        const yInit = { ...init, body: JSON.stringify({ ...body, stream: false }) };
        return (desktopFetch || fetch)(yReq.url, { ...yInit, headers: yReq.headers });
      };
      const doYandexWeb = async () => {
        try {
          const res = await doYandexWebOnce();
          if (isTransientRelayStatus(res)) {
            await delayAbortable(550);
            return await doYandexWebOnce();
          }
          return res;
        } catch (err) {
          if (err?.name === "AbortError" || !isAgentNetworkError(err)) throw err;
          await delayAbortable(550);
          return await doYandexWebOnce();
        }
      };

      if (useCustomProxyForBuiltin && isWorkersWeb) {
        const customReq = buildAgentRequest(
          targetUrl,
          { ...settings, proxyUrl: customProxyUrl },
          headers,
          true
        );
        try {
          const customRes = await fetch(customReq.url, { ...init, headers: customReq.headers });
          if (canUseYandex && (await shouldFallbackAgentProxy(customRes))) {
            return await doYandexWeb();
          }
          return customRes;
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          if (canUseYandex && isAgentNetworkError(err)) {
            return await doYandexWeb();
          }
          throw err;
        }
      }

      if (canUseYandex && preferYandexForAgentWeb) {
        try {
          const yRes = await doYandexWebOnce();
          if (!isTransientRelayStatus(yRes)) return yRes;
        } catch (err) {
          if (err?.name === "AbortError") throw err;
        }
        preferYandexForAgentWeb = false;
        try {
          return await (desktopFetch || fetch)(targetUrl, { ...init, headers });
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          if (isAgentNetworkError(err)) {
            await delayAbortable(550);
            return await doYandexWebOnce();
          }
          throw err;
        }
      }

      try {
        return await (desktopFetch || fetch)(targetUrl, { ...init, headers });
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        if (canUseYandex && isAgentNetworkError(err)) {
          preferYandexForAgentWeb = true;
          try {
            return await doYandexWeb();
          } catch (fallbackErr) {
            if (fallbackErr?.name === "AbortError") throw fallbackErr;
            throw new Error(
              "Сервер модели временно недоступен через прокси. Попробуй ещё раз через пару секунд."
            );
          }
        }
        throw new Error(
          "Сетевая ошибка: сервер модели недоступен, оборвалось соединение или мешает VPN/блокировщик."
        );
      }
    }

    if (useProxy && !hasCustomProxy && !isLocalTarget(targetUrl) && desktopFetch) {
      return await desktopFetch(targetUrl, { ...init, headers });
    }

    const first = buildAgentRequest(targetUrl, settings, headers, useProxy);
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
    if (canFallback && (await shouldFallbackAgentProxy(res))) {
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
    const searchProvider = String(settings.searchProvider || "tavily").trim();
    const tavilyKey = String(settings.tavilyKey || "").trim();
    let found = [];
    if (
      searchProvider === "tavily" &&
      !tavilyKey &&
      !(settings.tavilySynced && (settings.webAccessToken || String(window?.Telegram?.WebApp?.initData || "").trim())) &&
      settings.providerId === "openrouter"
    ) {
      result.useOpenRouterWebTool = true;
      return result;
    }
    if (typeof P.runWebSearch === "function") {
      found = await P.runWebSearch({ settings, query, maxResults, signal });
    } else if (tavilyKey && typeof P.searchTavily === "function") {
      found = await P.searchTavily({ query, apiKey: tavilyKey, maxResults, signal });
    } else if (
      settings.tavilySynced &&
      (settings.webAccessToken || String(window?.Telegram?.WebApp?.initData || "").trim()) &&
      typeof P.searchWebTavily === "function"
    ) {
      found = await P.searchWebTavily({ settings, query, maxResults, signal });
    } else {
      throw new Error(
        "Для поиска в интернете настрой провайдер в «Настройки → Поиск» (например DuckDuckGo без ключа или Tavily)."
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
    const userAgentRules = loadAgentPrefs().customInstructions.trim();
    let systemPrompt = isBuiltinProvider
      ? [agentMode === "plan" ? "Режим плана. Только чтение, без правок, запуска команд и вызовов MCP-действий." : "",
          hasActiveGitHubRepo() ? GITHUB_DISCOVERY_PROMPT.join("\n") : "",
          "Для многошаговых задач обновляй update_todo({title, items:[{title,status}]}) со статусами pending, in_progress, done или failed.",
          String(settings.systemPrompt || "").trim(), userAgentRules ? `## Личные правила пользователя для агента\n${userAgentRules}` : ""]
          .filter(Boolean)
          .join("\n\n")
      : buildAgentSystemPrompt(String(settings.systemPrompt || "").trim(), workspace, isExtended);
    if (workspace) {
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
    if (typeof onDelta === "function") onDelta("");

    let heartbeatTimer = null;
    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    if (typeof onDelta === "function") {
      heartbeatTimer = setInterval(() => {
        if (!signal?.aborted) onDelta("");
      }, 5000);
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
    const mcpSummaryText = buildMcpPromptSection(true);
    const buildBody = (msgs, includeTools = true) => {
      const body = { messages: msgs, stream: false };
      if (usesWebApi) {
        body.desktopAgent = true;
        body.agentPlatform = agentCapabilities.platform;
        body.capabilities = { ...agentCapabilities };
        body.hasWorkspace = Boolean(workspace);
        body.workspaceName = workspace?.name || "";
        body.isGitRepo = Boolean(workspace?.is_git_repo) && agentCapabilities.git;
        if (hasActiveGitHubRepo() && agentCapabilities.github) {
          body.githubRepo = `${githubStatus.activeRepo}${githubStatus.activeBranch ? `@${githubStatus.activeBranch}` : ""}`;
        }
        if (mcpSummaryText) body.mcpSummary = mcpSummaryText;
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
        if (supportsNativeTools) tools.push(...getToolDefs(isExtended, Boolean(workspace?.is_git_repo)));
        if (tools.length > 0) body.tools = tools;
      }
      return body;
    };

    try {

    // Автоматически читаем корень выбранной папки на старте хода (чтение безопасно во всех режимах),
    // чтобы даже слабые/бесплатные модели сразу видели реальные файлы и не придумывали свои темы.
    if (workspace) {
      try {
        const initialListing = await executeTool("list_dir", { path: "" }, steps, signal, { isExtended });
        attachLiveSteps(steps, activeAgentMsgId);
        apiMessages.push({
          role: "user",
          content: `[Содержимое рабочей папки "${workspace?.name || ""}" (${workspace?.path || ""})]\n<tool_result name="list_dir">\n${initialListing.slice(0, 4500)}\n</tool_result>\nИспользуй только доступные инструменты. Список относится к локальной папке, а не к GitHub.`,
        });
      } catch (err) {
        // не блокируем ход при ошибке чтения корня, но отмену пробрасываем
        if (err?.name === "AbortError") throw err;
      }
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
        const pendingImages = [];
        for (const tc of limitedCalls) {
          const fnArgs = normalizeToolArgs(
            tc.function.name,
            parseJsonToolObject(tc.function.arguments || "{}") || {}
          );
          const resultStr = await executeTool(tc.function.name, fnArgs, steps, signal, { isExtended, pendingImages });
          attachLiveSteps(steps, activeAgentMsgId);
          apiMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: truncateToolResult(resultStr, 9000),
          });
        }
        if (pendingImages.length > 0) {
          apiMessages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: `[Визуальные превью от инструментов: ${pendingImages.map((i) => i.label).join(", ")}]`,
              },
              ...pendingImages.slice(0, 2).map((i) => ({
                type: "image_url",
                image_url: { url: i.dataUrl },
              })),
            ],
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
        const pendingImages = [];
        const perToolLimit = usesWebApi
          ? Math.min(isExtended ? 9000 : 10500, Math.floor((isExtended ? 30000 : 10500) / limitedXml.length))
          : 9000;
        for (const xc of limitedXml) {
          const resultStr = await executeTool(xc.name, xc.args, steps, signal, { isExtended, pendingImages });
          attachLiveSteps(steps, activeAgentMsgId);
          results.push(`<tool_result name="${xc.name}">\n${truncateToolResult(resultStr, perToolLimit)}\n</tool_result>`);
        }
        let combinedResults = results.join("\n\n");
        if (usesWebApi && !isExtended && combinedResults.length > 11400) {
          combinedResults = `${combinedResults.slice(0, 11320)}\n...[общий вывод инструментов обрезан]`;
        }
        if (pendingImages.length > 0) {
          apiMessages.push({
            role: "user",
            content: [
              { type: "text", text: combinedResults },
              ...pendingImages.slice(0, 2).map((i) => ({
                type: "image_url",
                image_url: { url: i.dataUrl },
              })),
            ],
          });
        } else {
          apiMessages.push({ role: "user", content: combinedResults });
        }
        continue;
      }

      const cleanedAnswer = stripToolCallMarkup(assistantContent);
      if (!cleanedAnswer && (hadRealToolCall || assistantContent.trim() !== "") && round < maxRounds - 1) {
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

    if (agentMode === "plan" && activeAgentMsgId && finalAnswer) {
      planMsgIds.add(activeAgentMsgId);
      setTimeout(() => reattachStoredSteps(), 60);
      setTimeout(() => reattachStoredSteps(), 180);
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
    } finally {
      stopHeartbeat();
    }
  }

  async function runAnthropicAgentLoop({ settings, messages, signal, onDelta, webSearch = false, origSendChat }) {
    const steps = [];
    lastTurnSteps = steps;
    activeAgentMsgId = getActiveAssistantMsgId();

    let isExtended = true;
    let systemPrompt = buildAgentSystemPrompt(String(settings.systemPrompt || "").trim(), workspace, isExtended);
    if (workspace) {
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
        systemPrompt += `\n\n[Содержимое рабочей папки "${workspace?.name || ""}" (${workspace?.path || ""})]\n<tool_result name="list_dir">\n${String(initialListing).slice(0, 4500)}\n</tool_result>\nИспользуй только доступные инструменты. Список относится к локальной папке, а не к GitHub.`;
      } catch (err) {
        // не блокируем ход при ошибке чтения корня, но отмену пробрасываем
        if (err?.name === "AbortError") throw err;
      }
    }

    const searchInfo = await prepareAgentWebSearch({
      settings,
      messages,
      webSearch: Boolean(webSearch),
      signal,
    });
    if (searchInfo.contextText) {
      systemPrompt = `${systemPrompt}\n\n${searchInfo.contextText}`;
    }
    if (typeof onDelta === "function") onDelta("");

    let heartbeatTimer = null;
    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    if (typeof onDelta === "function") {
      heartbeatTimer = setInterval(() => {
        if (!signal?.aborted) onDelta("");
      }, 5000);
    }

    try {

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
        const pendingImages = [];
        for (const xc of limitedXml) {
          const resultStr = await executeTool(xc.name, xc.args, steps, signal, { isExtended, pendingImages });
          attachLiveSteps(steps, activeAgentMsgId);
          results.push(`<tool_result name="${xc.name}">\n${truncateToolResult(resultStr)}\n</tool_result>`);
        }
        apiMessages.push({
          role: "user", content: results.join("\n\n"),
          attachments: pendingImages.slice(0, 2).map((img) => ({ kind: "image", name: img.label, dataUrl: img.dataUrl })),
        });
        continue;
      }

      const cleanedAnswer = stripToolCallMarkup(assistantContent);
      if (!cleanedAnswer && (hadRealToolCall || assistantContent.trim() !== "") && round < maxRounds - 1) {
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

    if (agentMode === "plan" && activeAgentMsgId && finalAnswer) {
      planMsgIds.add(activeAgentMsgId);
      setTimeout(() => reattachStoredSteps(), 60);
      setTimeout(() => reattachStoredSteps(), 180);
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
    } finally {
      stopHeartbeat();
    }
  }

  const V2_WEB_TOKEN_RE = /^qweb_\d+\.\d{9,12}\.\d{1,6}\.[A-Za-z0-9_-]{24,64}$/;

  function isUserRegistered(settingsOverride = null) {
    if (String(window?.Telegram?.WebApp?.initData || "").trim()) return true;
    const overrideToken = String(settingsOverride?.webAccessToken || "").trim();
    if (V2_WEB_TOKEN_RE.test(overrideToken)) return true;
    try {
      const saved = JSON.parse(localStorage.getItem("qchat_settings_v1") || "{}");
      const token = String(saved?.webAccessToken || "").trim();
      if (V2_WEB_TOKEN_RE.test(token)) return true;
    } catch {
      // ignore
    }
    return false;
  }

  function hasByokProviderConfigured(settingsOverride = null) {
    try {
      const s = settingsOverride || JSON.parse(localStorage.getItem("qchat_settings_v1") || "{}");
      const pid = String(s?.providerId || "qualby_builtin").trim();
      if (!pid || pid === "qualby_builtin" || pid.startsWith("tg:")) return false;
      if (String(s?.apiKey || "").trim()) return true;
      if (String(s?.keysByProvider?.[pid] || "").trim()) return true;
      try {
        const sessionKeys = JSON.parse(sessionStorage.getItem("qchat_session_key_v1") || "{}");
        if (String(sessionKeys?.[pid] || "").trim()) return true;
      } catch {
        // ignore
      }
      const baseUrl = String(s?.baseUrl || "").trim();
      const isLocalFn = window.QChatProviders?.isLocalEndpoint;
      if (pid === "ollama" || (baseUrl && typeof isLocalFn === "function" && isLocalFn(baseUrl))) {
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function canUseDesktopAgent(settingsOverride = null) {
    return isUserRegistered(settingsOverride) || hasByokProviderConfigured(settingsOverride);
  }

  function openSettingsTabById(tabId) {
    const settingsBtn = document.getElementById("settingsBtn");
    if (settingsBtn) settingsBtn.click();
    const modal = document.getElementById("settingsModal");
    const targetBtn = modal?.querySelector(`.m3-seg-tab[data-tab="${tabId}"]`);
    if (targetBtn) {
      targetBtn.click();
      return;
    }
    if (modal) {
      modal.classList.add("active");
      modal.setAttribute("aria-hidden", "false");
    }
  }

  function openSettingsTariffTab() {
    openSettingsTabById("tariff");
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
    h.textContent = "Подключи ключ или аккаунт";

    const p = document.createElement("p");
    p.className = "modal-hint";
    p.style.margin = "0";
    p.textContent =
      "Режим агента работает со своим API-ключом (OpenAI, OpenRouter, Gemini, Claude, DeepSeek, Ollama) даже без регистрации, либо после привязки Telegram-аккаунта.";

    const actions = document.createElement("div");
    actions.className = "agent-confirm-actions";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-secondary";
    closeBtn.textContent = "Позже";

    const byokBtn = document.createElement("button");
    byokBtn.type = "button";
    byokBtn.className = "btn-secondary";
    byokBtn.textContent = "Добавить ключ";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "save-btn";
    openBtn.textContent = "Привязать Telegram";

    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    };

    closeBtn.addEventListener("click", close);
    byokBtn.addEventListener("click", () => {
      close();
      openSettingsTabById("connection");
    });
    openBtn.addEventListener("click", () => {
      close();
      openSettingsTariffTab();
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", onKey);

    actions.append(closeBtn, byokBtn, openBtn);
    card.append(h, p, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    byokBtn.focus();
  }

  function isInternalUtilityChatCall(params) {
    if (params?.skipDesktopAgent) return true;
    if (
      params?.settings?.stream === false &&
      /сжимаешь историю диалога/i.test(String(params?.settings?.systemPrompt || ""))
    ) {
      return true;
    }
    return false;
  }

  function hookSendChat() {
    if (!window.QChatProviders?.sendChat) return;
    const origSendChat = window.QChatProviders.sendChat;
    window.QChatProviders.sendChat = async function (params) {
      const expandedMessages = expandSkillTokensInMessages(params?.messages);
      const effectiveParams =
        expandedMessages === params?.messages ? params : { ...params, messages: expandedMessages };
      syncSkillTokenBackdrop(document.getElementById("promptInput"));
      if (isInternalUtilityChatCall(effectiveParams) || !isAgentActive()) {
        return origSendChat(effectiveParams);
      }
      if (!canUseDesktopAgent(effectiveParams?.settings)) {
        promptRequireRegistration();
        throw new Error(
          "Чтобы запустить агента, добавь свой API-ключ в «Настройки → Подключение» или привяжи Telegram-аккаунт в «Настройки → Тариф»."
        );
      }
      const preset = window.QChatProviders.getPreset(effectiveParams.settings.providerId);
      const localAbort = new AbortController();
      activeAgentAbortController = localAbort;
      const onOuterAbort = () => localAbort.abort();
      if (effectiveParams.signal) {
        if (effectiveParams.signal.aborted) localAbort.abort();
        else effectiveParams.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      if (androidBridge) {
        try {
          androidBridge.startAgentService(
            workspace ? `Папка: ${workspace.name}` : hasActiveGitHubRepo() ? `GitHub: ${githubStatus.activeRepo}` : "Выполняет задачу…"
          );
        } catch {
          // ignore
        }
      }
      try {
        const nextParams = { ...effectiveParams, signal: localAbort.signal };
        if (preset.type === "anthropic") {
          return await runAnthropicAgentLoop({ ...nextParams, origSendChat });
        }
        return await runOpenAIAgentLoop(nextParams);
      } finally {
        if (effectiveParams.signal) effectiveParams.signal.removeEventListener("abort", onOuterAbort);
        if (activeAgentAbortController === localAbort) {
          activeAgentAbortController = null;
          const todo = todosByMsgId.get(activeAgentMsgId);
          if (todo?.running) {
            todosByMsgId.set(activeAgentMsgId, { ...todo, running: false });
            reattachStoredSteps();
          }
        }
        if (androidBridge) {
          try {
            androidBridge.stopAgentService();
          } catch {
            // ignore
          }
        }
      }
    };
  }

  async function refreshMcpSnapshot(connect = false) {
    try {
      const snap = await invoke(connect ? "mcp_connect_all" : "mcp_get_snapshot");
      if (snap && Array.isArray(snap.servers)) {
        mcpSnapshot = snap;
        rebuildMcpToolMap();
        updateDesktopUI();
        if (settingsSkillsPane && !settingsSkillsPane.hidden) {
          renderSettingsSkillsTab();
        }
      }
    } catch (err) {
      showAgentError(err);
    }
  }

  async function selectWorkspacePath(path) {
    if (!canUseDesktopAgent()) {
      promptRequireRegistration();
      return;
    }
    applyWorkspace(await invoke("set_workspace_root", { path }));
  }

  function applyWorkspace(info) {
    workspace = info;
    if (info && loadAgentPrefs().rememberWorkspace) localStorage.setItem(STORAGE_WORKSPACE, JSON.stringify(info));
    else localStorage.removeItem(STORAGE_WORKSPACE);
    updateDesktopUI();
    if (settingsSkillsPane && !settingsSkillsPane.hidden) renderSettingsSkillsTab();
  }

  async function selectGithubRepo(fullName, branch) {
    const status = await invoke("github_select_repo", { fullName, branch });
    if (status.activeRepo !== githubStatus.activeRepo) githubBranches = [];
    githubStatus = status;
    updateDesktopUI();
    if (settingsSkillsPane && !settingsSkillsPane.hidden) renderSettingsSkillsTab();
  }

  function updateDesktopUI() {
    const composerBox = document.getElementById("composerBox");
    const promptInput = document.getElementById("promptInput");
    if (promptInput && !defaultPromptPlaceholder) {
      defaultPromptPlaceholder = promptInput.getAttribute("placeholder") || "Спроси что угодно…";
    }
    if (!folderChip || !trustBtn) return;

    const connectedMcp = (mcpSnapshot?.servers || []).filter(canUseMcpServer);
    const mcpActive = connectedMcp.length > 0;
    const ghActive = hasActiveGitHubRepo();
    const active = Boolean(workspace) || mcpActive || ghActive;

    if (mcpChip) {
      if (mcpActive) {
        mcpChip.hidden = false;
        mcpChip.dataset.active = "true";
        mcpChip.setAttribute("aria-label", `MCP: ${connectedMcp.length}`);
        const labelEl = mcpChip.querySelector(".desktop-mcp-chip-label");
        if (labelEl) {
          labelEl.textContent =
            connectedMcp.length === 1
              ? `MCP · ${connectedMcp[0].name}`
              : `MCP · ${connectedMcp.length}`;
        }
        mcpChip.title = connectedMcp
          .map((s) => `${s.name} · инструментов: ${s.toolCount}`)
          .join("\n");
      } else {
        mcpChip.hidden = true;
        mcpChip.dataset.active = "false";
      }
    }

    // Show GitHub icon instead of Folder icon in the compact row when a repo is selected
    if (ghActive) {
      folderChip.hidden = true;
      folderChip.dataset.active = "false";
    } else {
      folderChip.hidden = false;
      if (workspace) {
        folderChip.dataset.active = "true";
        folderChipName.textContent = workspace.name;
        folderChip.title = `Папка: ${workspace.path} — нажми, чтобы сменить`;
        folderChip.querySelector(".desktop-folder-chip-btn")?.setAttribute("aria-label", `Папка: ${workspace.name}`);
      } else {
        folderChip.dataset.active = "false";
        folderChipName.textContent = "";
        folderChip.title = "Выбрать рабочую папку";
        folderChip.querySelector(".desktop-folder-chip-btn")?.setAttribute("aria-label", "Выбрать рабочую папку");
      }
    }

    if (emptyFolderBtn) {
      emptyFolderBtn.hidden = Boolean(workspace?.path || ghActive);
    }

    if (!active) {
      if (githubChip) {
        githubChip.hidden = true;
        githubChip.dataset.active = "false";
      }
      if (folderMenuClearBtn) folderMenuClearBtn.hidden = true;
      if (githubMenuRow) githubMenuRow.hidden = true;
      trustBtn.hidden = true;
      if (modeSegWrap) modeSegWrap.hidden = true;
      if (planModeBadge) planModeBadge.hidden = true;
      if (rulesBtn) rulesBtn.hidden = true;
      if (rulesMenuBtn) rulesMenuBtn.hidden = true;
      if (skillsBtn) skillsBtn.hidden = true;
      if (skillsMenuBtn) skillsMenuBtn.hidden = true;
      if (modeMenuRow) modeMenuRow.hidden = true;
      if (menuAgentDivider) menuAgentDivider.hidden = true;
      if (trustPopover) trustPopover.hidden = true;
      if (skillsPopover) skillsPopover.hidden = true;
      if (composerBox) composerBox.classList.remove("is-agent-mode");
      document.getElementById("composerMetaRow")?.classList.remove("is-agent-mode");
      if (promptInput && defaultPromptPlaceholder) {
        promptInput.setAttribute("placeholder", defaultPromptPlaceholder);
      }
      return;
    }

    if (workspace) {
      if (folderMenuClearBtn) folderMenuClearBtn.hidden = false;
      if (rulesBtn) rulesBtn.hidden = false;
      if (rulesMenuBtn) rulesMenuBtn.hidden = false;
      if (skillsBtn) skillsBtn.hidden = false;
      if (skillsMenuBtn) skillsMenuBtn.hidden = false;
    } else {
      if (folderMenuClearBtn) folderMenuClearBtn.hidden = true;
      if (rulesBtn) rulesBtn.hidden = true;
      if (rulesMenuBtn) rulesMenuBtn.hidden = true;
      if (skillsBtn) skillsBtn.hidden = true;
      if (skillsMenuBtn) skillsMenuBtn.hidden = true;
      if (skillsPopover) skillsPopover.hidden = true;
    }

    if (githubChip) {
      if (ghActive) {
        const shortRepo = String(githubStatus.activeRepo || "").split("/").pop() || githubStatus.activeRepo;
        githubChip.hidden = false;
        githubChip.dataset.active = "true";
        if (githubChipName) githubChipName.textContent = shortRepo;
        githubChip.title = `GitHub: ${githubStatus.activeRepo}`;
        githubChip.querySelector(".desktop-folder-chip-btn")?.setAttribute("aria-label", `GitHub: ${shortRepo}`);
      } else {
        githubChip.hidden = true;
        githubChip.dataset.active = "false";
      }
    }
    if (githubMenuRow) {
      if (ghActive) {
        const shortRepo = String(githubStatus.activeRepo || "").split("/").pop() || githubStatus.activeRepo;
        githubMenuRow.hidden = false;
        if (githubMenuLabel) githubMenuLabel.textContent = `GitHub · ${shortRepo}`;
      } else {
        githubMenuRow.hidden = true;
      }
    }

    if (menuAgentDivider) {
      menuAgentDivider.hidden = false;
    }
    if (modeMenuRow) {
      modeMenuRow.hidden = false;
      if (modeMenuActBtn) {
        modeMenuActBtn.classList.toggle("is-active", agentMode === "act");
        modeMenuActBtn.setAttribute("aria-pressed", String(agentMode === "act"));
      }
      if (modeMenuPlanBtn) {
        modeMenuPlanBtn.classList.toggle("is-active", agentMode === "plan");
        modeMenuPlanBtn.setAttribute("aria-pressed", String(agentMode === "plan"));
      }
    }

    if (modeSegWrap) {
      modeSegWrap.hidden = false;
      if (modeActBtn) {
        modeActBtn.classList.toggle("is-active", agentMode === "act");
        modeActBtn.setAttribute("aria-pressed", String(agentMode === "act"));
      }
      if (modePlanBtn) {
        modePlanBtn.classList.toggle("is-active", agentMode === "plan");
        modePlanBtn.setAttribute("aria-pressed", String(agentMode === "plan"));
      }
    }
    if (planModeBadge) {
      planModeBadge.hidden = agentMode !== "plan";
    }

    trustBtn.hidden = false;
    const mode = TRUST_MODES.find((m) => m.id === trustMode) || TRUST_MODES[0];
    trustBtn.innerHTML = `${getTrustIconSvg(mode.id)}<span>${escHtml(mode.label)}</span>`;
    trustBtn.dataset.mode = mode.id;
    trustBtn.title = `Разрешения: ${mode.label} — нажми, чтобы сменить`;
    trustBtn.setAttribute("aria-label", `Разрешения: ${mode.label}`);

    if (composerBox) composerBox.classList.add("is-agent-mode");
    document.getElementById("composerMetaRow")?.classList.add("is-agent-mode");
    if (promptInput) {
      const compactPlaceholder = isAndroidPlatform() || window.innerWidth <= 640;
      const shortWs =
        workspace?.name && workspace.name.length > 14
          ? `${workspace.name.slice(0, 13)}…`
          : workspace?.name || "";
      promptInput.setAttribute(
        "placeholder",
        workspace
          ? compactPlaceholder
            ? `Задача в «${shortWs}»…`
            : `Что сделать с файлами в «${workspace.name}»?`
          : ghActive
          ? compactPlaceholder
            ? "Задача для GitHub…"
            : `Что сделать в репозитории ${githubStatus.activeRepo}?`
          : compactPlaceholder
          ? "Задача для MCP…"
          : `Дай задачу для ${connectedMcp.map((s) => s.name).join(", ")}…`
      );
    }
  }

  async function setTrustModeValue(nextMode) {
    if (!TRUST_MODES.some((m) => m.id === nextMode)) return;
    await syncTrustModeToRust(nextMode);
    trustMode = nextMode;
    localStorage.setItem(STORAGE_TRUST, trustMode);
    updateDesktopUI();
    if (settingsSkillsPane && !settingsSkillsPane.hidden) {
      renderSettingsSkillsTab();
    }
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
      onBusyClick(btn, async () => {
        await setTrustModeValue(mode.id);
        trustPopover.hidden = true;
      });
      trustPopover.appendChild(btn);
    }
    const note = document.createElement("div");
    note.className = "desktop-trust-note";
    note.textContent =
      "Скрипты и команды запускаются с правами твоей учётной записи внутри выбранной папки.";
    if (agentCapabilities.terminal || agentCapabilities.scripts) trustPopover.appendChild(note);
    trustPopover.hidden = false;
    const rect = trustBtn.getBoundingClientRect();
    const popW = trustPopover.offsetWidth || 240;
    const popH = trustPopover.offsetHeight || 180;
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
    const spaceBelow = window.innerHeight - rect.bottom - 14;
    const top = spaceBelow >= popH ? rect.bottom + 8 : Math.max(10, rect.top - popH - 8);
    trustPopover.style.left = `${Math.round(left)}px`;
    trustPopover.style.top = `${Math.round(top)}px`;
  }

  function loadSkillPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_SKILL_PREFS) || "{}");
      return {
        autoRun: raw?.autoRun === true,
        disabledBuiltins: Array.isArray(raw?.disabledBuiltins)
          ? raw.disabledBuiltins.filter((x) => typeof x === "string")
          : [],
      };
    } catch {
      return { autoRun: false, disabledBuiltins: [] };
    }
  }

  function saveSkillPrefs(prefs) {
    try {
      localStorage.setItem(
        STORAGE_SKILL_PREFS,
        JSON.stringify({
          autoRun: Boolean(prefs.autoRun),
          disabledBuiltins: Array.isArray(prefs.disabledBuiltins) ? prefs.disabledBuiltins : [],
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  function loadCustomSkills() {
    try {
      let raw = localStorage.getItem(STORAGE_SKILLS);
      if (!raw) {
        const legacy = localStorage.getItem(STORAGE_LEGACY_RECIPES);
        if (legacy) {
          raw = legacy;
          localStorage.setItem(STORAGE_SKILLS, legacy);
        }
      }
      const parsed = JSON.parse(raw || "[]");
      return Array.isArray(parsed)
        ? parsed
            .filter((s) => s && typeof s.title === "string" && typeof s.prompt === "string")
            .map((s) => ({
              id: String(s.id || `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
              title: s.title.trim(),
              tag: typeof s.tag === "string" ? s.tag.trim() : "",
              prompt: s.prompt.trim(),
              fillOnly: Boolean(s.fillOnly),
            }))
            .filter((s) => s.title && s.prompt)
        : [];
    } catch {
      return [];
    }
  }

  function saveCustomSkills(list) {
    try {
      localStorage.setItem(STORAGE_SKILLS, JSON.stringify(list.slice(0, 40)));
    } catch {
      // ignore storage quota errors
    }
  }

  function getAllAvailableSkills() {
    const prefs = loadSkillPrefs();
    const disabledSet = new Set(prefs.disabledBuiltins);
    const custom = loadCustomSkills();
    const enabledBuiltins = BUILTIN_SKILLS.filter((s) => !disabledSet.has(s.id));
    return [...custom, ...enabledBuiltins];
  }

  function getSkillTokenText(skill) {
    const title = String(skill?.title || "").trim();
    return title ? `/${title}` : "";
  }

  function findSkillTokenRanges(text, skillsList = null) {
    const src = String(text || "");
    if (!src || !src.includes("/")) return [];
    const skills = (skillsList || getAllAvailableSkills())
      .map((skill) => ({ skill, token: getSkillTokenText(skill) }))
      .filter((item) => item.token.length > 1)
      .sort((a, b) => b.token.length - a.token.length);
    if (skills.length === 0) return [];

    const ranges = [];
    let i = 0;
    while (i < src.length) {
      if (src[i] === "/" && (i === 0 || /\s/.test(src[i - 1]))) {
        let matched = null;
        for (const candidate of skills) {
          const end = i + candidate.token.length;
          if (src.slice(i, end).toLowerCase() === candidate.token.toLowerCase()) {
            const nextCh = src[end];
            if (nextCh === undefined || /[\s.,!?;:)\]}]/.test(nextCh)) {
              matched = {
                start: i,
                end,
                token: src.slice(i, end),
                skill: candidate.skill,
              };
              break;
            }
          }
        }
        if (matched) {
          ranges.push(matched);
          i = matched.end;
          continue;
        }
      }
      i += 1;
    }
    return ranges;
  }

  function expandSkillTokensInText(text, skillsList = null) {
    const src = String(text || "");
    const ranges = findSkillTokenRanges(src, skillsList);
    if (ranges.length === 0) return src;
    let out = "";
    let cursor = 0;
    for (const r of ranges) {
      out += src.slice(cursor, r.start);
      const prompt = String(r.skill?.prompt || "").trim();
      out += prompt || r.token;
      cursor = r.end;
    }
    out += src.slice(cursor);
    return out.trim();
  }

  function expandSkillTokensInMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return messages;
    const msg = messages[lastUserIdx];
    if (typeof msg?.content === "string") {
      const expanded = expandSkillTokensInText(msg.content);
      if (expanded === msg.content) return messages;
      const copy = messages.slice();
      copy[lastUserIdx] = { ...msg, content: expanded };
      return copy;
    }
    if (Array.isArray(msg?.content)) {
      let changed = false;
      const nextParts = msg.content.map((part) => {
        if (part && part.type === "text" && typeof part.text === "string") {
          const expanded = expandSkillTokensInText(part.text);
          if (expanded !== part.text) {
            changed = true;
            return { ...part, text: expanded };
          }
        }
        return part;
      });
      if (!changed) return messages;
      const copy = messages.slice();
      copy[lastUserIdx] = { ...msg, content: nextParts };
      return copy;
    }
    return messages;
  }

  let promptTokenBackdrop = null;

  function syncSkillTokenBackdrop(promptInput) {
    if (!promptInput || !promptTokenBackdrop) return;
    const val = String(promptInput.value || "");
    const ranges = findSkillTokenRanges(val);
    const wrap = promptInput.parentElement;
    if (wrap && wrap.classList.contains("prompt-input-wrap")) {
      wrap.classList.toggle("has-skill-tokens", ranges.length > 0);
    }
    if (ranges.length === 0) {
      promptTokenBackdrop.innerHTML = "";
      promptTokenBackdrop.scrollTop = promptInput.scrollTop;
      return;
    }
    let html = "";
    let cursor = 0;
    for (const r of ranges) {
      html += escHtml(val.slice(cursor, r.start));
      html += `<mark class="prompt-skill-token">${escHtml(val.slice(r.start, r.end))}</mark>`;
      cursor = r.end;
    }
    html += escHtml(val.slice(cursor));
    if (val.endsWith("\n")) html += "\n";
    promptTokenBackdrop.innerHTML = html;
    promptTokenBackdrop.scrollTop = promptInput.scrollTop;
  }

  function insertSkillToken(skill, replaceStart = -1, replaceEnd = -1) {
    const input = document.getElementById("promptInput");
    if (!input || !skill) return;
    const token = getSkillTokenText(skill);
    if (!token) return;
    const val = String(input.value || "");
    const start = replaceStart >= 0 ? replaceStart : input.selectionStart ?? val.length;
    const end = replaceEnd >= 0 ? replaceEnd : input.selectionEnd ?? start;
    const before = val.slice(0, start);
    const after = val.slice(end);
    const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const needTrailingSpace = after.length === 0 || !/^\s/.test(after);
    const inserted = `${needLeadingSpace ? " " : ""}${token}${needTrailingSpace ? " " : ""}`;
    input.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    try {
      input.setSelectionRange(nextPos, nextPos);
    } catch {
      // ignore selection range errors
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    syncSkillTokenBackdrop(input);
    input.focus();
  }

  function runSkill(skill, insertRawPrompt = false) {
    if (skillsPopover) skillsPopover.hidden = true;
    const input = document.getElementById("promptInput");
    if (!input || !skill) return;
    if (insertRawPrompt) {
      input.value = skill.prompt;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      syncSkillTokenBackdrop(input);
      if (!isTouchDevice()) {
        input.focus();
        try {
          input.setSelectionRange(input.value.length, input.value.length);
        } catch {
          // ignore selection range errors
        }
      }
      return;
    }
    insertSkillToken(skill);
  }

  function openSettingsSkillsTab(section = "connections") {
    agentSettingsSection = section;
    if (skillsPopover) skillsPopover.hidden = true;
    const settingsBtn = document.getElementById("settingsBtn");
    const modal = document.getElementById("settingsModal");
    const isClosed =
      modal && (modal.getAttribute("aria-hidden") === "true" || !modal.classList.contains("active"));
    if (isClosed && settingsBtn) {
      settingsBtn.click();
    }
    requestAnimationFrame(() => {
      if (settingsSkillsTabBtn) settingsSkillsTabBtn.click();
    });
  }

  function openSkillsPopover(showAddForm = false) {
    if (!skillsPopover || !skillsBtn) return;
    skillsPopover.innerHTML = "";
    const listWrap = document.createElement("div");
    listWrap.className = "desktop-skills-list";
    const prefs = loadSkillPrefs();
    const disabledSet = new Set(prefs.disabledBuiltins);

    const renderGroup = (heading, items, removable) => {
      if (items.length === 0) return;
      const sec = document.createElement("div");
      sec.className = "desktop-skills-section";
      sec.textContent = heading;
      listWrap.appendChild(sec);

      for (const item of items) {
        const row = document.createElement("div");
        row.className = "desktop-skill-row";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "desktop-skill-item";
        btn.innerHTML =
          `<span class="desktop-skill-head">` +
          `<span class="desktop-skill-title">${escHtml(item.title)}</span>` +
          (item.tag ? `<span class="desktop-skill-tag">${escHtml(item.tag)}</span>` : "") +
          `</span>` +
          `<span class="desktop-skill-desc">${escHtml(item.prompt)}</span>`;
        btn.addEventListener("click", () => runSkill(item, false));
        row.appendChild(btn);

        const fillBtn = document.createElement("button");
        fillBtn.type = "button";
        fillBtn.className = "desktop-skill-fill";
        fillBtn.title = "Вставить в поле ввода (без отправки)";
        fillBtn.setAttribute("aria-label", `Вставить навык ${item.title} в поле ввода`);
        fillBtn.innerHTML =
          `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
          `<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
        fillBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          runSkill(item, true);
        });
        row.appendChild(fillBtn);

        if (removable) {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "desktop-skill-del";
          del.title = "Удалить навык";
          del.setAttribute("aria-label", `Удалить навык ${item.title}`);
          del.textContent = "×";
          del.addEventListener("click", (e) => {
            e.stopPropagation();
            const next = loadCustomSkills().filter((s) => s.id !== item.id);
            saveCustomSkills(next);
            openSkillsPopover(false);
          });
          row.appendChild(del);
        }
        listWrap.appendChild(row);
      }
    };

    const custom = loadCustomSkills();
    const enabledBuiltins = BUILTIN_SKILLS.filter((s) => !disabledSet.has(s.id));
    renderGroup("Мои навыки", custom, true);
    renderGroup("Встроенные навыки", enabledBuiltins, false);
    skillsPopover.appendChild(listWrap);

    if (showAddForm) {
      const form = document.createElement("div");
      form.className = "desktop-skill-add-form";

      const titleInput = document.createElement("input");
      titleInput.type = "text";
      titleInput.className = "desktop-skill-input";
      titleInput.placeholder = "Название (например, Разбор счетов)";
      titleInput.maxLength = 60;

      const promptArea = document.createElement("textarea");
      promptArea.className = "desktop-skill-textarea";
      promptArea.placeholder = "Инструкция для агента…";
      const currentDraft = String(document.getElementById("promptInput")?.value || "").trim();
      if (currentDraft) promptArea.value = currentDraft;

      const formActions = document.createElement("div");
      formActions.className = "desktop-skill-form-actions";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn-secondary";
      cancelBtn.textContent = "Отмена";
      cancelBtn.addEventListener("click", () => openSkillsPopover(false));

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "save-btn";
      saveBtn.textContent = "Сохранить";
      saveBtn.addEventListener("click", () => {
        const title = titleInput.value.trim();
        const prompt = promptArea.value.trim();
        if (!title || !prompt) return;
        const next = [
          { id: `u_${Date.now()}`, title, tag: "", prompt, fillOnly: false },
          ...loadCustomSkills(),
        ];
        saveCustomSkills(next);
        openSkillsPopover(false);
      });

      formActions.append(cancelBtn, saveBtn);
      form.append(titleInput, promptArea, formActions);
      listWrap.appendChild(form);
      setTimeout(() => focusInputDesktopOnly(titleInput), 0);
    } else {
      const footer = document.createElement("div");
      footer.className = "desktop-skills-footer";

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "desktop-skills-footer-btn";
      addBtn.textContent = "+ Создать навык";
      addBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openSkillsPopover(true);
      });

      const manageBtn = document.createElement("button");
      manageBtn.type = "button";
      manageBtn.className = "desktop-skills-footer-btn";
      manageBtn.textContent = "Настроить…";
      manageBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openSettingsSkillsTab("skills");
      });

      footer.append(addBtn, manageBtn);
      skillsPopover.appendChild(footer);
    }

    skillsPopover.hidden = false;
    const rawRect = skillsBtn.getBoundingClientRect();
    const fallbackAnchor = document.getElementById("mobileToolsBtn");
    const rect = rawRect.width > 0 ? rawRect : fallbackAnchor ? fallbackAnchor.getBoundingClientRect() : rawRect;
    const popW = skillsPopover.offsetWidth || 316;
    const popH = skillsPopover.offsetHeight || 280;
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
    const spaceAbove = rect.top - 14;
    const top = spaceAbove >= popH ? rect.top - popH - 8 : Math.max(10, rect.bottom + 8);
    skillsPopover.style.left = `${Math.round(left)}px`;
    skillsPopover.style.top = `${Math.round(top)}px`;
  }

  function renderSettingsSkillsTab() {
    if (!settingsSkillsPane) return;
    settingsSkillsPane.innerHTML = "";
    const header = document.createElement("div");
    header.className = "desktop-settings-head agent-settings-header";
    const stateLabel = document.createElement("span");
    stateLabel.className = "agent-connection-state";
    stateLabel.classList.toggle("is-active", isAgentActive());
    stateLabel.textContent = isAgentActive() ? (agentMode === "plan" ? "План · только чтение" : "Агент активен") : "Нет подключений";
    const version = document.createElement("span");
    version.className = "agent-version";
    version.textContent = agentCapabilities.version ? `aezakami ${agentCapabilities.version}` : "aezakami";
    const updateBtn = document.createElement("button");
    updateBtn.type = "button";
    updateBtn.className = "desktop-mcp-mini-btn agent-update-btn";
    updateBtn.textContent = "Обновления";
    updateBtn.setAttribute("aria-label", "Проверить обновления");
    const versionWrap = document.createElement("span");
    versionWrap.className = "agent-version-wrap";
    versionWrap.append(version, updateBtn);
    header.append(stateLabel, versionWrap);

    const updateBanner = document.createElement("div");
    updateBanner.className = "agent-update-banner";
    const syncUpdateBanner = () => {
      updateBanner.innerHTML = "";
      updateBanner.classList.remove("is-available", "is-error");
      if (!appUpdateState) {
        updateBanner.hidden = true;
        return;
      }
      updateBanner.hidden = false;
      if (appUpdateState.kind === "available") updateBanner.classList.add("is-available");
      if (appUpdateState.kind === "error") updateBanner.classList.add("is-error");
      const msg = document.createElement("span");
      msg.className = "agent-update-text";
      msg.textContent = appUpdateState.text;
      updateBanner.appendChild(msg);
      if (appUpdateState.kind === "available" && appUpdateState.url) {
        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = "desktop-mcp-mini-btn agent-update-dl-btn";
        dlBtn.textContent = "Скачать";
        if (appUpdateState.assetName) dlBtn.title = appUpdateState.assetName;
        dlBtn.addEventListener("click", () => {
          const targetUrl = appUpdateState.url;
          if (androidBridge) androidBridge.openExternalUrl(targetUrl);
          else invoke("open_external_url", { url: targetUrl }).catch(showAgentError);
        });
        updateBanner.appendChild(dlBtn);
      }
    };
    syncUpdateBanner();

    onBusyClick(updateBtn, async () => {
      try {
        const res = await invoke("check_app_update");
        if (res && res.updateAvailable) {
          appUpdateState = {
            kind: "available",
            text: `Доступна версия ${res.latestVersion} (у тебя ${res.currentVersion}).`,
            url: res.downloadUrl || res.releaseUrl || "https://github.com/qualbyyy/aezakami/releases/latest",
            assetName: res.assetName || "",
          };
        } else {
          const cur = res?.latestVersion || res?.currentVersion || agentCapabilities.version || "";
          appUpdateState = {
            kind: "latest",
            text: cur ? `Установлена последняя версия ${cur}.` : "Установлена последняя версия.",
          };
        }
      } catch (err) {
        appUpdateState = {
          kind: "error",
          text: String(err || "Не удалось проверить обновления."),
        };
      }
      syncUpdateBanner();
    });

    const nav = document.createElement("div");
    nav.className = "m3-segmented-tabs agent-settings-nav";
    nav.setAttribute("role", "group");
    nav.setAttribute("aria-label", "Разделы агента");
    settingsSkillsPane.append(header, updateBanner, nav);
    const sections = {};
    const selectSection = (id) => {
      agentSettingsSection = id;
      for (const [key, section] of Object.entries(sections)) {
        section.panel.hidden = key !== id;
        section.button.classList.toggle("active", key === id);
        section.button.setAttribute("aria-pressed", String(key === id));
      }
    };
    for (const [id, label] of [["connections", "Подключения"], ["rules", "Правила"], ["skills", "Навыки"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "m3-seg-tab";
      button.textContent = label;
      button.addEventListener("click", () => selectSection(id));
      const panel = document.createElement("div");
      panel.className = "agent-settings-panel";
      sections[id] = { button, panel };
      nav.appendChild(button);
      settingsSkillsPane.appendChild(panel);
    }
    selectSection(agentSettingsSection);
    const prefs = loadSkillPrefs();
    const agentPrefs = loadAgentPrefs();
    const disabledSet = new Set(prefs.disabledBuiltins);
    const custom = loadCustomSkills();

    // 0. Quick workspace selection (pick custom, home, or root folder)
    const secWs = document.createElement("div");
    secWs.className = "desktop-settings-group";
    const wsTitle = document.createElement("h4");
    wsTitle.className = "desktop-settings-group-title";
    wsTitle.textContent = workspace ? "Рабочая папка" : "Папка не выбрана";
    const wsRow = document.createElement("div");
    wsRow.className = "desktop-quick-ws-row";

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "desktop-quick-ws-btn";
    pickBtn.textContent = workspace ? "Сменить папку" : "Выбрать папку";
    onBusyClick(pickBtn, pickFolder);
    wsRow.appendChild(pickBtn);

    for (const qws of quickWorkspaces) {
      const qBtn = document.createElement("button");
      qBtn.type = "button";
      qBtn.className = `desktop-quick-ws-btn${workspace?.path === qws.path ? " active" : ""}`;
      qBtn.textContent = qws.label;
      qBtn.title = qws.path;
      onBusyClick(qBtn, () => selectWorkspacePath(qws.path));
      wsRow.appendChild(qBtn);
    }

    if (workspace) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "desktop-quick-ws-btn";
      clearBtn.textContent = "Отключить";
      onBusyClick(clearBtn, clearFolder);
      wsRow.appendChild(clearBtn);
    }
    secWs.appendChild(wsTitle);
    if (workspace) {
      const curPath = document.createElement("p");
      curPath.className = "desktop-settings-trust-desc";
      curPath.textContent = workspace.path;
      secWs.appendChild(curPath);
    }
    secWs.appendChild(wsRow);
    if (agentCapabilities.files) sections.connections.panel.appendChild(secWs);

    // 0b. Cloud GitHub section (works identically on Desktop & Android)
    const secGh = document.createElement("div");
    secGh.className = "desktop-settings-group desktop-gh-group";
    const ghHead = document.createElement("div");
    ghHead.className = "desktop-settings-group-head";
    const ghTitle = document.createElement("h4");
    ghTitle.className = "desktop-settings-group-title";
    ghTitle.textContent = githubStatus.connected
      ? `GitHub · @${githubStatus.login}`
      : "GitHub не подключён";
    ghHead.appendChild(ghTitle);

    if (githubStatus.connected) {
      const ghActions = document.createElement("div");
      ghActions.className = "desktop-mcp-actions-row";
      const refreshReposBtn = document.createElement("button");
      refreshReposBtn.type = "button";
      refreshReposBtn.className = "desktop-mcp-mini-btn";
      refreshReposBtn.textContent = "Обновить";
      onBusyClick(refreshReposBtn, async () => {
        const status = githubStatus;
        const [repos, branches] = await Promise.all([
          invoke("github_list_repos", { query: null, page: 1 }),
          status.activeRepo ? invoke("github_list_branches", { repo: status.activeRepo }) : [],
        ]);
        if (githubStatus !== status) return;
        githubRepos = repos;
        githubBranches = branches;
        renderRepoList();
        renderBranches();
      });
      const logoutGhBtn = document.createElement("button");
      logoutGhBtn.type = "button";
      logoutGhBtn.className = "desktop-mcp-mini-btn";
      logoutGhBtn.textContent = "Выйти";
      onBusyClick(logoutGhBtn, async () => {
        stopGithubDevicePolling();
        githubStatus = await invoke("github_disconnect");
        githubRepoSearch = "";
        githubRepos = [];
        githubBranches = [];
        updateDesktopUI();
        renderSettingsSkillsTab();
      });
      ghActions.append(refreshReposBtn, logoutGhBtn);
      ghHead.appendChild(ghActions);
      secGh.appendChild(ghHead);

      if (githubStatus.activeRepo) {
        const activeInfo = document.createElement("div");
        activeInfo.className = "desktop-gh-active-card";
        const activeText = document.createElement("div");
        activeText.className = "desktop-gh-active-text";
        activeText.textContent = `${githubStatus.activeRepo}${githubStatus.activeBranch ? ` · ${githubStatus.activeBranch}` : ""}`;
        const clearRepoBtn = document.createElement("button");
        clearRepoBtn.type = "button";
        clearRepoBtn.className = "desktop-mcp-mini-btn";
        clearRepoBtn.textContent = "Отключить";
        onBusyClick(clearRepoBtn, () => selectGithubRepo("", null));
        activeInfo.append(activeText, clearRepoBtn);
        secGh.appendChild(activeInfo);
      }
      const brRow = document.createElement("div");
      brRow.className = "desktop-quick-ws-row agent-branches";
      const renderBranches = () => {
        brRow.replaceChildren();
        brRow.hidden = githubBranches.length < 2;
        for (const br of githubBranches) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `desktop-quick-ws-btn${githubStatus.activeBranch === br ? " active" : ""}`;
          btn.textContent = br;
          btn.setAttribute("aria-pressed", String(githubStatus.activeBranch === br));
          onBusyClick(btn, () => selectGithubRepo(githubStatus.activeRepo, br));
          brRow.appendChild(btn);
        }
      };
      renderBranches();
      secGh.appendChild(brRow);
      const status = githubStatus;
      if (status.activeRepo && !githubBranches.length) {
        invoke("github_list_branches", { repo: status.activeRepo }).then((branches) => {
          if (status !== githubStatus || !brRow.isConnected) return;
          githubBranches = branches;
          renderBranches();
        }).catch(showAgentError);
      }

      const searchIn = document.createElement("input");
      searchIn.type = "text";
      searchIn.className = "text-input";
      searchIn.placeholder = "Поиск по репозиториям";
      searchIn.value = githubRepoSearch;
      searchIn.addEventListener("input", () => {
        githubRepoSearch = searchIn.value;
        renderRepoList();
      });
      const repoList = document.createElement("div");
      repoList.className = "desktop-gh-repo-list";
      const renderRepoList = () => {
        repoList.innerHTML = "";
        const q = githubRepoSearch.trim().toLowerCase();
        const filtered = githubRepos.filter((r) => !q || String(r.fullName || "").toLowerCase().includes(q));
        if (githubRepos.length === 0) {
          const p = document.createElement("p");
          p.className = "desktop-settings-trust-desc";
          p.textContent = 'Нет доступных репозиториев. Проверь права и нажми "Обновить".';
          repoList.appendChild(p);
          return;
        }
        if (filtered.length === 0) {
          const p = document.createElement("p");
          p.className = "desktop-settings-trust-desc";
          p.textContent = "Ничего не найдено.";
          repoList.appendChild(p);
          return;
        }
        for (const r of filtered) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = `desktop-gh-repo-item${githubStatus.activeRepo === r.fullName ? " active" : ""}`;
          const nameEl = document.createElement("span");
          nameEl.className = "desktop-gh-repo-name";
          nameEl.textContent = r.fullName;
          const metaEl = document.createElement("span");
          metaEl.className = "desktop-gh-repo-meta";
          metaEl.textContent = `${r.private ? "Приватный" : "Публичный"} · ${r.defaultBranch}`;
          item.append(nameEl, metaEl);
          onBusyClick(item, () => selectGithubRepo(r.fullName, r.defaultBranch));
          repoList.appendChild(item);
        }
      };
      renderRepoList();
      secGh.append(searchIn, repoList);
      if (githubRepos.length === 0) {
        repoList.textContent = "Загружаю репозитории…";
        invoke("github_list_repos", { query: null, page: 1 }).then((list) => {
          if (githubStatus !== status || !repoList.isConnected) return;
          githubRepos = list;
          renderRepoList();
        }).catch((err) => {
          renderRepoList();
          showAgentError(err);
        });
      }
    } else {
      secGh.appendChild(ghHead);
      const ghDesc = document.createElement("p");
      ghDesc.className = "desktop-settings-trust-desc";
      ghDesc.textContent = "Подключи аккаунт, чтобы работать с файлами, ветками и релизами.";
      const ghSeg = document.createElement("div");
      ghSeg.className = "m3-segmented-tabs";
      const tokTab = document.createElement("button");
      tokTab.type = "button";
      tokTab.className = `m3-seg-tab${githubAuthTab === "token" ? " active" : ""}`;
      tokTab.textContent = "По токену";
      const devTab = document.createElement("button");
      devTab.type = "button";
      devTab.className = `m3-seg-tab${githubAuthTab === "device" ? " active" : ""}`;
      devTab.textContent = "По коду";
      tokTab.addEventListener("click", () => {
        stopGithubDevicePolling();
        githubDeviceState = null;
        githubAuthTab = "token";
        renderSettingsSkillsTab();
      });
      devTab.addEventListener("click", () => { githubAuthTab = "device"; renderSettingsSkillsTab(); });
      ghSeg.append(tokTab, devTab);

      const errEl = document.createElement("div");
      errEl.className = "desktop-mcp-editor-error";
      errEl.hidden = true;

      secGh.append(ghDesc, ghSeg);

      if (githubAuthTab === "token") {
        const tokIn = document.createElement("input");
        tokIn.type = "password";
        tokIn.className = "text-input";
        tokIn.autocomplete = "off";
        tokIn.placeholder = "github_pat_… или ghp_…";
        const row = document.createElement("div");
        row.className = "desktop-mcp-actions-row";
        const connectBtn = document.createElement("button");
        connectBtn.type = "button";
        connectBtn.className = "save-btn";
        connectBtn.style.height = "32px";
        connectBtn.style.padding = "0 14px";
        connectBtn.style.fontSize = "12.5px";
        connectBtn.textContent = "Подключить";
        onBusyClick(connectBtn, async () => {
          errEl.hidden = true;
          try {
            githubStatus = await invoke("github_connect_token", { token: tokIn.value });
            updateDesktopUI();
            renderSettingsSkillsTab();
          } catch (err) {
            errEl.textContent = typeof err === "string" ? err : err?.message || "Не удалось подключить GitHub";
            errEl.hidden = false;
          }
        });
        const linkBtn = document.createElement("a");
        linkBtn.className = "desktop-mcp-mini-btn";
        linkBtn.href = "https://github.com/settings/personal-access-tokens/new";
        linkBtn.target = "_blank";
        linkBtn.rel = "noopener noreferrer";
        linkBtn.textContent = "Создать токен ↗";
        row.append(connectBtn, linkBtn);
        secGh.append(tokIn, row, errEl);
      } else {
        const cidIn = document.createElement("input");
        cidIn.type = "text";
        cidIn.className = "text-input";
        cidIn.placeholder = "Client ID OAuth-приложения GitHub";
        cidIn.value = githubDeviceState?.clientId || localStorage.getItem("qchat_gh_client_id") || "";
        const startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "save-btn";
        startBtn.style.height = "32px";
        startBtn.style.padding = "0 14px";
        startBtn.style.fontSize = "12.5px";
        startBtn.textContent = "Получить код входа";
        onBusyClick(startBtn, async () => {
          errEl.hidden = true;
          const cid = cidIn.value.trim();
          if (!cid) {
            errEl.textContent = "Введи Client ID OAuth-приложения GitHub (с включённым Device Flow).";
            errEl.hidden = false;
            return;
          }
          localStorage.setItem("qchat_gh_client_id", cid);
          try {
            const started = await invoke("github_start_device_flow", { clientId: cid });
            stopGithubDevicePolling();
            githubDeviceState = {
              clientId: cid,
              deviceCode: started.deviceCode,
              userCode: started.userCode,
              verificationUri: started.verificationUri,
              statusText: "Ожидаю подтверждения в браузере…",
            };
            if (androidBridge) androidBridge.openExternalUrl(started.verificationUri);
            else invoke("open_external_url", { url: started.verificationUri }).catch(showAgentError);
            const flow = githubDeviceState;
            const expires = Date.now() + Number(started.expiresIn || 900) * 1000;
            let intervalMs = Math.max(5000, Number(started.interval || 5) * 1000);
            const poll = async () => {
              if (githubDeviceState !== flow) return;
              if (Date.now() >= expires) {
                flow.statusText = "Код истёк. Получи новый.";
                renderSettingsSkillsTab();
                return;
              }
              try {
                const res = await invoke("github_poll_device_flow", {
                  clientId: githubDeviceState.clientId,
                  deviceCode: githubDeviceState.deviceCode,
                });
                if (githubDeviceState !== flow) return;
                if (res.status === "complete" && res.auth) {
                  stopGithubDevicePolling();
                  githubDeviceState = null;
                  githubStatus = res.auth;
                  updateDesktopUI();
                  renderSettingsSkillsTab();
                } else if (res.status === "expired" || res.status === "error") {
                  stopGithubDevicePolling();
                  flow.statusText = res.message || "Код истёк. Получи новый.";
                  renderSettingsSkillsTab();
                  return;
                } else if (res.status === "slow_down") {
                  intervalMs += 5000;
                }
              } catch (err) {
                if (githubDeviceState !== flow) return;
                flow.statusText = "Не удалось проверить вход. Пробую снова.";
                renderSettingsSkillsTab();
              }
              if (githubDeviceState === flow) githubDevicePollTimer = setTimeout(poll, intervalMs);
            };
            githubDevicePollTimer = setTimeout(poll, intervalMs);
            renderSettingsSkillsTab();
          } catch (err) {
            errEl.textContent = typeof err === "string" ? err : err?.message || "Ошибка запуска входа";
            errEl.hidden = false;
          }
        });
        secGh.append(cidIn, startBtn, errEl);
        if (githubDeviceState) {
          const codeBox = document.createElement("div");
          codeBox.className = "desktop-gh-device-box";
          codeBox.innerHTML =
            `<div>Код для ввода на GitHub: <strong class="desktop-gh-user-code">${escHtml(githubDeviceState.userCode)}</strong></div>` +
            `<div class="desktop-settings-trust-desc">${escHtml(githubDeviceState.statusText || "")}</div>`;
          const openUriBtn = document.createElement("a");
          openUriBtn.className = "desktop-mcp-mini-btn";
          openUriBtn.href = githubDeviceState.verificationUri;
          openUriBtn.target = "_blank";
          openUriBtn.rel = "noopener noreferrer";
          openUriBtn.textContent = "Открыть GitHub ↗";
          codeBox.appendChild(openUriBtn);
          secGh.appendChild(codeBox);
        }
      }
    }
    if (agentCapabilities.github) sections.connections.panel.appendChild(secGh);

    // 1. Trust mode (native M3 segmented control + concise description)
    const secTrust = document.createElement("div");
    secTrust.className = "desktop-settings-group";

    const trustTitle = document.createElement("h4");
    trustTitle.className = "desktop-settings-group-title";
    trustTitle.textContent = "Подтверждение действий";
    secTrust.appendChild(trustTitle);

    const trustSeg = document.createElement("div");
    trustSeg.className = "m3-segmented-tabs";
    trustSeg.setAttribute("role", "radiogroup");
    trustSeg.setAttribute("aria-label", "Режим подтверждения действий агента");
    for (const mode of TRUST_MODES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `m3-seg-tab${mode.id === trustMode ? " active" : ""}`;
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", String(mode.id === trustMode));
      btn.textContent = mode.label;
      onBusyClick(btn, () => setTrustModeValue(mode.id));
      trustSeg.appendChild(btn);
    }
    const activeTrustObj = TRUST_MODES.find((m) => m.id === trustMode) || TRUST_MODES[0];
    const trustDesc = document.createElement("p");
    trustDesc.className = "desktop-settings-trust-desc";
    trustDesc.textContent = activeTrustObj.desc;
    secTrust.append(trustSeg, trustDesc);
    sections.rules.panel.appendChild(secTrust);

    // 1b. MCP Servers section
    const secMcp = document.createElement("div");
    secMcp.className = "desktop-settings-group";
    const mcpHead = document.createElement("div");
    mcpHead.className = "desktop-settings-group-head";
    const mcpTitle = document.createElement("h4");
    mcpTitle.className = "desktop-settings-group-title";
    const connectedCount = (mcpSnapshot.servers || []).filter(canUseMcpServer).length;
    mcpTitle.textContent = connectedCount ? `MCP · подключено ${connectedCount}` : "MCP · нет подключений";

    const mcpHeadBtns = document.createElement("div");
    mcpHeadBtns.className = "desktop-mcp-actions-row";

    const addMcpBtn = document.createElement("button");
    addMcpBtn.type = "button";
    addMcpBtn.className = "desktop-mcp-mini-btn";
    addMcpBtn.innerHTML =
      `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>` +
      `<span>Сервер</span>`;
    addMcpBtn.addEventListener("click", () => {
      showMcpJsonImport = false;
      editingMcpServer = null;
      showMcpEditor = !showMcpEditor;
      renderSettingsSkillsTab();
    });

    const importMcpBtn = document.createElement("button");
    importMcpBtn.type = "button";
    importMcpBtn.className = "desktop-mcp-mini-btn";
    importMcpBtn.textContent = "Импорт JSON";
    importMcpBtn.addEventListener("click", () => {
      showMcpEditor = false;
      editingMcpServer = null;
      showMcpJsonImport = !showMcpJsonImport;
      renderSettingsSkillsTab();
    });

    const refreshMcpBtn = document.createElement("button");
    refreshMcpBtn.type = "button";
    refreshMcpBtn.className = "desktop-mcp-mini-btn";
    refreshMcpBtn.textContent = "Обновить";
    onBusyClick(refreshMcpBtn, () => refreshMcpSnapshot(true));

    mcpHeadBtns.append(addMcpBtn, importMcpBtn, refreshMcpBtn);
    mcpHead.append(mcpTitle, mcpHeadBtns);
    secMcp.appendChild(mcpHead);

    // Auto-detected local MCP servers (e.g. Locus) not yet configured
    const existingIds = new Set((mcpSnapshot.servers || []).map((s) => s.id));
    for (const det of agentCapabilities.mcpStdio ? mcpDetected : []) {
      if (existingIds.has(det.id)) continue;
      const banner = document.createElement("div");
      banner.className = "desktop-mcp-detected";
      const meta = document.createElement("div");
      meta.className = "desktop-mcp-detected-meta";
      const bTitle = document.createElement("span");
      bTitle.className = "desktop-mcp-detected-title";
      bTitle.textContent = `Найден локальный MCP: ${det.name}`;
      const bSub = document.createElement("span");
      bSub.className = "desktop-mcp-detected-sub";
      bSub.textContent = det.hint;
      meta.append(bTitle, bSub);
      const connectBtn = document.createElement("button");
      connectBtn.type = "button";
      connectBtn.className = "save-btn";
      connectBtn.style.height = "28px";
      connectBtn.style.padding = "0 12px";
      connectBtn.style.fontSize = "12px";
      connectBtn.textContent = "Подключить";
      onBusyClick(connectBtn, async () => {
        mcpSnapshot = await invoke("mcp_save_server", {
          config: {
            id: det.id,
            name: det.name,
            transport: "stdio",
            enabled: true,
            autoApprove: false,
            command: det.command,
            args: det.args,
            env: {},
            cwd: null,
            url: null,
            headers: {},
          },
        });
        rebuildMcpToolMap();
        updateDesktopUI();
        renderSettingsSkillsTab();
      });
      banner.append(meta, connectBtn);
      secMcp.appendChild(banner);
    }

    // Inline JSON import box
    if (showMcpJsonImport) {
      const box = document.createElement("div");
      box.className = "desktop-mcp-editor";
      const area = document.createElement("textarea");
      area.className = "text-input";
      area.style.minHeight = "110px";
      area.style.fontFamily = "var(--mono)";
      area.style.fontSize = "11.5px";
      area.style.paddingTop = "8px";
      area.placeholder = !agentCapabilities.mcpStdio
        ? '{"mcpServers":{"example":{"url":"https://example.org/mcp"}}}'
        : '{\n  "mcpServers": {\n    "locus": {\n      "command": "node",\n      "args": ["/path/to/locus/mcp/dist/server.mjs", "--compact"]\n    }\n  }\n}';
      const errEl = document.createElement("div");
      errEl.className = "desktop-mcp-editor-error";
      errEl.hidden = true;
      const row = document.createElement("div");
      row.className = "desktop-mcp-actions-row";
      const saveJsonBtn = document.createElement("button");
      saveJsonBtn.type = "button";
      saveJsonBtn.className = "save-btn";
      saveJsonBtn.style.height = "30px";
      saveJsonBtn.style.padding = "0 14px";
      saveJsonBtn.style.fontSize = "12.5px";
      saveJsonBtn.textContent = "Импортировать и подключить";
      const cancelJsonBtn = document.createElement("button");
      cancelJsonBtn.type = "button";
      cancelJsonBtn.className = "btn-secondary";
      cancelJsonBtn.style.height = "30px";
      cancelJsonBtn.style.padding = "0 12px";
      cancelJsonBtn.style.fontSize = "12.5px";
      cancelJsonBtn.textContent = "Отмена";
      cancelJsonBtn.addEventListener("click", () => {
        showMcpJsonImport = false;
        renderSettingsSkillsTab();
      });
      onBusyClick(saveJsonBtn, async () => {
        errEl.hidden = true;
        try {
          mcpSnapshot = await invoke("mcp_import_json", { rawJson: area.value });
          rebuildMcpToolMap();
          showMcpJsonImport = false;
          updateDesktopUI();
          renderSettingsSkillsTab();
        } catch (err) {
          errEl.textContent = typeof err === "string" ? err : err?.message || "Ошибка импорта";
          errEl.hidden = false;
        }
      });
      row.append(saveJsonBtn, cancelJsonBtn);
      box.append(area, errEl, row);
      secMcp.appendChild(box);
    }

    // Inline Add / Edit MCP server form
    if (showMcpEditor) {
      const base = editingMcpServer?.config || {
        id: "",
        name: "",
        transport: "stdio",
        enabled: true,
        autoApprove: false,
        command: "node",
        args: [],
        env: {},
        cwd: "",
        url: "",
        headers: {},
      };
      let currentTransport = !agentCapabilities.mcpStdio
        ? "http"
        : base.transport === "http"
          ? "http"
          : "stdio";
      const box = document.createElement("div");
      box.className = "desktop-mcp-editor";

      const trSeg = document.createElement("div");
      trSeg.className = "m3-segmented-tabs";
      const stdioTab = document.createElement("button");
      stdioTab.type = "button";
      stdioTab.className = `m3-seg-tab${currentTransport === "stdio" ? " active" : ""}`;
      stdioTab.textContent = "Локальный (Stdio)";
      const httpTab = document.createElement("button");
      httpTab.type = "button";
      httpTab.className = `m3-seg-tab${currentTransport === "http" ? " active" : ""}`;
      httpTab.textContent = "Удалённый (HTTP)";
      if (agentCapabilities.mcpStdio) {
        trSeg.append(stdioTab, httpTab);
      } else {
        trSeg.hidden = true;
      }

      const nameIn = document.createElement("input");
      nameIn.type = "text";
      nameIn.className = "text-input";
      nameIn.placeholder = "Название (например Locus)";
      nameIn.value = base.name || "";

      const cmdIn = document.createElement("input");
      cmdIn.type = "text";
      cmdIn.className = "text-input";
      cmdIn.placeholder = "Команда (например node, python3, npx)";
      cmdIn.value = base.command || "";

      const argsIn = document.createElement("input");
      argsIn.type = "text";
      argsIn.className = "text-input";
      argsIn.placeholder = "Аргументы (по одному в строке или через пробел, например /path/server.mjs --compact)";
      argsIn.value = Array.isArray(base.args) ? base.args.map((arg) => /\s/.test(arg) ? `"${arg}"` : arg).join(" ") : "";

      const urlIn = document.createElement("input");
      urlIn.type = "text";
      urlIn.className = "text-input";
      urlIn.placeholder = "URL MCP-сервера (https://…/mcp)";
      urlIn.value = base.url || "";

      const syncTransportFields = () => {
        const isHttp = currentTransport === "http";
        stdioTab.classList.toggle("active", !isHttp);
        httpTab.classList.toggle("active", isHttp);
        cmdIn.hidden = isHttp;
        argsIn.hidden = isHttp;
        urlIn.hidden = !isHttp;
      };
      stdioTab.addEventListener("click", () => {
        currentTransport = "stdio";
        syncTransportFields();
      });
      httpTab.addEventListener("click", () => {
        currentTransport = "http";
        syncTransportFields();
      });
      syncTransportFields();

      const errEl = document.createElement("div");
      errEl.className = "desktop-mcp-editor-error";
      errEl.hidden = true;

      const row = document.createElement("div");
      row.className = "desktop-mcp-actions-row";
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "save-btn";
      saveBtn.style.height = "30px";
      saveBtn.style.padding = "0 14px";
      saveBtn.style.fontSize = "12.5px";
      saveBtn.textContent = base.enabled === false ? "Сохранить" : "Сохранить и подключить";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn-secondary";
      cancelBtn.style.height = "30px";
      cancelBtn.style.padding = "0 12px";
      cancelBtn.style.fontSize = "12.5px";
      cancelBtn.textContent = "Отмена";
      cancelBtn.addEventListener("click", () => {
        showMcpEditor = false;
        editingMcpServer = null;
        renderSettingsSkillsTab();
      });

      onBusyClick(saveBtn, async () => {
        errEl.hidden = true;
        const parsedArgs = argsIn.value
          .trim()
          .match(/(?:[^\s"]+|"[^"]*")+/g)
          ?.map((s) => s.replace(/^"(.*)"$/, "$1")) || [];
        try {
          mcpSnapshot = await invoke("mcp_save_server", {
            config: {
              id: base.id || "",
              name: nameIn.value.trim(),
              transport: currentTransport,
              enabled: base.enabled !== false,
              autoApprove: Boolean(base.autoApprove),
              command: currentTransport === "stdio" ? cmdIn.value.trim() : null,
              args: currentTransport === "stdio" ? parsedArgs : [],
              env: base.env || {},
              cwd: base.cwd || null,
              url: currentTransport === "http" ? urlIn.value.trim() : null,
              headers: base.headers || {},
            },
          });
          rebuildMcpToolMap();
          showMcpEditor = false;
          editingMcpServer = null;
          updateDesktopUI();
          renderSettingsSkillsTab();
        } catch (err) {
          errEl.textContent = typeof err === "string" ? err : err?.message || "Не удалось сохранить MCP-сервер";
          errEl.hidden = false;
        }
      });

      row.append(saveBtn, cancelBtn);
      box.append(trSeg, nameIn, cmdIn, argsIn, urlIn, errEl, row);
      secMcp.appendChild(box);
    }

    // List of configured MCP servers
    const mcpList = document.createElement("div");
    mcpList.className = "desktop-mcp-list";
    const servers = mcpSnapshot.servers || [];
    if (servers.length === 0 && !showMcpEditor && !showMcpJsonImport) {
      const empty = document.createElement("p");
      empty.className = "desktop-settings-trust-desc";
      empty.textContent = "Подключи инструменты других приложений по адресу сервера или через JSON.";
      mcpList.appendChild(empty);
    }
    for (const srv of servers) {
      const card = document.createElement("div");
      card.className = "desktop-mcp-card";

      const top = document.createElement("div");
      top.className = "desktop-mcp-card-top";
      const info = document.createElement("div");
      info.className = "desktop-mcp-card-info";
      const dot = document.createElement("span");
      dot.className = `desktop-mcp-status-dot${srv.connected ? " is-ok" : srv.error ? " is-err" : ""}`;
      const title = document.createElement("span");
      title.className = "desktop-mcp-card-title";
      title.textContent = srv.name;
      const badge = document.createElement("span");
      badge.className = "desktop-mcp-card-badge";
      badge.textContent = srv.connected
        ? `Инструментов: ${srv.toolCount}`
        : srv.enabled
        ? "Не подключён"
        : "Выключен";
      info.append(dot, title, badge);

      const enToggle = createM3Toggle({
        id: `mcpToggle_${srv.id}`,
        checked: Boolean(srv.enabled),
        ariaLabel: `Включить MCP ${srv.name}`,
        onChange: async (checked) => {
          mcpSnapshot = await invoke("mcp_save_server", {
            config: { ...srv.config, enabled: checked },
          });
          rebuildMcpToolMap();
          updateDesktopUI();
          renderSettingsSkillsTab();
        },
      });
      top.append(info, enToggle);
      card.appendChild(top);

      const sub = document.createElement("div");
      sub.className = "desktop-mcp-card-sub";
      sub.textContent =
        srv.transport === "http"
          ? (srv.config?.url || "").split(/[?#]/)[0].replace(/(https?:\/\/)[^/]*@/, "$1")
          : srv.config?.command || "";
      card.appendChild(sub);

      if (srv.error) {
        const errBox = document.createElement("div");
        errBox.className = "desktop-mcp-card-err";
        errBox.textContent = srv.error;
        card.appendChild(errBox);
      }

      const controls = document.createElement("div");
      controls.className = "desktop-mcp-card-controls";

      const autoWrap = document.createElement("label");
      autoWrap.style.display = "inline-flex";
      autoWrap.style.alignItems = "center";
      autoWrap.style.gap = "7px";
      autoWrap.style.fontSize = "11.5px";
      autoWrap.style.color = "var(--md-on-surface-variant)";
      autoWrap.style.cursor = "pointer";
      const autoToggle = createM3Toggle({
        id: `mcpAuto_${srv.id}`,
        checked: Boolean(srv.autoApprove),
        ariaLabel: `Авто-одобрение для ${srv.name}`,
        onChange: async (checked) => {
          mcpSnapshot = await invoke("mcp_save_server", {
            config: { ...srv.config, autoApprove: checked },
          });
          rebuildMcpToolMap();
          updateDesktopUI();
          renderSettingsSkillsTab();
        },
      });
      const autoText = document.createElement("span");
      autoText.textContent = "Без спроса";
      autoWrap.append(autoToggle, autoText);

      const btns = document.createElement("div");
      btns.className = "desktop-mcp-card-btns";

      const reconBtn = document.createElement("button");
      reconBtn.type = "button";
      reconBtn.className = "desktop-mcp-mini-btn";
      reconBtn.hidden = !srv.enabled;
      reconBtn.textContent = srv.connected ? "Переподключить" : "Подключить";
      onBusyClick(reconBtn, async () => {
        mcpSnapshot = await invoke("mcp_reconnect_server", { id: srv.id });
        rebuildMcpToolMap();
        updateDesktopUI();
        renderSettingsSkillsTab();
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "desktop-mcp-mini-btn";
      editBtn.textContent = "Изменить";
      editBtn.addEventListener("click", () => {
        editingMcpServer = srv;
        showMcpJsonImport = false;
        showMcpEditor = true;
        renderSettingsSkillsTab();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "desktop-mcp-mini-btn is-danger";
      delBtn.textContent = "Удалить";
      onBusyClick(delBtn, async () => {
        mcpSnapshot = await invoke("mcp_delete_server", { id: srv.id });
        rebuildMcpToolMap();
        updateDesktopUI();
        renderSettingsSkillsTab();
      });

      btns.append(reconBtn, editBtn, delBtn);
      controls.append(autoWrap, btns);
      card.appendChild(controls);
      mcpList.appendChild(card);
    }
    secMcp.appendChild(mcpList);
    if (agentCapabilities.mcpStdio || agentCapabilities.mcpHttp) sections.connections.panel.appendChild(secMcp);

    // 2. Harness behavior switches (native M3 Expressive switch-cards)
    sections.skills.panel.appendChild(
      createM3SwitchCard({
        id: "desktopAutoRunSkillToggle",
        label: "Сразу отправлять запрос",
        sub: "Выключи, чтобы редактировать текст навыка перед отправкой.",
        checked: prefs.autoRun,
        onChange: (checked) => saveSkillPrefs({ ...loadSkillPrefs(), autoRun: checked }),
      })
    );
    if (agentCapabilities.files) secWs.appendChild(
      createM3SwitchCard({
        id: "desktopRememberFolderToggle",
        label: "Запоминать рабочую папку",
        sub: "Открывать её при следующем запуске.",
        checked: agentPrefs.rememberWorkspace,
        onChange: (checked) => {
          saveAgentPrefs({ ...loadAgentPrefs(), rememberWorkspace: checked });
          if (!checked) localStorage.removeItem(STORAGE_WORKSPACE);
          else if (workspace) localStorage.setItem(STORAGE_WORKSPACE, JSON.stringify(workspace));
        },
      })
    );


    // 3. Script timeout segmented control
    const secTimeout = document.createElement("div");
    secTimeout.className = "desktop-settings-group";
    const timeoutTitle = document.createElement("h4");
    timeoutTitle.className = "desktop-settings-group-title";
    timeoutTitle.textContent = "Сколько ждать выполнения скрипта";
    const timeoutSeg = document.createElement("div");
    timeoutSeg.className = "m3-segmented-tabs";
    for (const secs of [30, 60, 120]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `m3-seg-tab${agentPrefs.scriptTimeoutSecs === secs ? " active" : ""}`;
      btn.textContent = `${secs} сек`;
      btn.addEventListener("click", () => {
        saveAgentPrefs({ ...loadAgentPrefs(), scriptTimeoutSecs: secs });
        renderSettingsSkillsTab();
      });
      timeoutSeg.appendChild(btn);
    }
    secTimeout.append(timeoutTitle, timeoutSeg);
    if (agentCapabilities.scripts) sections.rules.panel.appendChild(secTimeout);

    // 4. Global custom rules for agent
    const secRules = document.createElement("div");
    secRules.className = "desktop-settings-group";
    const rulesLabel = document.createElement("label");
    rulesLabel.className = "field-label";
    rulesLabel.htmlFor = "desktopAgentCustomRules";
    rulesLabel.textContent = "Личные правила";
    const rulesArea = document.createElement("textarea");
    rulesArea.id = "desktopAgentCustomRules";
    rulesArea.maxLength = 1500;
    rulesArea.className = "text-input";
    rulesArea.style.minHeight = "68px";
    rulesArea.style.resize = "vertical";
    rulesArea.style.paddingTop = "8px";
    rulesArea.placeholder =
      "Например, пиши конспекты на русском и сохраняй их в Markdown.";
    rulesArea.value = agentPrefs.customInstructions;
    rulesArea.addEventListener("input", () => {
      saveAgentPrefs({ ...loadAgentPrefs(), customInstructions: rulesArea.value });
    });
    secRules.append(rulesLabel, rulesArea);
    sections.rules.panel.appendChild(secRules);

    // 5. Custom skills (compact list + on-demand editor)
    const secCustom = document.createElement("div");
    secCustom.className = "desktop-settings-group";

    const customHead = document.createElement("div");
    customHead.className = "desktop-settings-head";
    const customTitle = document.createElement("h4");
    customTitle.className = "desktop-settings-group-title";
    customTitle.textContent = `Мои навыки (${custom.length})`;

    const headBtns = document.createElement("div");
    headBtns.className = "desktop-settings-skill-btns";

    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "desktop-settings-mini-btn primary";
    newBtn.textContent = showSkillEditor && !editingSkillId ? "Скрыть форму" : "+ Новый навык";
    newBtn.addEventListener("click", () => {
      if (showSkillEditor && !editingSkillId) {
        showSkillEditor = false;
      } else {
        editingSkillId = null;
        showSkillEditor = true;
      }
      renderSettingsSkillsTab();
    });

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "desktop-settings-mini-btn";
    exportBtn.textContent = "Экспорт";
    exportBtn.title = "Скачать мои навыки в JSON";
    exportBtn.addEventListener("click", () => {
      const payload = JSON.stringify(loadCustomSkills(), null, 2);
      const blob = new Blob([payload], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "aezakami-skills.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "desktop-settings-mini-btn";
    importBtn.textContent = "Импорт";
    importBtn.title = "Загрузить навыки из JSON";
    const importInput = document.createElement("input");
    importInput.type = "file";
    importInput.accept = ".json,application/json";
    importInput.hidden = true;
    importBtn.addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", () => withBusyButton(importBtn, async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!Array.isArray(parsed)) throw new Error("Ожидался список навыков.");
        const imported = parsed
          .filter((s) => s && typeof s.title === "string" && typeof s.prompt === "string")
          .map((s) => ({
            id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            title: s.title.trim().slice(0, 60),
            tag: typeof s.tag === "string" ? s.tag.trim().slice(0, 24) : "",
            prompt: s.prompt.trim(),
            fillOnly: Boolean(s.fillOnly),
          }))
          .filter((s) => s.title && s.prompt);
        if (imported.length > 0) {
          saveCustomSkills([...imported, ...loadCustomSkills()]);
          renderSettingsSkillsTab();
        } else {
          showAgentError("В файле нет навыков с названием и текстом.");
        }
      } catch {
        showAgentError("Не удалось прочитать навыки. Проверь формат JSON.");
      } finally {
        importInput.value = "";
      }
    }));

    headBtns.append(newBtn, exportBtn, importBtn, importInput);
    customHead.append(customTitle, headBtns);
    secCustom.appendChild(customHead);

    const editingItem = editingSkillId ? custom.find((s) => s.id === editingSkillId) || null : null;
    if (showSkillEditor || editingItem) {
      const editor = document.createElement("div");
      editor.className = "desktop-settings-editor";

      const titleIn = document.createElement("input");
      titleIn.type = "text";
      titleIn.className = "text-input";
      titleIn.placeholder = "Название (например, Разбор чеков)";
      titleIn.maxLength = 60;
      titleIn.value = editingItem?.title || "";

      const tagIn = document.createElement("input");
      tagIn.type = "text";
      tagIn.className = "text-input";
      tagIn.placeholder = "Тег (необязательно: Учёба, Работа, Скрипт)";
      tagIn.maxLength = 24;
      tagIn.value = editingItem?.tag || "";

      const promptIn = document.createElement("textarea");
      promptIn.className = "text-input";
      promptIn.placeholder = "Инструкция для агента: что прочитать, что сделать и какой файл сохранить…";
      promptIn.value = editingItem?.prompt || "";

      let fillOnlyVal = Boolean(editingItem?.fillOnly);
      const fillSwitch = createM3SwitchCard({
        id: "desktopSkillFillOnlyToggle",
        label: "Только подставлять в поле ввода",
        sub: "Полезно для шаблонов, где нужно дописать тему или имя файла",
        checked: fillOnlyVal,
        onChange: (v) => {
          fillOnlyVal = v;
        },
      });

      const formBtns = document.createElement("div");
      formBtns.className = "desktop-skill-form-actions";

      const cancelEditBtn = document.createElement("button");
      cancelEditBtn.type = "button";
      cancelEditBtn.className = "btn-secondary";
      cancelEditBtn.textContent = "Отмена";
      cancelEditBtn.addEventListener("click", () => {
        editingSkillId = null;
        showSkillEditor = false;
        renderSettingsSkillsTab();
      });

      const submitSkillBtn = document.createElement("button");
      submitSkillBtn.type = "button";
      submitSkillBtn.className = "save-btn";
      submitSkillBtn.textContent = editingItem ? "Сохранить" : "Добавить";
      submitSkillBtn.addEventListener("click", () => {
        const title = titleIn.value.trim();
        const tag = tagIn.value.trim();
        const prompt = promptIn.value.trim();
        if (!title || !prompt) return;
        const list = loadCustomSkills();
        if (editingItem) {
          saveCustomSkills(
            list.map((s) =>
              s.id === editingItem.id ? { ...s, title, tag, prompt, fillOnly: fillOnlyVal } : s
            )
          );
        } else {
          saveCustomSkills([
            { id: `u_${Date.now()}`, title, tag, prompt, fillOnly: fillOnlyVal },
            ...list,
          ]);
        }
        editingSkillId = null;
        showSkillEditor = false;
        renderSettingsSkillsTab();
      });

      formBtns.append(cancelEditBtn, submitSkillBtn);
      editor.append(titleIn, tagIn, promptIn, fillSwitch, formBtns);
      secCustom.appendChild(editor);
    }

    if (custom.length === 0 && !showSkillEditor) {
      const empty = document.createElement("div");
      empty.className = "desktop-settings-empty";
      empty.textContent =
        "Сохрани частый запрос как навык, чтобы запускать его из чата.";
      secCustom.appendChild(empty);
    } else if (custom.length > 0) {
      const listEl = document.createElement("div");
      listEl.className = "desktop-settings-skill-list";
      for (const item of custom) {
        const card = document.createElement("div");
        card.className = "desktop-settings-skill-card";
        const info = document.createElement("div");
        info.className = "desktop-settings-skill-info";
        info.innerHTML =
          `<span class="desktop-skill-head">` +
          `<span class="desktop-skill-title">${escHtml(item.title)}</span>` +
          (item.tag ? `<span class="desktop-skill-tag">${escHtml(item.tag)}</span>` : "") +
          (item.fillOnly ? `<span class="desktop-skill-tag">шаблон</span>` : "") +
          `</span>` +
          `<span class="desktop-settings-skill-prompt">${escHtml(item.prompt)}</span>`;

        const btns = document.createElement("div");
        btns.className = "desktop-settings-skill-btns";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "desktop-settings-mini-btn";
        editBtn.textContent = "Изменить";
        editBtn.addEventListener("click", () => {
          editingSkillId = item.id;
          showSkillEditor = true;
          renderSettingsSkillsTab();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "desktop-settings-mini-btn danger";
        delBtn.textContent = "Удалить";
        delBtn.addEventListener("click", () => {
          if (editingSkillId === item.id) editingSkillId = null;
          saveCustomSkills(loadCustomSkills().filter((s) => s.id !== item.id));
          renderSettingsSkillsTab();
        });

        btns.append(editBtn, delBtn);
        card.append(info, btns);
        listEl.appendChild(card);
      }
      secCustom.appendChild(listEl);
    }
    sections.skills.panel.appendChild(secCustom);

    // 6. Built-in skills with native M3 Expressive toggles
    const secBuiltin = document.createElement("div");
    secBuiltin.className = "desktop-settings-group";
    const builtinTitle = document.createElement("h4");
    builtinTitle.className = "desktop-settings-group-title";
    builtinTitle.textContent = "Встроенные навыки";
    secBuiltin.appendChild(builtinTitle);

    const builtinList = document.createElement("div");
    builtinList.className = "desktop-settings-skill-list";
    for (const item of BUILTIN_SKILLS) {
      const card = document.createElement("label");
      card.className = "desktop-settings-skill-card";
      card.style.cursor = "pointer";

      const info = document.createElement("div");
      info.className = "desktop-settings-skill-info";
      info.innerHTML =
        `<span class="desktop-skill-head">` +
        `<span class="desktop-skill-title">${escHtml(item.title)}</span>` +
        `<span class="desktop-skill-tag">${escHtml(item.tag)}</span>` +
        `</span>` +
        `<span class="desktop-settings-skill-prompt">${escHtml(item.prompt)}</span>`;

      const toggle = createM3Toggle({
        checked: !disabledSet.has(item.id),
        ariaLabel: `Включить навык ${item.title}`,
        onChange: (checked) => {
          const cur = loadSkillPrefs();
          const nextSet = new Set(cur.disabledBuiltins);
          if (checked) nextSet.delete(item.id);
          else nextSet.add(item.id);
          saveSkillPrefs({ ...cur, disabledBuiltins: Array.from(nextSet) });
        },
      });

      card.append(info, toggle);
      builtinList.appendChild(card);
    }
    secBuiltin.appendChild(builtinList);
    sections.skills.panel.appendChild(secBuiltin);
  }

  function hideSettingsSkillsPane() {
    if (settingsSkillsPane) settingsSkillsPane.hidden = true;
    if (settingsSkillsTabBtn) {
      settingsSkillsTabBtn.classList.remove("active");
      settingsSkillsTabBtn.setAttribute("aria-selected", "false");
    }
  }

  function injectSettingsSkillsTab() {
    const paramsTabBtn = document.getElementById("settingsTabParams");
    const paramsPane = document.getElementById("tabParams");
    const settingsModal = document.getElementById("settingsModal");
    if (!paramsTabBtn || !paramsPane || document.getElementById("settingsTabSkills")) return;

    settingsSkillsTabBtn = document.createElement("button");
    settingsSkillsTabBtn.type = "button";
    settingsSkillsTabBtn.className = "m3-seg-tab";
    settingsSkillsTabBtn.id = "settingsTabSkills";
    settingsSkillsTabBtn.dataset.tab = "skills";
    settingsSkillsTabBtn.setAttribute("role", "tab");
    settingsSkillsTabBtn.setAttribute("aria-selected", "false");
    settingsSkillsTabBtn.setAttribute("aria-controls", "tabSkills");
    settingsSkillsTabBtn.textContent = "Агент";
    paramsTabBtn.insertAdjacentElement("afterend", settingsSkillsTabBtn);

    settingsSkillsPane = document.createElement("div");
    settingsSkillsPane.className = "tab-panel";
    settingsSkillsPane.id = "tabSkills";
    settingsSkillsPane.setAttribute("role", "tabpanel");
    settingsSkillsPane.setAttribute("aria-labelledby", "settingsTabSkills");
    settingsSkillsPane.hidden = true;
    paramsPane.insertAdjacentElement("afterend", settingsSkillsPane);

    settingsSkillsTabBtn.addEventListener("click", (e) => {
      e.stopImmediatePropagation();
      document.querySelectorAll("#settingsModal .m3-seg-tab").forEach((b) => {
        if (b.closest("#tabSkills")) return;
        const active = b === settingsSkillsTabBtn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll("#settingsModal .tab-panel").forEach((pane) => {
        pane.hidden = pane !== settingsSkillsPane;
      });
      const actions = document.getElementById("settingsModalActions");
      if (actions) actions.hidden = true;
      const testBtn = document.getElementById("testConnectionBtn");
      if (testBtn) testBtn.hidden = true;
      renderSettingsSkillsTab();
    });

    // Hide our pane whenever any built-in settings tab is clicked
    document.querySelectorAll("#settingsModal .m3-seg-tab").forEach((btn) => {
      if (btn === settingsSkillsTabBtn) return;
      btn.addEventListener("click", hideSettingsSkillsPane);
    });

    // Ensure our pane never leaks into Tariff when app.js opens/switches tabs programmatically
    if (settingsModal) {
      const obs = new MutationObserver(() => {
        const isOpen =
          settingsModal.classList.contains("active") &&
          settingsModal.getAttribute("aria-hidden") !== "true";
        if (!isOpen) {
          hideSettingsSkillsPane();
          showSkillEditor = false;
          editingSkillId = null;
          return;
        }
        if (settingsSkillsTabBtn && !settingsSkillsTabBtn.classList.contains("active")) {
          hideSettingsSkillsPane();
        }
      });
      obs.observe(settingsModal, { attributes: true, attributeFilter: ["class", "aria-hidden"] });
    }
  }

  async function openAndroidFolderSheet() {
    let roots = [];
    let hasAll = false;
    try {
      hasAll = Boolean(androidBridge?.hasAllFilesAccess?.());
      roots = JSON.parse(androidBridge?.getStorageRoots?.() || "[]");
    } catch {
      roots = [];
    }
    let currentDir = workspace?.path || roots[0]?.path || androidBridge?.getAppProjectsDir?.() || "";
    let dirData = { current: currentDir, parent: null, dirs: [] };

    const overlay = document.createElement("div");
    overlay.className = "agent-confirm-overlay android-sheet-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");

    const sheet = document.createElement("div");
    sheet.className = "agent-confirm-card android-folder-sheet";

    const handle = document.createElement("div");
    handle.className = "android-sheet-handle";

    const head = document.createElement("div");
    head.className = "desktop-rules-head";
    const title = document.createElement("h3");
    title.className = "modal-title";
    title.style.margin = "0";
    title.textContent = "Рабочая папка";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn close-modal-btn";
    closeBtn.setAttribute("aria-label", "Закрыть");
    closeBtn.innerHTML =
      `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">` +
      `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    };
    closeBtn.addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", onKey);
    head.append(title, closeBtn);

    const rootsRow = document.createElement("div");
    rootsRow.className = "desktop-quick-ws-row";

    const permCard = document.createElement("div");
    permCard.className = "android-perm-card";
    if (!hasAll) {
      const pTitle = document.createElement("div");
      pTitle.className = "android-perm-title";
      pTitle.textContent = "Папки телефона (Документы, Загрузки и др.)";
      const pDesc = document.createElement("div");
      pDesc.className = "desktop-settings-trust-desc";
      pDesc.textContent = "Внутренняя папка работает сразу. Чтобы открывать любые папки телефона, включи доступ ко всем файлам.";
      const pBtns = document.createElement("div");
      pBtns.className = "desktop-mcp-actions-row";
      const grantBtn = document.createElement("button");
      grantBtn.type = "button";
      grantBtn.className = "save-btn";
      grantBtn.textContent = "Открыть настройки";
      grantBtn.addEventListener("click", () => androidBridge?.requestAllFilesAccess?.());
      const recheckBtn = document.createElement("button");
      recheckBtn.type = "button";
      recheckBtn.className = "btn-secondary";
      recheckBtn.textContent = "Обновить";
      recheckBtn.addEventListener("click", () => {
        close();
        openAndroidFolderSheet();
      });
      pBtns.append(grantBtn, recheckBtn);
      permCard.append(pTitle, pDesc, pBtns);
    } else {
      permCard.hidden = true;
    }

    const pathBar = document.createElement("div");
    pathBar.className = "android-path-bar";
    const listWrap = document.createElement("div");
    listWrap.className = "android-dir-list";

    const newDirRow = document.createElement("div");
    newDirRow.className = "android-newdir-row";
    const newDirIn = document.createElement("input");
    newDirIn.type = "text";
    newDirIn.className = "text-input";
    newDirIn.placeholder = "Новая папка здесь…";
    const newDirBtn = document.createElement("button");
    newDirBtn.type = "button";
    newDirBtn.className = "btn-secondary android-newdir-btn";
    newDirBtn.innerHTML =
      `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>` +
      `<span>Создать</span>`;
    onBusyClick(newDirBtn, async () => {
      const name = newDirIn.value.trim();
      if (!name || !dirData.current) return;
      try {
        await invoke("create_directory", { parent: dirData.current, name });
        newDirIn.value = "";
        await loadDir(dirData.current);
      } catch (err) {
        showAgentError(err);
      }
    });
    newDirRow.append(newDirIn, newDirBtn);

    const foot = document.createElement("div");
    foot.className = "desktop-mcp-actions-row android-sheet-foot";
    const chooseBtn = document.createElement("button");
    chooseBtn.type = "button";
    chooseBtn.className = "save-btn";
    chooseBtn.style.flex = "1";
    chooseBtn.textContent = "Выбрать эту папку";
    onBusyClick(chooseBtn, async () => {
      if (dirData.current) {
        await selectWorkspacePath(dirData.current);
      }
      close();
    });
    foot.appendChild(chooseBtn);

    let browseRequest = 0;
    const loadDir = async (targetPath) => {
      if (!targetPath) return;
      const request = ++browseRequest;
      chooseBtn.disabled = newDirBtn.disabled = true;
      listWrap.innerHTML = `<p class="desktop-settings-trust-desc" style="padding:10px">Открываю…</p>`;
      try {
        const next = await invoke("browse_directories", { path: targetPath });
        if (request !== browseRequest) return;
        dirData = next;
        chooseBtn.disabled = newDirBtn.disabled = false;
        pathBar.textContent = dirData.current;
        listWrap.innerHTML = "";
        if (dirData.parent && hasAll) {
          const up = document.createElement("button");
          up.type = "button";
          up.className = "android-dir-item";
          up.textContent = "← На уровень выше";
          up.addEventListener("click", () => loadDir(dirData.parent));
          listWrap.appendChild(up);
        }
        if (!dirData.dirs.length) {
          const empty = document.createElement("p");
          empty.className = "desktop-settings-trust-desc";
          empty.style.padding = "10px";
          empty.textContent = "Здесь нет подпапок. Можно выбрать эту папку или создать новую.";
          listWrap.appendChild(empty);
          return;
        }
        for (const d of dirData.dirs) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "android-dir-item";
          btn.textContent = d.name;
          btn.addEventListener("click", () => loadDir(d.path));
          listWrap.appendChild(btn);
        }
      } catch (err) {
        if (request === browseRequest) listWrap.innerHTML = `<p class="desktop-settings-trust-desc" style="padding:10px">${escHtml(String(err))}</p>`;
      }
    };

    for (const r of roots) {
      const rb = document.createElement("button");
      rb.type = "button";
      rb.className = "desktop-quick-ws-btn";
      rb.textContent = r.label;
      onBusyClick(rb, () => loadDir(r.path));
      rootsRow.appendChild(rb);
    }

    sheet.append(handle, head, rootsRow, permCard, pathBar, listWrap, newDirRow, foot);
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);
    await loadDir(currentDir);
  }

  async function pickFolder() {
    if (!canUseDesktopAgent()) {
      promptRequireRegistration();
      return;
    }
    if (androidBridge) {
      return openAndroidFolderSheet();
    }
    if (!agentCapabilities.folderPicker) throw new Error("Выбор папки недоступен на этом устройстве.");
    const info = await invoke("pick_workspace_folder");
    if (info?.path) applyWorkspace(info);
  }

  async function clearFolder() {
    await invoke("clear_workspace_root");
    applyWorkspace(null);
  }

  async function openProjectRulesModal() {
    if (!workspace) return;
    const existing = await invoke("read_project_rules", { forEditing: true });
    const filename = existing?.filename || "AGENTS.md";
    const initialContent = String(existing?.content || "");

    const overlay = document.createElement("div");
    overlay.className = "agent-confirm-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");

    const card = document.createElement("div");
    card.className = "agent-confirm-card desktop-rules-card";

    const head = document.createElement("div");
    head.className = "desktop-rules-head";
    const title = document.createElement("h3");
    title.className = "agent-confirm-title";
    title.textContent = `Правила и память · ${filename}`;
    const sub = document.createElement("p");
    sub.className = "modal-hint";
    sub.style.margin = "2px 0 0";
    sub.textContent =
      "Агент читает эти правила перед каждым запросом в этой папке.";
    head.append(title, sub);

    const ta = document.createElement("textarea");
    ta.className = "text-input textarea-input desktop-rules-textarea";
    ta.rows = 10;
    ta.placeholder = "# Правила проекта\n\n- Пиши кратко и по делу\n- Стиль и шрифты: ...";
    ta.value = initialContent;

    const status = document.createElement("div");
    status.className = "desktop-rules-status";

    const actions = document.createElement("div");
    actions.className = "agent-confirm-actions";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-secondary";
    closeBtn.textContent = "Закрыть";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "save-btn";
    saveBtn.textContent = "Сохранить";

    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    };

    closeBtn.addEventListener("click", close);
    onBusyClick(saveBtn, async () => {
      status.textContent = "";
      try {
        const token = await invoke("grant_action_approval", { action: "edit_file" });
        await invoke("edit_file", {
          path: filename,
          content: ta.value,
          approvalToken: token,
        });
        status.textContent = `Сохранено в ${filename}`;
        status.className = "desktop-rules-status is-ok";
        saveBtn.dataset.completed = "true";
        setTimeout(close, 420);
      } catch (err) {
        status.textContent = typeof err === "string" ? err : err?.message || "Не удалось сохранить";
        status.className = "desktop-rules-status is-err";
      }
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", onKey);

    actions.append(closeBtn, saveBtn);
    card.append(head, ta, status, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    focusInputDesktopOnly(ta);
  }

  let mentionPopover = null;
  let mentionItems = [];
  let mentionIndex = 0;
  let mentionStartPos = -1;
  let mentionMode = "";
  let mentionTimer = null;
  let mentionRequestId = 0;

  function closeMentionPopover() {
    mentionRequestId += 1;
    clearTimeout(mentionTimer);
    if (mentionPopover) mentionPopover.hidden = true;
    mentionItems = [];
    mentionIndex = 0;
    mentionStartPos = -1;
    mentionMode = "";
  }

  function applyMentionSelection(promptInput, item) {
    if (!promptInput || !item || mentionStartPos < 0) return;
    const val = promptInput.value;
    const caret = promptInput.selectionStart ?? val.length;
    if (item.kind === "skill") {
      insertSkillToken(item.skill, mentionStartPos, caret);
      closeMentionPopover();
      return;
    }
    if (item.kind === "command") {
      const before = val.slice(0, mentionStartPos);
      const after = val.slice(caret);
      const inserted = `${item.command} `;
      promptInput.value = `${before}${inserted}${after}`;
      const nextPos = before.length + inserted.length;
      try {
        promptInput.setSelectionRange(nextPos, nextPos);
      } catch {
        // ignore
      }
      promptInput.dispatchEvent(new Event("input", { bubbles: true }));
      syncSkillTokenBackdrop(promptInput);
      closeMentionPopover();
      promptInput.focus();
      return;
    }
    const before = val.slice(0, mentionStartPos);
    const after = val.slice(caret);
    const inserted = `@${item.path} `;
    promptInput.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    try {
      promptInput.setSelectionRange(nextPos, nextPos);
    } catch {
      // ignore
    }
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    syncSkillTokenBackdrop(promptInput);
    closeMentionPopover();
    focusInputDesktopOnly(promptInput);
  }

  function renderMentionPopover(promptInput) {
    if (!mentionPopover) return;
    if (!mentionItems.length) {
      mentionPopover.hidden = true;
      return;
    }
    const composerBox = document.getElementById("composerBox");
    if (composerBox) {
      const rect = composerBox.getBoundingClientRect();
      mentionPopover.style.left = `${Math.max(12, rect.left)}px`;
      mentionPopover.style.width = `${Math.min(460, Math.max(240, rect.width - 24))}px`;
      mentionPopover.style.bottom = `${Math.max(16, window.innerHeight - rect.top + 8)}px`;
    }
    mentionPopover.innerHTML = "";
    const head = document.createElement("div");
    head.className = "desktop-mention-head";
    head.textContent =
      mentionMode === "skill"
        ? "Навыки и команды · выбери или Tab / Enter"
        : `Файлы в ${workspace?.name || "папке"} · Tab или Enter`;
    mentionPopover.appendChild(head);

    mentionItems.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `desktop-mention-item${idx === mentionIndex ? " is-active" : ""}${
        item.kind === "skill" || item.kind === "command" ? " is-skill" : ""
      }`;
      if (item.kind === "skill" || item.kind === "command") {
        const title = item.kind === "command" ? item.command : `/${item.skill.title}`;
        const tag = item.kind === "command" ? "Команда" : item.skill.tag || "";
        const desc = item.kind === "command" ? item.desc : item.skill.prompt;
        btn.innerHTML =
          `<span class="desktop-mention-skill-main">` +
          `<span class="desktop-mention-skill-top">` +
          `<span class="desktop-mention-skill-title">${escHtml(title)}</span>` +
          (tag ? `<span class="desktop-skill-tag">${escHtml(tag)}</span>` : "") +
          `</span>` +
          `<span class="desktop-mention-skill-desc">${escHtml(desc)}</span>` +
          `</span>`;
      } else {
        const icon = item.isDir
          ? `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`
          : `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;
        const pathSpan = document.createElement("span");
        pathSpan.className = "desktop-mention-path";
        pathSpan.textContent = item.path;
        btn.innerHTML = icon;
        btn.appendChild(pathSpan);
      }
      let handled = false;
      const pick = (e) => {
        if (handled) return;
        handled = true;
        e.preventDefault();
        e.stopPropagation();
        applyMentionSelection(promptInput, item);
      };
      btn.addEventListener("mousedown", pick);
      btn.addEventListener("click", pick);
      mentionPopover.appendChild(btn);
    });
    mentionPopover.hidden = false;
  }

  function tryDeleteAtomicSkillToken(promptInput, direction) {
    if (!promptInput) return false;
    const start = promptInput.selectionStart;
    const end = promptInput.selectionEnd;
    if (start == null || end == null || start !== end) return false;
    const val = String(promptInput.value || "");
    const ranges = findSkillTokenRanges(val);
    if (ranges.length === 0) return false;
    for (const r of ranges) {
      if (direction === "backward") {
        const atTokenOrTrailingSpace =
          (start > r.start && start <= r.end) ||
          (start === r.end + 1 && val[r.end] === " ");
        if (atTokenOrTrailingSpace) {
          const delEnd = val[r.end] === " " ? r.end + 1 : r.end;
          promptInput.value = val.slice(0, r.start) + val.slice(delEnd);
          try {
            promptInput.setSelectionRange(r.start, r.start);
          } catch {
            // ignore
          }
          promptInput.dispatchEvent(new Event("input", { bubbles: true }));
          syncSkillTokenBackdrop(promptInput);
          return true;
        }
      } else if (direction === "forward") {
        if (start >= r.start && start < r.end) {
          const delEnd = val[r.end] === " " ? r.end + 1 : r.end;
          promptInput.value = val.slice(0, r.start) + val.slice(delEnd);
          try {
            promptInput.setSelectionRange(r.start, r.start);
          } catch {
            // ignore
          }
          promptInput.dispatchEvent(new Event("input", { bubbles: true }));
          syncSkillTokenBackdrop(promptInput);
          return true;
        }
      }
    }
    return false;
  }

  function ensurePromptTokenBackdrop(promptInput) {
    if (!promptInput || promptInput.parentElement?.classList.contains("prompt-input-wrap")) {
      promptTokenBackdrop = promptInput?.parentElement?.querySelector(".prompt-token-backdrop") || promptTokenBackdrop;
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "prompt-input-wrap";
    const backdrop = document.createElement("div");
    backdrop.className = "prompt-token-backdrop";
    backdrop.setAttribute("aria-hidden", "true");
    promptInput.parentNode.insertBefore(wrap, promptInput);
    wrap.append(backdrop, promptInput);
    promptTokenBackdrop = backdrop;
    promptInput.addEventListener("scroll", () => {
      if (promptTokenBackdrop) promptTokenBackdrop.scrollTop = promptInput.scrollTop;
    });
    window.__aezSyncPromptBackdrop = () => syncSkillTokenBackdrop(promptInput);
    syncSkillTokenBackdrop(promptInput);
  }

  function initMentionAutocomplete() {
    const promptInput = document.getElementById("promptInput");
    if (!promptInput || promptInput.dataset.desktopMentionBound === "1") return;
    promptInput.dataset.desktopMentionBound = "1";

    ensurePromptTokenBackdrop(promptInput);

    mentionPopover = document.createElement("div");
    mentionPopover.className = "desktop-mention-popover";
    mentionPopover.hidden = true;
    document.body.appendChild(mentionPopover);

    promptInput.addEventListener("beforeinput", (e) => {
      if (!e.cancelable) return;
      if (e.inputType === "deleteContentBackward") {
        if (tryDeleteAtomicSkillToken(promptInput, "backward")) {
          e.preventDefault();
        }
      } else if (e.inputType === "deleteContentForward") {
        if (tryDeleteAtomicSkillToken(promptInput, "forward")) {
          e.preventDefault();
        }
      }
    });

    promptInput.addEventListener("input", () => {
      syncSkillTokenBackdrop(promptInput);
      const val = promptInput.value;
      const caret = promptInput.selectionStart ?? val.length;
      const beforeCaret = val.slice(0, caret);

      const slashMatch = beforeCaret.match(/(?:^|\s)\/([^\n/]{0,40})$/);
      const slashStart = slashMatch ? caret - slashMatch[1].length - 1 : -1;
      const atMatch = workspace ? beforeCaret.match(/(?:^|\s)@([^\s@]{0,80})$/) : null;
      const atStart = atMatch ? caret - atMatch[1].length - 1 : -1;

      const existingRanges = slashStart >= 0 ? findSkillTokenRanges(val) : [];
      const slashInsideCompleted =
        slashStart >= 0 && existingRanges.some((r) => r.start === slashStart && caret >= r.end);
      const validSlashStart = slashStart >= 0 && !slashInsideCompleted ? slashStart : -1;

      // Pick whichever trigger (`/` or `@`) appears last before caret
      if (validSlashStart >= 0 && validSlashStart >= atStart) {
        mentionRequestId += 1;
        clearTimeout(mentionTimer);
        const query = slashMatch[1].trim().toLowerCase();
        const allSkills = getAllAvailableSkills();
        const skillItems = allSkills
          .filter((s) => {
            if (!query) return true;
            return (
              s.title.toLowerCase().includes(query) ||
              (s.tag || "").toLowerCase().includes(query) ||
              s.prompt.toLowerCase().includes(query)
            );
          })
          .slice(0, 12)
          .map((skill) => ({ kind: "skill", skill }));
        const compactMatches =
          !query || "compact".includes(query) || "сжать контекст".includes(query);
        const items = compactMatches
          ? [
              ...skillItems,
              {
                kind: "command",
                command: "/compact",
                desc: "Сжать старую часть диалога, чтобы освободить контекст",
              },
            ]
          : skillItems;
        mentionMode = "skill";
        mentionStartPos = validSlashStart;
        mentionItems = items;
        mentionIndex = 0;
        renderMentionPopover(promptInput);
        return;
      }

      if (atStart < 0 || !workspace) return closeMentionPopover();
      const query = atMatch[1] || "";
      mentionMode = "file";
      mentionStartPos = atStart;
      const reqId = ++mentionRequestId;
      clearTimeout(mentionTimer);
      mentionTimer = setTimeout(async () => {
        if (!workspace || mentionStartPos !== atStart || mentionMode !== "file" || reqId !== mentionRequestId) return;
        try {
          let results = [];
          if (!query) {
            const entries = await invoke("list_dir", { path: "" });
            results = (Array.isArray(entries) ? entries : []).slice(0, 14).map((e) => ({
              kind: "file",
              path: e.path || e.name,
              isDir: Boolean(e.is_dir),
            }));
          } else {
            const found = await invoke("find_files", { pattern: query, maxResults: 14 });
            const files = Array.isArray(found?.files) ? found.files : [];
            results = files.map((f) => ({ kind: "file", path: String(f), isDir: false }));
          }
          if (reqId !== mentionRequestId || mentionMode !== "file" || mentionStartPos !== atStart) return;
          mentionItems = results;
          mentionIndex = 0;
          renderMentionPopover(promptInput);
        } catch {
          if (reqId === mentionRequestId) closeMentionPopover();
        }
      }, 110);
    });

    promptInput.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Backspace") {
          if (tryDeleteAtomicSkillToken(promptInput, "backward")) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        } else if (e.key === "Delete") {
          if (tryDeleteAtomicSkillToken(promptInput, "forward")) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
        if (!mentionPopover || mentionPopover.hidden || mentionItems.length === 0) return;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          mentionIndex = (mentionIndex + 1) % mentionItems.length;
          renderMentionPopover(promptInput);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          mentionIndex = (mentionIndex - 1 + mentionItems.length) % mentionItems.length;
          renderMentionPopover(promptInput);
        } else if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          applyMentionSelection(promptInput, mentionItems[mentionIndex]);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          closeMentionPopover();
        }
      },
      true
    );

    const sendBtn = document.getElementById("sendBtn");
    if (sendBtn) {
      sendBtn.addEventListener("click", () => {
        requestAnimationFrame(() => syncSkillTokenBackdrop(promptInput));
      });
    }

    document.addEventListener("click", (e) => {
      if (mentionPopover && !mentionPopover.hidden && !mentionPopover.contains(e.target) && e.target !== promptInput) {
        closeMentionPopover();
      }
    });
  }

  function bindExternalLinks() {
    if (document.documentElement.dataset.desktopLinksBound === "1") return;
    document.documentElement.dataset.desktopLinksBound = "1";
    document.addEventListener(
      "click",
      (e) => {
        const anchor = e.target?.closest?.("a[href]");
        if (!anchor) return;
        const rawHref = String(anchor.getAttribute("href") || "").trim();
        if (!rawHref || rawHref.startsWith("#")) return;
        const href = anchor.href || rawHref;
        if (!/^(https?:\/\/|tg:\/\/)/i.test(href)) return;
        const isBlank = anchor.target === "_blank";
        let isSameOrigin = false;
        try {
          isSameOrigin = new URL(href).origin === window.location.origin;
        } catch {
          isSameOrigin = false;
        }
        if (isBlank || !isSameOrigin) {
          e.preventDefault();
          e.stopPropagation();
          if (androidBridge) {
            androidBridge.openExternalUrl(href);
          } else {
            invoke("open_external_url", { url: href }).catch((err) => {
              console.error("Failed to open external URL:", err);
            });
          }
        }
      },
      true
    );
  }

  function injectAgentBrandMark() {
    const appendMark = (el) => {
      if (!el || el.querySelector(".agent-brand-sub")) return;
      el.classList.add("has-agent-mark");
      const sub = document.createElement("span");
      sub.className = "agent-brand-sub";
      sub.title = "Бета-клиент";
      sub.appendChild(document.createTextNode("agent"));
      const beta = document.createElement("sup");
      beta.className = "agent-brand-beta";
      beta.textContent = "β";
      beta.setAttribute("aria-label", "бета");
      sub.appendChild(beta);
      el.appendChild(sub);
    };
    appendMark(document.querySelector(".brand-wordmark"));
    appendMark(document.querySelector(".app-splash-title"));
  }

  function injectDesktopControls() {
    if (androidBridge && document.body) {
      document.body.classList.add("is-android-app");
      syncAndroidInsets();
      syncAndroidSystemBarsTheme();
    }
    injectAgentBrandMark();
    bindExternalLinks();
    ensureMessagesObserver();
    injectSettingsSkillsTab();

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
      onBusyClick(folderBtn, () => {
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        return pickFolder();
      });

      rootFolderBtn = document.createElement("button");
      rootFolderBtn.type = "button";
      rootFolderBtn.id = "desktopRootFolderMenuBtn";
      rootFolderBtn.className = "tool-chip composer-menu-item";
      rootFolderBtn.title = "Открыть корневую папку системы (доступ ко всем дискам и папкам)";
      rootFolderBtn.innerHTML =
        `<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">` +
        `<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 10h.01"/><path d="M10 10h8"/></svg>` +
        `<span class="tool-chip-label">Корневая папка</span>`;
      onBusyClick(rootFolderBtn, async () => {
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        const opts = quickWorkspaces.length ? quickWorkspaces : await invoke("get_quick_workspaces");
        const rootOpt = opts.find((o) => o.id === "root") || opts[0];
        if (!rootOpt?.path) throw new Error("Корневая папка недоступна.");
        await selectWorkspacePath(rootOpt.path);
      });

      const folderRow = document.createElement("div");
      folderRow.className = "composer-menu-row";
      folderMenuClearBtn = document.createElement("button");
      folderMenuClearBtn.type = "button";
      folderMenuClearBtn.className = "composer-menu-clear";
      folderMenuClearBtn.hidden = true;
      folderMenuClearBtn.title = "Отключить рабочую папку";
      folderMenuClearBtn.setAttribute("aria-label", "Отключить рабочую папку");
      folderMenuClearBtn.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">` +
        `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      onBusyClick(folderMenuClearBtn, (e) => {
        e.stopPropagation();
        return clearFolder();
      });
      folderRow.append(folderBtn, folderMenuClearBtn);

      githubMenuRow = document.createElement("div");
      githubMenuRow.className = "composer-menu-row";
      githubMenuRow.hidden = true;
      const ghOpenBtn = document.createElement("button");
      ghOpenBtn.type = "button";
      ghOpenBtn.className = "tool-chip composer-menu-item";
      ghOpenBtn.setAttribute("aria-pressed", "true");
      ghOpenBtn.innerHTML = `${GITHUB_ICON_SVG}<span class="tool-chip-label">GitHub</span>`;
      githubMenuLabel = ghOpenBtn.querySelector(".tool-chip-label");
      ghOpenBtn.addEventListener("click", () => {
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        openSettingsSkillsTab();
      });
      githubMenuClearBtn = document.createElement("button");
      githubMenuClearBtn.type = "button";
      githubMenuClearBtn.className = "composer-menu-clear";
      githubMenuClearBtn.title = "Отключить GitHub-репозиторий";
      githubMenuClearBtn.setAttribute("aria-label", "Отключить GitHub-репозиторий");
      githubMenuClearBtn.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">` +
        `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      onBusyClick(githubMenuClearBtn, (e) => {
        e.stopPropagation();
        return selectGithubRepo("", null);
      });
      githubMenuRow.append(ghOpenBtn, githubMenuClearBtn);

      if (!androidBridge) {
        menu.prepend(rootFolderBtn);
      }
      menu.prepend(githubMenuRow);
      menu.prepend(folderRow);

      // '+' menu agent controls on desktop and mobile (Действие | План, Правила, Навыки)
      menuAgentDivider = document.createElement("div");
      menuAgentDivider.id = "desktopMenuAgentDivider";
      menuAgentDivider.className = "composer-menu-divider desktop-menu-divider desktop-menu-only-mobile";
      menuAgentDivider.setAttribute("role", "separator");
      menuAgentDivider.hidden = true;

      modeMenuRow = document.createElement("div");
      modeMenuRow.id = "desktopModeMenuRow";
      modeMenuRow.className = "desktop-menu-mode-row desktop-menu-only-mobile";
      modeMenuRow.hidden = true;
      modeMenuRow.setAttribute("role", "group");
      modeMenuRow.setAttribute("aria-label", "Режим агента");

      const modeMenuLabel = document.createElement("span");
      modeMenuLabel.className = "desktop-menu-mode-label";
      modeMenuLabel.textContent = "Режим";

      const modeMenuSeg = document.createElement("div");
      modeMenuSeg.className = "desktop-menu-mode-seg";

      modeMenuActBtn = document.createElement("button");
      modeMenuActBtn.type = "button";
      modeMenuActBtn.className = "desktop-mode-btn is-active";
      modeMenuActBtn.textContent = "Действие";
      modeMenuActBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        setAgentMode("act");
      });

      modeMenuPlanBtn = document.createElement("button");
      modeMenuPlanBtn.type = "button";
      modeMenuPlanBtn.className = "desktop-mode-btn";
      modeMenuPlanBtn.textContent = "План";
      modeMenuPlanBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        setAgentMode("plan");
      });

      modeMenuSeg.append(modeMenuActBtn, modeMenuPlanBtn);
      modeMenuRow.append(modeMenuLabel, modeMenuSeg);

      rulesMenuBtn = document.createElement("button");
      rulesMenuBtn.type = "button";
      rulesMenuBtn.id = "desktopRulesMenuBtn";
      rulesMenuBtn.className = "tool-chip composer-menu-item desktop-menu-only-mobile";
      rulesMenuBtn.hidden = true;
      rulesMenuBtn.title = "Правила и память проекта (AGENTS.md)";
      rulesMenuBtn.innerHTML =
        `<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>` +
        `<span class="tool-chip-label">Правила проекта</span>`;
      onBusyClick(rulesMenuBtn, (e) => {
        e.stopPropagation();
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        return openProjectRulesModal();
      });

      skillsMenuBtn = document.createElement("button");
      skillsMenuBtn.type = "button";
      skillsMenuBtn.id = "desktopSkillsMenuBtn";
      skillsMenuBtn.className = "tool-chip composer-menu-item desktop-menu-only-mobile";
      skillsMenuBtn.hidden = true;
      skillsMenuBtn.title = "Быстрые навыки агента и свои сценарии";
      skillsMenuBtn.innerHTML =
        `<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>` +
        `<span class="tool-chip-label">Навыки</span>`;
      skillsMenuBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        menu.classList.remove("is-open");
        const plus = document.getElementById("mobileToolsBtn");
        if (plus) plus.setAttribute("aria-expanded", "false");
        if (trustPopover) trustPopover.hidden = true;
        if (skillsPopover) openSkillsPopover(false);
      });

      const toolsDivider = document.getElementById("composerMenuToolsDivider");
      const compactBtn = document.getElementById("compactChatBtn");
      if (toolsDivider) {
        menu.insertBefore(menuAgentDivider, toolsDivider);
        menu.insertBefore(modeMenuRow, toolsDivider);
        menu.insertBefore(rulesMenuBtn, toolsDivider);
        menu.insertBefore(skillsMenuBtn, toolsDivider);
      } else if (compactBtn) {
        menu.insertBefore(menuAgentDivider, compactBtn);
        menu.insertBefore(modeMenuRow, compactBtn);
        menu.insertBefore(rulesMenuBtn, compactBtn);
        menu.insertBefore(skillsMenuBtn, compactBtn);
      } else {
        menu.append(menuAgentDivider, modeMenuRow, rulesMenuBtn, skillsMenuBtn);
      }
    }

    // 2. Add compact folder / GitHub chips + trust mode pill + skills button inside .composer-active-chips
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
      onBusyClick(openBtn, pickFolder);

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "desktop-folder-chip-clear";
      clearBtn.setAttribute("aria-label", "Отключить рабочую папку");
      clearBtn.title = "Выключить режим агента";
      clearBtn.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">` +
        `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      onBusyClick(clearBtn, (e) => {
        e.stopPropagation();
        return clearFolder();
      });

      folderChip.append(openBtn, clearBtn);

      trustBtn = document.createElement("button");
      trustBtn.type = "button";
      trustBtn.id = "desktopTrustBtn";
      trustBtn.className = "desktop-trust-btn";
      trustBtn.hidden = true;
      trustBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (skillsPopover) skillsPopover.hidden = true;
        if (!trustPopover) return;
        if (trustPopover.hidden) openTrustPopover();
        else trustPopover.hidden = true;
      });

      skillsBtn = document.createElement("button");
      skillsBtn.type = "button";
      skillsBtn.id = "desktopSkillsBtn";
      skillsBtn.className = "desktop-skills-btn";
      skillsBtn.hidden = true;
      skillsBtn.title = "Быстрые навыки агента и свои сценарии";
      skillsBtn.textContent = "Навыки";
      skillsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (trustPopover) trustPopover.hidden = true;
        if (!skillsPopover) return;
        if (skillsPopover.hidden) openSkillsPopover(false);
        else skillsPopover.hidden = true;
      });

      modeSegWrap = document.createElement("div");
      modeSegWrap.id = "desktopModeSeg";
      modeSegWrap.className = "desktop-mode-seg";
      modeSegWrap.hidden = true;
      modeSegWrap.setAttribute("role", "group");
      modeSegWrap.setAttribute("aria-label", "Режим агента");

      modeActBtn = document.createElement("button");
      modeActBtn.type = "button";
      modeActBtn.className = "desktop-mode-btn is-active";
      modeActBtn.textContent = "Действие";
      modeActBtn.title = "Агент сразу выполняет правки и команды";
      modeActBtn.addEventListener("click", () => setAgentMode("act"));

      modePlanBtn = document.createElement("button");
      modePlanBtn.type = "button";
      modePlanBtn.className = "desktop-mode-btn";
      modePlanBtn.textContent = "План";
      modePlanBtn.title = "Только чтение: сначала план, потом выполнение";
      modePlanBtn.addEventListener("click", () => setAgentMode("plan"));

      modeSegWrap.append(modeActBtn, modePlanBtn);

      rulesBtn = document.createElement("button");
      rulesBtn.type = "button";
      rulesBtn.id = "desktopRulesBtn";
      rulesBtn.className = "desktop-skills-btn";
      rulesBtn.hidden = true;
      rulesBtn.title = "Правила и память проекта (AGENTS.md)";
      rulesBtn.textContent = "Правила";
      onBusyClick(rulesBtn, (e) => {
        e.stopPropagation();
        return openProjectRulesModal();
      });

      mcpChip = document.createElement("button");
      mcpChip.type = "button";
      mcpChip.id = "desktopMcpChip";
      mcpChip.className = "desktop-mcp-chip";
      mcpChip.hidden = true;
      mcpChip.innerHTML =
        `<svg class="desktop-mcp-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>` +
        `<span class="desktop-mcp-chip-dot" aria-hidden="true"></span>` +
        `<span class="desktop-mcp-chip-label">MCP</span>`;
      mcpChip.addEventListener("click", (e) => {
        e.stopPropagation();
        openSettingsSkillsTab();
      });

      githubChip = document.createElement("div");
      githubChip.id = "desktopGithubChip";
      githubChip.className = "desktop-folder-chip";
      githubChip.hidden = true;
      const ghChipOpen = document.createElement("button");
      ghChipOpen.type = "button";
      ghChipOpen.className = "desktop-folder-chip-btn";
      ghChipOpen.innerHTML = GITHUB_ICON_SVG;
      githubChipName = document.createElement("span");
      githubChipName.className = "desktop-folder-chip-name";
      ghChipOpen.appendChild(githubChipName);
      ghChipOpen.addEventListener("click", () => openSettingsSkillsTab());
      const ghChipClear = document.createElement("button");
      ghChipClear.type = "button";
      ghChipClear.className = "desktop-folder-chip-clear";
      ghChipClear.setAttribute("aria-label", "Отключить GitHub");
      ghChipClear.title = "Отключить GitHub-репозиторий";
      ghChipClear.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">` +
        `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      onBusyClick(ghChipClear, (e) => {
        e.stopPropagation();
        return selectGithubRepo("", null);
      });
      githubChip.append(ghChipOpen, ghChipClear);

      planModeBadge = document.createElement("button");
      planModeBadge.type = "button";
      planModeBadge.id = "desktopPlanBadge";
      planModeBadge.className = "desktop-plan-badge";
      planModeBadge.hidden = true;
      planModeBadge.title = "Режим План: только анализ и шаги без правок";
      planModeBadge.setAttribute("aria-label", "Режим План активен. Нажми, чтобы вернуться к Действию");
      planModeBadge.innerHTML =
        `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>` +
        `<rect x="9" y="3" width="6" height="4" rx="1"/>` +
        `<line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="13" y2="16"/></svg>` +
        `<span>План</span>`;
      planModeBadge.addEventListener("click", (e) => {
        e.stopPropagation();
        setAgentMode("act");
      });

      chips.append(folderChip, githubChip, mcpChip, modeSegWrap, planModeBadge, trustBtn, rulesBtn, skillsBtn);
      initMentionAutocomplete();

      const emptyState = document.getElementById("emptyState");
      if (emptyState && !document.getElementById("desktopEmptyFolderBtn")) {
        emptyFolderBtn = document.createElement("button");
        emptyFolderBtn.type = "button";
        emptyFolderBtn.id = "desktopEmptyFolderBtn";
        emptyFolderBtn.className = "desktop-empty-folder-btn";
        emptyFolderBtn.hidden = Boolean(workspace?.path || hasActiveGitHubRepo());
        emptyFolderBtn.innerHTML =
          `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
          `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>` +
          `<span>Открыть папку</span>`;
        onBusyClick(emptyFolderBtn, pickFolder);
        emptyState.appendChild(emptyFolderBtn);
      }

      trustPopover = document.createElement("div");
      trustPopover.className = "desktop-trust-popover";
      trustPopover.hidden = true;
      document.body.appendChild(trustPopover);

      skillsPopover = document.createElement("div");
      skillsPopover.className = "desktop-skills-popover";
      skillsPopover.hidden = true;
      document.body.appendChild(skillsPopover);

      document.addEventListener("click", (e) => {
        if (trustPopover && !trustPopover.hidden && !trustPopover.contains(e.target) && e.target !== trustBtn) {
          trustPopover.hidden = true;
        }
        if (skillsPopover && !skillsPopover.hidden && !skillsPopover.contains(e.target) && e.target !== skillsBtn) {
          skillsPopover.hidden = true;
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          let closed = false;
          if (trustPopover && !trustPopover.hidden) {
            trustPopover.hidden = true;
            closed = true;
          }
          if (skillsPopover && !skillsPopover.hidden) {
            skillsPopover.hidden = true;
            closed = true;
          }
          if (closed) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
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

    // Restore saved workspace if enabled and still valid
    if (loadAgentPrefs().rememberWorkspace) {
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
    }

    // Sync real OS theme on Linux/SteamOS WebKitGTK or Android when user theme is still "auto"
    try {
      const rawSettings = JSON.parse(localStorage.getItem("qchat_settings_v1") || "null");
      const savedTheme = rawSettings?.theme;
      if (savedTheme !== "light" && savedTheme !== "dark") {
        if (androidBridge) {
          const osTheme = androidBridge.getSystemTheme();
          if (osTheme === "dark" && !document.documentElement.dataset.theme) {
            document.documentElement.dataset.theme = "dark";
          }
        } else {
          invoke("get_system_theme")
            .then((osTheme) => {
              if (osTheme === "dark" && !document.documentElement.dataset.theme) {
                document.documentElement.dataset.theme = "dark";
              }
            })
            .catch(() => {});
        }
      }
    } catch {
      // ignore
    }

    // Load platform capabilities (desktop vs android)
    invoke("get_agent_capabilities")
      .then((caps) => {
        if (caps && typeof caps === "object" && caps.platform) {
          agentCapabilities = { ...DEFAULT_AGENT_CAPABILITIES, ...caps };
          rebuildMcpToolMap();
          if (settingsSkillsPane && !settingsSkillsPane.hidden) renderSettingsSkillsTab();
          if (agentCapabilities.platform === "android" && document.body) {
            document.body.classList.add("is-android-app");
            if (rootFolderBtn) rootFolderBtn.hidden = true;
          }
        }
      })
      .catch(() => {});

    // Load cloud GitHub status
    invoke("github_get_status")
      .then((st) => {
        if (st && typeof st === "object") {
          githubStatus = { ...githubStatus, ...st };
          updateDesktopUI();
          if (settingsSkillsPane && !settingsSkillsPane.hidden) renderSettingsSkillsTab();
        }
      })
      .catch(() => {});

    // On Android, auto-select internal projects folder if nothing restored
    if (androidBridge && !workspace && loadAgentPrefs().rememberWorkspace) {
      try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_WORKSPACE) || "null");
        if (!saved?.path) {
          const defPath = androidBridge.getAppProjectsDir();
          if (defPath) {
            invoke("set_workspace_root", { path: defPath })
              .then((info) => {
                workspace = info;
                updateDesktopUI();
              })
              .catch(() => {});
          }
        }
      } catch {
        // ignore
      }
    }

    // Load quick workspace options (Home / Root)
    invoke("get_quick_workspaces")
      .then((list) => {
        if (Array.isArray(list)) quickWorkspaces = list;
      })
      .catch(() => {});

    // Detect local MCP servers (desktop only) and connect saved enabled servers
    if (agentCapabilities.mcpStdio) {
      invoke("mcp_detect_local")
        .then((list) => {
          if (Array.isArray(list)) mcpDetected = list;
        })
        .catch(() => {});
    }
    refreshMcpSnapshot(true);

    updateDesktopUI();
  }

  // Expose pure parser/stripper helpers for automated tests
  window.__AEZAKAMI_AGENT_TOOLS__ = {
    parseXmlToolCalls,
    stripToolCallMarkup,
    formatNormalizedToolCalls,
    findSkillTokenRanges,
    expandSkillTokensInText,
  };

  hookSendChat();
  if (typeof document !== "undefined") injectAgentBrandMark();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectDesktopControls);
  } else {
    injectDesktopControls();
  }
})();
