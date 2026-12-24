(function () {
  "use strict";
  try {
    var root = document.documentElement;
    var raw = localStorage.getItem("qchat_settings_v1");
    var parsed = raw ? JSON.parse(raw) : null;
    var mode = parsed && (parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "auto") ? parsed.theme : "dark";
    root.dataset.thinkBlur = parsed && parsed.thinkBlur === false ? "off" : "on";
    if (mode === "auto") {
      var tgScheme = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.colorScheme;
      if (tgScheme === "light" || tgScheme === "dark") {
        root.dataset.theme = tgScheme;
      } else {
        delete root.dataset.theme;
      }
    } else {
      root.dataset.theme = mode;
      var hex = mode === "dark" ? "#0E1013" : "#F7F6F2";
      var metas = document.querySelectorAll('meta[name="theme-color"]');
      for (var i = 0; i < metas.length; i++) {
        metas[i].setAttribute("data-orig-media", metas[i].getAttribute("media") || "");
        metas[i].setAttribute("data-orig-content", metas[i].getAttribute("content") || "");
        metas[i].removeAttribute("media");
        metas[i].setAttribute("content", hex);
      }
    }
  } catch (e) {
    // Keep CSS prefers-color-scheme fallback
  }
})();
