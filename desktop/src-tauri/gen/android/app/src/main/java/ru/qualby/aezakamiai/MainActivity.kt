package ru.qualby.aezakamiai

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import java.io.FileOutputStream
import java.util.concurrent.Executors
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ContentInfoCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

class MainActivity : TauriActivity() {
  private var attachedWebView: WebView? = null
  private lateinit var localBridgeServer: LocalOpenAiBridgeServer
  private lateinit var localDownloader: LocalModelDownloader
  @Volatile private var lastTopDp: Float = 0f
  @Volatile private var lastBottomDp: Float = 0f
  @Volatile private var lastLeftDp: Float = 0f
  @Volatile private var lastRightDp: Float = 0f
  @Volatile private var lastImeDp: Float = 0f

  private val importExecutor = Executors.newSingleThreadExecutor()

  private val modelFilePickerLauncher = registerForActivityResult(
    ActivityResultContracts.OpenDocument()
  ) { uri: Uri? ->
    if (uri != null) {
      importModelFromUri(uri)
    }
  }

  fun launchLocalModelPicker() {
    try {
      modelFilePickerLauncher.launch(arrayOf("*/*"))
    } catch (_: Exception) {
      notifyLocalLlmEvent("model_import_error")
    }
  }

  private fun importModelFromUri(uri: Uri) {
    importExecutor.execute {
      try {
        var displayName = "imported_model.gguf"
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) {
              val raw = cursor.getString(idx)
              if (!raw.isNullOrBlank()) displayName = raw
            }
          }
        }
        val safeName = displayName.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val isGguf = safeName.endsWith(".gguf", ignoreCase = true)
        val isLitert = safeName.endsWith(".litertlm", ignoreCase = true)
        if (!isGguf && !isLitert) {
          notifyLocalLlmEvent("model_import_error:unsupported_format")
          return@execute
        }

        val modelsDir = LocalModelCatalog.getModelsDir(applicationContext)
        val tmpFile = File(modelsDir, "$safeName.import.part")
        val targetFile = File(modelsDir, safeName)
        notifyLocalLlmEvent("model_import_started")

        contentResolver.openInputStream(uri)?.use { input ->
          val header = ByteArray(4)
          val hdrRead = input.read(header)
          if (hdrRead < 4) {
            throw IllegalArgumentException("Файл слишком маленький")
          }
          if (isGguf) {
            val magic = String(header, Charsets.US_ASCII)
            if (magic != "GGUF") {
              throw IllegalArgumentException("Файл не является корректным GGUF")
            }
          }
          FileOutputStream(tmpFile).use { out ->
            out.write(header, 0, hdrRead)
            val buf = ByteArray(1024 * 1024)
            while (true) {
              val n = input.read(buf)
              if (n <= 0) break
              out.write(buf, 0, n)
            }
            out.flush()
          }
        } ?: throw IllegalStateException("Не удалось открыть выбранный файл")

        if (targetFile.exists()) targetFile.delete()
        if (!tmpFile.renameTo(targetFile)) {
          tmpFile.delete()
          throw IllegalStateException("Не удалось сохранить файл модели")
        }
        notifyLocalLlmEvent("model_imported")
      } catch (_: Exception) {
        notifyLocalLlmEvent("model_import_error")
      }
    }
  }

  private val stopReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action == AgentForegroundService.ACTION_STOP_REQUESTED) {
        LiteRtLocalEngine.cancelActiveGeneration()
        LlamaCppLocalEngine.cancelActiveGeneration()
        attachedWebView?.post {
          attachedWebView?.evaluateJavascript(
            "try{if(window.__AEZAKAMI_ANDROID_STOP_AGENT__)window.__AEZAKAMI_ANDROID_STOP_AGENT__();}catch(_){}",
            null
          )
        }
      }
    }
  }

  private fun notifyLocalLlmEvent(eventName: String) {
    val wv = attachedWebView ?: return
    val escaped = JSONObject.quote(eventName)
    wv.post {
      wv.evaluateJavascript(
        "try{if(window.__AEZAKAMI_LOCAL_LLM_EVENT__)window.__AEZAKAMI_LOCAL_LLM_EVENT__($escaped);}catch(_){}",
        null
      )
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    localBridgeServer = LocalOpenAiBridgeServer(applicationContext)
    localBridgeServer.start()
    localDownloader = LocalModelDownloader(applicationContext) { ev ->
      notifyLocalLlmEvent(ev)
    }
    LiteRtLocalEngine.setStateListener { ev ->
      notifyLocalLlmEvent(ev)
    }
    LlamaCppLocalEngine.setStateListener { ev ->
      notifyLocalLlmEvent(ev)
    }
    syncSystemBarsAppearance(isSystemNightMode())

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = attachedWebView
        if (wv == null) {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
          return
        }
        wv.evaluateJavascript(
          "try{window.__AEZAKAMI_ANDROID_BACK__?Boolean(window.__AEZAKAMI_ANDROID_BACK__()):false}catch(_){false}"
        ) { result ->
          if (result != "true") {
            moveTaskToBack(true)
          }
        }
      }
    })

    val filter = IntentFilter(AgentForegroundService.ACTION_STOP_REQUESTED)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      registerReceiver(stopReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("DEPRECATION")
      registerReceiver(stopReceiver, filter)
    }
  }

  override fun onResume() {
    super.onResume()
    attachedWebView?.let { wv ->
      ViewCompat.requestApplyInsets(wv)
      pushInsetsToWebView(wv)
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    syncSystemBarsAppearance((newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)
    attachedWebView?.let { wv ->
      ViewCompat.requestApplyInsets(wv)
    }
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    LiteRtLocalEngine.onTrimMemory(level)
    LlamaCppLocalEngine.onTrimMemory(level)
  }

  override fun onDestroy() {
    LiteRtLocalEngine.setStateListener(null)
    LiteRtLocalEngine.cancelActiveGeneration()
    LiteRtLocalEngine.unload("activity_destroy")
    LlamaCppLocalEngine.setStateListener(null)
    LlamaCppLocalEngine.cancelActiveGeneration()
    LlamaCppLocalEngine.unload("activity_destroy")
    if (::localBridgeServer.isInitialized) {
      localBridgeServer.stop()
    }
    try {
      unregisterReceiver(stopReceiver)
    } catch (_: Exception) {
    }
    super.onDestroy()
  }

  private fun isSystemNightMode(): Boolean {
    return (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
  }

  fun syncSystemBarsAppearance(isDark: Boolean) {
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.isAppearanceLightStatusBars = !isDark
    controller.isAppearanceLightNavigationBars = !isDark
  }

  fun getInsetsJson(): String {
    return JSONObject()
      .put("top", lastTopDp.toDouble())
      .put("bottom", lastBottomDp.toDouble())
      .put("left", lastLeftDp.toDouble())
      .put("right", lastRightDp.toDouble())
      .put("ime", lastImeDp.toDouble())
      .toString()
  }

  private fun pushInsetsToWebView(webView: WebView) {
    val js =
      "try{" +
      "var r=document.documentElement.style;" +
      "r.setProperty('--android-inset-top','${lastTopDp}px');" +
      "r.setProperty('--android-inset-bottom','${lastBottomDp}px');" +
      "r.setProperty('--android-inset-left','${lastLeftDp}px');" +
      "r.setProperty('--android-inset-right','${lastRightDp}px');" +
      "r.setProperty('--android-ime-bottom','${lastImeDp}px');" +
      "if(document.body){document.body.classList.add('is-android-app');document.body.classList.toggle('has-android-ime',${lastImeDp}>1);}" +
      "if(window.__AEZAKAMI_ANDROID_INSETS_CHANGED__)window.__AEZAKAMI_ANDROID_INSETS_CHANGED__(${getInsetsJson()});" +
      "}catch(_){}"
    webView.post { webView.evaluateJavascript(js, null) }
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    attachedWebView = webView
    webView.isHorizontalScrollBarEnabled = false
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    webView.addJavascriptInterface(AndroidAgentBridge(this), "AndroidAgentBridge")
    webView.addJavascriptInterface(
      AndroidLocalLlmBridge(this, localDownloader, localBridgeServer),
      "AndroidLocalLlmBridge"
    )

    ViewCompat.setOnReceiveContentListener(webView, arrayOf("image/*", "text/*")) { _, payload ->
      val clip = payload.clip
      if (clip.itemCount <= 0) return@setOnReceiveContentListener payload
      val item = clip.getItemAt(0)
      val uri = item.uri
      if (uri != null) {
        val mime = (contentResolver.getType(uri) ?: "image/png").lowercase()
        if (mime.startsWith("image/")) {
          val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: "png"
          val filename = "clipboard-${System.currentTimeMillis()}.$ext"
          Thread {
            try {
              contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16384)
                var total = 0
                val maxBytes = 15 * 1024 * 1024
                while (true) {
                  val read = input.read(buf)
                  if (read <= 0) break
                  total += read
                  if (total > maxBytes) return@Thread
                  out.write(buf, 0, read)
                }
                val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
                val js =
                  "try{if(window.__AEZAKAMI_ANDROID_PASTE_IMAGE__)window.__AEZAKAMI_ANDROID_PASTE_IMAGE__(${JSONObject.quote(b64)},${JSONObject.quote(mime)},${JSONObject.quote(filename)});}catch(_){}"
                webView.post { webView.evaluateJavascript(js, null) }
              }
            } catch (_: Exception) {
            }
          }.start()
          return@setOnReceiveContentListener null
        }
      }
      if (
        payload.source == ContentInfoCompat.SOURCE_INPUT_METHOD ||
        payload.source == ContentInfoCompat.SOURCE_CLIPBOARD
      ) {
        val text = item.coerceToText(this)?.toString()
        if (!text.isNullOrEmpty()) {
          val js =
            "try{if(window.__AEZAKAMI_ANDROID_PASTE_TEXT__)window.__AEZAKAMI_ANDROID_PASTE_TEXT__(${JSONObject.quote(text)});}catch(_){}"
          webView.post { webView.evaluateJavascript(js, null) }
          return@setOnReceiveContentListener null
        }
      }
      payload
    }

    ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
      val density = v.resources.displayMetrics.density.coerceAtLeast(1f)
      val sysBars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val imeBottomPx = ime.bottom
      lastTopDp = sysBars.top / density
      lastBottomDp = sysBars.bottom / density
      lastLeftDp = sysBars.left / density
      lastRightDp = sysBars.right / density
      lastImeDp = imeBottomPx / density
      webView.post {
        val lp = webView.layoutParams as? ViewGroup.MarginLayoutParams
        if (lp != null && lp.bottomMargin != imeBottomPx) {
          lp.bottomMargin = imeBottomPx
          webView.layoutParams = lp
        }
        pushInsetsToWebView(webView)
      }
      insets
    }
    ViewCompat.requestApplyInsets(webView)
  }

  fun ensureNotificationPermission() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
      if (!granted) {
        ActivityCompat.requestPermissions(
          this,
          arrayOf(Manifest.permission.POST_NOTIFICATIONS),
          2101
        )
      }
    }
  }
}

class AndroidAgentBridge(private val activity: MainActivity) {
  @JavascriptInterface
  fun isAvailable(): Boolean = true

  @JavascriptInterface
  fun performSettingsHaptic() {
    activity.runOnUiThread {
      activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }
  }

  @JavascriptInterface
  fun getAppProjectsDir(): String {
    val dir = File(activity.filesDir, "Проекты агента")
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir.absolutePath
  }

  @JavascriptInterface
  fun hasAllFilesAccess(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      ContextCompat.checkSelfPermission(
        activity,
        Manifest.permission.READ_EXTERNAL_STORAGE
      ) == PackageManager.PERMISSION_GRANTED
    }
  }

  @JavascriptInterface
  fun requestAllFilesAccess(): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
          data = Uri.parse("package:${activity.packageName}")
        }
        activity.startActivity(intent)
      } else {
        ActivityCompat.requestPermissions(
          activity,
          arrayOf(
            Manifest.permission.READ_EXTERNAL_STORAGE,
            Manifest.permission.WRITE_EXTERNAL_STORAGE
          ),
          2102
        )
      }
      true
    } catch (_: Exception) {
      try {
        activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        true
      } catch (_: Exception) {
        false
      }
    }
  }

  @JavascriptInterface
  fun getStorageRoots(): String {
    val arr = JSONArray()
    val internal = JSONObject()
      .put("id", "internal_projects")
      .put("label", "Проекты агента")
      .put("desc", "Внутренняя папка без разрешений")
      .put("path", getAppProjectsDir())
      .put("internal", true)
    arr.put(internal)

    if (hasAllFilesAccess()) {
      val root = Environment.getExternalStorageDirectory()
      val docs = File(root, Environment.DIRECTORY_DOCUMENTS)
      if (!docs.exists()) docs.mkdirs()
      val downloads = File(root, Environment.DIRECTORY_DOWNLOADS)
      if (docs.isDirectory) {
        arr.put(
          JSONObject()
            .put("id", "documents")
            .put("label", "Документы")
            .put("desc", docs.absolutePath)
            .put("path", docs.absolutePath)
            .put("internal", false)
        )
      }
      if (downloads.isDirectory) {
        arr.put(
          JSONObject()
            .put("id", "downloads")
            .put("label", "Загрузки")
            .put("desc", downloads.absolutePath)
            .put("path", downloads.absolutePath)
            .put("internal", false)
        )
      }
      if (root.isDirectory) {
        arr.put(
          JSONObject()
            .put("id", "external_root")
            .put("label", "Внутренняя память")
            .put("desc", root.absolutePath)
            .put("path", root.absolutePath)
            .put("internal", false)
        )
      }
    }
    return arr.toString()
  }

  @JavascriptInterface
  fun saveBase64File(base64Data: String, filename: String, mimeType: String): String {
    return try {
      val maxBytes = 25 * 1024 * 1024
      val trimmed = base64Data.trim()
      val commaIdx = if (trimmed.startsWith("data:", ignoreCase = true)) trimmed.indexOf(',') else -1
      val payload = if (commaIdx >= 0) trimmed.substring(commaIdx + 1) else trimmed
      if (payload.isEmpty() || payload.length > 35 * 1024 * 1024) return ""

      val bytes = Base64.decode(payload, Base64.DEFAULT)
      if (bytes.isEmpty() || bytes.size > maxBytes) return ""

      val cleanName = filename
        .replace(Regex("[^\\p{L}\\p{N}._ -]"), "_")
        .replace(Regex("\\s+"), " ")
        .trim(' ', '.')
        .ifBlank { "download.bin" }
      val safeMime = mimeType.trim().ifBlank { "application/octet-stream" }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        try {
          val resolver = activity.contentResolver
          val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, cleanName)
            put(MediaStore.Downloads.MIME_TYPE, safeMime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
          }
          val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          if (uri != null) {
            try {
              resolver.openOutputStream(uri)?.use { out ->
                out.write(bytes)
                out.flush()
              } ?: throw IllegalStateException("Cannot open output stream")
              values.clear()
              values.put(MediaStore.Downloads.IS_PENDING, 0)
              resolver.update(uri, values, null, null)
              return "Download/$cleanName"
            } catch (e: Exception) {
              try {
                resolver.delete(uri, null, null)
              } catch (_: Exception) {
              }
              throw e
            }
          }
        } catch (_: Exception) {
          // Fall through to legacy/share fallback
        }
      }

      try {
        @Suppress("DEPRECATION")
        val dlDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (dlDir != null && (dlDir.exists() || dlDir.mkdirs()) && dlDir.canWrite()) {
          val dest = File(dlDir, cleanName)
          dest.writeBytes(bytes)
          return "Download/$cleanName"
        }
      } catch (_: Exception) {
        // Fall through to share fallback
      }

      val cacheFile = File(activity.cacheDir, cleanName)
      cacheFile.writeBytes(bytes)
      val shareUri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        cacheFile
      )
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = safeMime
        putExtra(Intent.EXTRA_STREAM, shareUri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(sendIntent, cleanName).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.runOnUiThread {
        activity.startActivity(chooser)
      }
      "shared:$cleanName"
    } catch (_: Exception) {
      ""
    }
  }

  @JavascriptInterface
  fun shareFile(absPath: String): Boolean {
    return try {
      val file = File(absPath)
      if (!file.exists() || !file.isFile) return false
      val uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        file
      )
      val ext = file.extension.lowercase()
      val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(sendIntent, file.name)
      activity.runOnUiThread {
        activity.startActivity(chooser)
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  @JavascriptInterface
  fun openHtmlPreview(html: String, filename: String): Boolean {
    return try {
      if (html.length > 8 * 1024 * 1024) return false
      val safeName = filename
        .replace(Regex("[^a-zA-Z0-9._-]"), "-")
        .ifBlank { "preview.html" }
      val finalName = if (safeName.endsWith(".html", true) || safeName.endsWith(".htm", true)) {
        "aezakami-$safeName"
      } else {
        "aezakami-$safeName.html"
      }
      val file = File(activity.cacheDir, finalName)
      file.writeText(html, Charsets.UTF_8)
      val uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        file
      )
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "text/html")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      val chooser = Intent.createChooser(intent, "Открыть в браузере").apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.runOnUiThread {
        activity.startActivity(chooser)
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  @JavascriptInterface
  fun openExternalUrl(url: String): Boolean {
    val clean = url.trim()
    val lower = clean.lowercase()
    if (!(lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("tg://"))) {
      return false
    }
    return try {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(clean))
      activity.runOnUiThread {
        activity.startActivity(intent)
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  @JavascriptInterface
  fun startAgentService(text: String) {
    try {
      activity.runOnUiThread { activity.ensureNotificationPermission() }
      val intent = Intent(activity, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_START
        putExtra(AgentForegroundService.EXTRA_TEXT, text.ifBlank { "Выполняет задачу…" })
      }
      ContextCompat.startForegroundService(activity, intent)
    } catch (_: Exception) {
    }
  }

  @JavascriptInterface
  fun updateAgentService(text: String) {
    try {
      val intent = Intent(activity, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_UPDATE
        putExtra(AgentForegroundService.EXTRA_TEXT, text.ifBlank { "Выполняет задачу…" })
      }
      activity.startService(intent)
    } catch (_: Exception) {
    }
  }

  @JavascriptInterface
  fun stopAgentService() {
    try {
      val intent = Intent(activity, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_STOP
      }
      activity.startService(intent)
    } catch (_: Exception) {
    }
  }

  @JavascriptInterface
  fun getSystemTheme(): String {
    val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    return if (night == Configuration.UI_MODE_NIGHT_YES) "dark" else "light"
  }

  @JavascriptInterface
  fun getWindowInsets(): String = activity.getInsetsJson()

  @JavascriptInterface
  fun setSystemBarsTheme(isDark: Boolean) {
    activity.runOnUiThread {
      activity.syncSystemBarsAppearance(isDark)
    }
  }
}
