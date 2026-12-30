(function () {
  "use strict";

  const root = document.documentElement;
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  const palettes = {
    material: { name: "Aezakami Material", light: ["#F7F6F2", "#2B4C65"], dark: ["#0E1013", "#A6C8FF"] },
    gruvbox: { name: "Gruvbox", light: ["#FBF1C7", "#8B3813"], dark: ["#24211F", "#F4AD72"] },
    catppuccin: { name: "Catppuccin", light: ["#EFF1F5", "#6630AA"], dark: ["#1E1E2E", "#CBA6F7"] },
    nord: { name: "Nord", light: ["#ECEFF4", "#285774"], dark: ["#232A35", "#96C9DF"] },
  };
  const surfaceRoles = [
    "surface", "surface-container-lowest", "surface-container-low",
    "surface-container", "surface-container-high", "surface-container-highest",
  ];
  const customRoles = [
    ...surfaceRoles, "primary", "primary-hover", "on-primary", "primary-container",
    "on-primary-container", "secondary-container", "secondary-container-hover", "on-secondary-container",
  ];
  const normalizeAccent = (value) => /^#[0-9a-f]{6}$/i.test(value || "") ? value.toUpperCase() : "";

  function channels(hex) {
    return hex.slice(1).match(/../g).map((channel) => parseInt(channel, 16));
  }

  function mix(base, accent, amount) {
    const source = channels(accent);
    return "#" + channels(base).map((channel, index) =>
      Math.round(channel + (source[index] - channel) * amount).toString(16).padStart(2, "0")
    ).join("");
  }

  function luminance(hex) {
    const [red, green, blue] = channels(hex).map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
  }

  function foreground(hex) {
    return luminance(hex) > 0.179 ? "#000000" : "#FFFFFF";
  }

  function readableAccent(accent, surfaces, dark) {
    const target = dark ? "#FFFFFF" : "#000000";
    const backgrounds = surfaces.map((surface) => luminance(surface) + 0.05);
    for (let step = 0; step < 40; step++) {
      const candidate = mix(accent, target, step / 40);
      const ink = luminance(candidate) + 0.05;
      if (backgrounds.every((bg) => Math.max(ink, bg) / Math.min(ink, bg) >= 4.5)) return candidate;
    }
    return target;
  }

  function apply(settings = {}) {
    const mode = ["auto", "light", "dark", "oled"].includes(settings.theme) ? settings.theme : "dark";
    const telegramScheme = window.Telegram?.WebApp?.colorScheme;
    const dark = mode === "dark" || mode === "oled" ||
      (mode === "auto" && (telegramScheme === "dark" || (telegramScheme !== "light" && systemTheme.matches)));
    const scheme = dark ? "dark" : "light";
    const paletteKey = Object.hasOwn(palettes, settings.themePalette) ? settings.themePalette : "material";
    const [base, presetAccent] = palettes[paletteKey][scheme];
    const customAccent = normalizeAccent(settings.themeAccent);
    const accent = customAccent || presetAccent;

    root.dataset.theme = scheme;
    root.dataset.motion = settings.uiMotion === false ? "off" : "on";
    const scale = [0.9, 1, 1.18].includes(settings.chatTextScale) ? settings.chatTextScale : 1;
    root.style.setProperty("--chat-text-scale", String(scale));
    root.dataset.themePalette = paletteKey;

    customRoles.forEach((role) => root.style.removeProperty("--md-" + role));
    let background = base;
    if (customAccent || paletteKey !== "material") {
      background = customAccent
        ? mix(dark ? "#111113" : "#FAF9F9", accent, dark ? 0.12 : 0.10)
        : base;
      const neutral = dark ? "#FFFFFF" : "#1E2030";
      const amounts = [0, -0.04, 0.025, 0.052, 0.085, 0.12];
      const surfaces = amounts.map((amount) => mix(background, amount < 0 ? "#000000" : neutral, Math.abs(amount)));
      surfaceRoles.forEach((role, index) => root.style.setProperty("--md-" + role, surfaces[index]));

      const container = mix(surfaces[3], accent, dark ? 0.28 : 0.23);
      const secondary = mix(surfaces[4], accent, dark ? 0.1 : 0.12);
      if (mode === "oled") surfaces.push("#000000");
      const primary = readableAccent(accent, surfaces, dark);
      const roles = {
        primary,
        "primary-hover": mix(primary, dark ? "#FFFFFF" : "#000000", 0.12),
        "on-primary": foreground(primary),
        "primary-container": container,
        "on-primary-container": foreground(container),
        "secondary-container": secondary,
        "secondary-container-hover": mix(secondary, accent, 0.1),
        "on-secondary-container": foreground(secondary),
      };
      for (const [role, color] of Object.entries(roles)) root.style.setProperty("--md-" + role, color);
    }
    if (mode === "oled") {
      background = "#000000";
      root.style.setProperty("--md-surface", background);
      root.style.setProperty("--md-surface-container-lowest", background);
    }
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      meta.removeAttribute("media");
      meta.setAttribute("content", background);
    });
  }

  window.QChatAppearance = { apply, palettes, normalizeAccent, systemTheme };
  try {
    const settings = JSON.parse(localStorage.getItem("qchat_settings_v1") || "{}");
    root.dataset.thinkBlur = settings.thinkBlur === false ? "off" : "on";
    apply(settings);
  } catch {
    apply();
  }

  // Fail-safe splash dismissal: ensures #appSplash can never spin forever if a script throws.
  if (typeof setTimeout === "function") {
    setTimeout(() => {
      const splash = document.getElementById("appSplash");
      if (!splash || splash.dataset.dismissed === "1") return;
      splash.dataset.dismissed = "1";
      splash.classList.add("is-hidden");
      setTimeout(() => splash.remove(), 320);
    }, 4500);
  }
})();
