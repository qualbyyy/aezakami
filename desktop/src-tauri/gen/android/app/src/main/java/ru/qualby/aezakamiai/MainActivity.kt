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
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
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
import java.io.EOFException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

class MainActivity : TauriActivity() {
  private var attachedWebView: WebView? = null
  private lateinit var localBridgeServer: LocalOpenAiBridgeServer
  private lateinit var localDownloader: LocalModelDownloader
  @Volatile private var lastTopDp: Float = 0f
  @Volatile private var lastBottomDp: Float = 0f
  @Volatile private var lastLeftDp: Float = 0f
  @Volatile private var lastRightDp: Float = 0f
  @Volatile private var lastImeDp: Float = 0f

  private val dictation by lazy { AndroidDictation(applicationContext, ::deliverDictationEvent) }
  @Volatile private var piperTts: AndroidPiperTts? = null
  private val piperLock = Any()
  private var speechOutput: AndroidSpeechOutput? = null
  private var dictationPermissionRequest: Pair<String, String>? = null
  private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    val (request, language) = dictationPermissionRequest ?: return@registerForActivityResult
    dictationPermissionRequest = null
    if (granted) dictation.start(request, language)
    else deliverDictationEvent(request, "permission", "")
  }

  private fun deliverDictationEvent(request: String, event: String, text: String) {
    val webView = attachedWebView ?: return
    val arguments = listOf(request, event, text).joinToString(",") { JSONObject.quote(it) }
    webView.post { webView.evaluateJavascript("window.__aezAndroidDictationEvent?.($arguments)", null) }
  }

  fun getDictationLanguages(): String = dictation.languages()

  private fun deliverSpeechEvent(id: String, event: String) {
    val webView = attachedWebView ?: return
    val args = listOf(id, event).joinToString(",") { JSONObject.quote(it) }
    webView.post { webView.evaluateJavascript("window.__aezAndroidSpeechEvent?.($args)", null) }
  }

  private fun deliverPiperEvent(request: String, event: String, data: String) {
    val webView = attachedWebView ?: return
    val args = listOf(request, event, data).joinToString(",") { JSONObject.quote(it) }
    webView.post { webView.evaluateJavascript("window.__aezAndroidPiperEvent?.($args)", null) }
  }

  private fun ensurePiperTts(): AndroidPiperTts {
    piperTts?.let { return it }
    synchronized(piperLock) {
      return piperTts ?: AndroidPiperTts(applicationContext, ::deliverSpeechEvent, ::deliverPiperEvent).also { piperTts = it }
    }
  }

  private fun ensureSpeechOutput(): AndroidSpeechOutput {
    return speechOutput ?: AndroidSpeechOutput(applicationContext, ::deliverSpeechEvent).also { speechOutput = it }
  }

  fun getPiperVoices(): String = ensurePiperTts().packsJson()
  fun downloadPiperVoice(request: String, language: String) = ensurePiperTts().download(request, language)
  fun deletePiperVoice(language: String): Boolean = ensurePiperTts().deletePack(language)

  fun speakText(request: String, text: String, language: String, offline: Boolean) {
    runOnUiThread {
      val trimmed = text.take(32_000)
      val piper = ensurePiperTts()
      if (piper.isInstalled(language)) {
        speechOutput?.stop()
        if (piper.speak(request, trimmed, language, append = false)) return@runOnUiThread
      }
      piper.stop()
      ensureSpeechOutput().start(request, trimmed, language, offline)
    }
  }

  fun enqueueSpeech(request: String, text: String, language: String, offline: Boolean) {
    runOnUiThread {
      val trimmed = text.take(32_000)
      val piper = ensurePiperTts()
      if (piper.isInstalled(language)) {
        speechOutput?.stop()
        if (piper.speak(request, trimmed, language, append = true)) return@runOnUiThread
      }
      piper.stop()
      ensureSpeechOutput().enqueue(request, trimmed, language, offline)
    }
  }

  fun stopSpeech() {
    runOnUiThread {
      piperTts?.stop()
      speechOutput?.stop()
    }
  }

  fun downloadDictation(request: String, language: String) = dictation.download(request, language)

  fun startDictation(request: String, language: String) {
    when {
      ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ->
        dictation.start(request, language)
      dictationPermissionRequest != null -> deliverDictationEvent(request, "busy", "")
      else -> {
        dictationPermissionRequest = request to language
        microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
      }
    }
  }

  fun stopDictation(request: String, cancelled: Boolean) {
    if (dictationPermissionRequest?.first == request) dictationPermissionRequest = null
    dictation.stop(request, cancelled)
  }

  private val importExecutor = Executors.newSingleThreadExecutor()

  private class PdfPreviewSession(
    val file: File,
    val pfd: ParcelFileDescriptor,
    val renderer: PdfRenderer,
  )
  private val pdfSessions = ConcurrentHashMap<String, PdfPreviewSession>()
  private val pdfLock = Any()

  fun openPdfPreview(base64Data: String): String {
    synchronized(pdfLock) {
      return try {
        val trimmed = base64Data.trim()
        val commaIdx = if (trimmed.startsWith("data:", ignoreCase = true)) trimmed.indexOf(',') else -1
        val payload = if (commaIdx >= 0) trimmed.substring(commaIdx + 1) else trimmed
        if (payload.isEmpty() || payload.length > 35 * 1024 * 1024) return ""
        val bytes = Base64.decode(payload, Base64.DEFAULT)
        if (bytes.isEmpty() || bytes.size > 25 * 1024 * 1024) return ""

        // Keep at most 2 active PDF sessions in memory
        while (pdfSessions.size >= 2) {
          val oldestKey = pdfSessions.keys.firstOrNull() ?: break
          closePdfPreviewLocked(oldestKey)
        }

        val tempFile = File.createTempFile("aez-pdf-", ".pdf", cacheDir)
        tempFile.writeBytes(bytes)
        val pfd = ParcelFileDescriptor.open(tempFile, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = try {
          PdfRenderer(pfd)
        } catch (e: Exception) {
          runCatching { pfd.close() }
          runCatching { tempFile.delete() }
          throw e
        }
        val id = UUID.randomUUID().toString()
        pdfSessions[id] = PdfPreviewSession(tempFile, pfd, renderer)
        JSONObject()
          .put("id", id)
          .put("pageCount", renderer.pageCount)
          .toString()
      } catch (_: Exception) {
        ""
      }
    }
  }

  fun renderPdfPage(sessionId: String, pageIndex: Int, targetWidthPx: Int): String {
    synchronized(pdfLock) {
      val session = pdfSessions[sessionId] ?: return ""
      if (pageIndex < 0 || pageIndex >= session.renderer.pageCount) return ""
      return try {
        session.renderer.openPage(pageIndex).use { page ->
          val srcW = page.width.coerceAtLeast(1)
          val srcH = page.height.coerceAtLeast(1)
          val dstW = targetWidthPx.coerceIn(320, 1440)
          val dstH = ((srcH.toFloat() / srcW.toFloat()) * dstW).toInt().coerceIn(240, 2400)
          val bitmap = Bitmap.createBitmap(dstW, dstH, Bitmap.Config.ARGB_8888)
          try {
            Canvas(bitmap).drawColor(Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            val baos = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 88, baos)
            "data:image/jpeg;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
          } finally {
            bitmap.recycle()
          }
        }
      } catch (_: Exception) {
        ""
      }
    }
  }

  private fun closePdfPreviewLocked(sessionId: String) {
    val session = pdfSessions.remove(sessionId) ?: return
    runCatching { session.renderer.close() }
    runCatching { session.pfd.close() }
    runCatching { session.file.delete() }
  }

  fun closePdfPreview(sessionId: String) {
    synchronized(pdfLock) {
      closePdfPreviewLocked(sessionId)
    }
  }

  private fun closeAllPdfPreviews() {
    synchronized(pdfLock) {
      for (key in pdfSessions.keys.toList()) {
        closePdfPreviewLocked(key)
      }
    }
  }

  private var mediaPickerRequest: String? = null
  private val mediaPickerLauncher = registerForActivityResult(
    ActivityResultContracts.PickMultipleVisualMedia(8)
  ) { uris ->
    val request = mediaPickerRequest ?: return@registerForActivityResult
    mediaPickerRequest = null
    val media = localBridgeServer.registerPickedMedia(uris.take(8))
    deliverPickedMedia(request, media, if (uris.isNotEmpty() && media.length() == 0) "unavailable" else "")
  }

  private fun deliverPickedMedia(request: String, media: JSONArray, error: String = "") {
    attachedWebView?.evaluateJavascript(
      "window.__aezAndroidMediaPicked?.(${JSONObject.quote(request)},$media,${JSONObject.quote(error)})",
      null,
    )
  }

  fun launchMediaPicker(request: String) {
    if (mediaPickerRequest != null) {
      deliverPickedMedia(request, JSONArray(), "busy")
      return
    }
    mediaPickerRequest = request
    try {
      mediaPickerLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
    } catch (_: Exception) {
      mediaPickerRequest = null
      deliverPickedMedia(request, JSONArray(), "unavailable")
    }
  }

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
      var temporary: File? = null
      try {
        val metadata = contentResolver.query(
          uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null,
        )?.use { cursor ->
          if (!cursor.moveToFirst()) return@use null
          val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          val size = cursor.getColumnIndex(OpenableColumns.SIZE)
          Pair(if (name >= 0) cursor.getString(name) else null, if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size) else null)
        }
        val displayName = metadata?.first ?: uri.lastPathSegment.orEmpty().substringAfterLast('/')
        val extension = displayName.substringAfterLast('.', "").lowercase()
        if (extension !in setOf("gguf", "litertlm")) {
          notifyLocalLlmEvent("model_import_error:unsupported_format")
          return@execute
        }
        val stem = displayName.substringBeforeLast('.').replace(Regex("""[^\p{L}\p{N}._-]"""), "_")
          .trim('.', '_').take(60).ifBlank { "model" }
        val modelsDir = LocalModelCatalog.getModelsDir(applicationContext)
        if (metadata?.second?.let { it > modelsDir.usableSpace } == true) {
          notifyLocalLlmEvent("model_import_error:no_space")
          return@execute
        }
        val targetFile = generateSequence(0) { it + 1 }.map { index ->
          File(modelsDir, if (index == 0) "$stem.$extension" else "${stem}_$index.$extension")
        }.first { !it.exists() }
        val part = File.createTempFile("model-import-", ".part", modelsDir)
        temporary = part
        notifyLocalLlmEvent("model_import_started")

        contentResolver.openInputStream(uri)?.buffered()?.use { input ->
          val header = ByteArray(4) {
            val byte = input.read()
            if (byte == -1) throw EOFException("Incomplete model header")
            byte.toByte()
          }
          if (extension == "gguf" && String(header, Charsets.US_ASCII) != "GGUF") {
            throw IllegalArgumentException("Invalid GGUF magic")
          }
          FileOutputStream(part).buffered().use { output ->
            output.write(header)
            input.copyTo(output, bufferSize = 256 * 1024)
          }
        } ?: throw IllegalStateException("Unable to open model")
        val declaredSize = metadata?.second
        if (declaredSize != null && declaredSize > 0 && part.length() != declaredSize) {
          throw EOFException("Incomplete model file")
        }
        if (extension == "gguf" && part.length() < 24) throw EOFException("Incomplete GGUF header")
        Files.move(part.toPath(), targetFile.toPath(), StandardCopyOption.ATOMIC_MOVE)
        notifyLocalLlmEvent("model_imported")
      } catch (_: Exception) {
        notifyLocalLlmEvent("model_import_error")
      } finally {
        temporary?.delete()
      }
    }
  }

  private val stopReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action != AgentForegroundService.ACTION_STOP_REQUESTED) return
      val cancelLocalGeneration = {
        LiteRtLocalEngine.cancelActiveGeneration()
        LlamaCppLocalEngine.cancelActiveGeneration()
      }
      val webView = attachedWebView
      if (webView == null) {
        cancelLocalGeneration()
      } else {
        // Mark the run as stopped in the WebView before the local stream closes.
        webView.evaluateJavascript(
          "window.__AEZAKAMI_ANDROID_STOP_AGENT__?.()"
        ) { cancelLocalGeneration() }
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

  override fun onStop() {
    dictation.stop(cancelled = true)
    stopSpeech()
    super.onStop()
  }

  override fun onDestroy() {
    closeAllPdfPreviews()
    dictation.close()
    speechOutput?.close()
    importExecutor.shutdown()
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

  private var requestedNotifications = false

  fun ensureNotificationPermission() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
      if (!granted && !requestedNotifications) {
        requestedNotifications = true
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
  fun speakText(request: String, text: String, language: String, offline: Boolean) {
    activity.runOnUiThread { activity.speakText(request, text, language, offline) }
  }

  @JavascriptInterface
  fun enqueueSpeech(request: String, text: String, language: String, offline: Boolean) {
    activity.runOnUiThread { activity.enqueueSpeech(request, text, language, offline) }
  }

  @JavascriptInterface
  fun stopSpeech() { activity.runOnUiThread { activity.stopSpeech() } }

  @JavascriptInterface
  fun getPiperVoices(): String = activity.getPiperVoices()

  @JavascriptInterface
  fun downloadPiperVoice(request: String, language: String) {
    activity.runOnUiThread { activity.downloadPiperVoice(request, language) }
  }

  @JavascriptInterface
  fun deletePiperVoice(language: String): Boolean = activity.deletePiperVoice(language)

  @JavascriptInterface
  fun dictationLanguages(): String = activity.getDictationLanguages()

  @JavascriptInterface
  fun downloadDictation(request: String, language: String) {
    activity.runOnUiThread { activity.downloadDictation(request, language) }
  }

  @JavascriptInterface
  fun startDictation(request: String, language: String) {
    activity.runOnUiThread { activity.startDictation(request, language) }
  }

  @JavascriptInterface
  fun stopDictation(request: String, cancelled: Boolean) {
    activity.runOnUiThread { activity.stopDictation(request, cancelled) }
  }

  @JavascriptInterface
  fun pickMedia(request: String) {
    if (request.length in 1..64) activity.runOnUiThread { activity.launchMediaPicker(request) }
  }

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
  fun openPdfPreview(base64Data: String): String = activity.openPdfPreview(base64Data)

  @JavascriptInterface
  fun renderPdfPage(sessionId: String, pageIndex: Int, targetWidthPx: Int): String =
    activity.renderPdfPage(sessionId, pageIndex, targetWidthPx)

  @JavascriptInterface
  fun closePdfPreview(sessionId: String) = activity.closePdfPreview(sessionId)

  @JavascriptInterface
  fun openBase64File(base64Data: String, filename: String, mimeType: String): Boolean {
    return try {
      val maxBytes = 25 * 1024 * 1024
      val trimmed = base64Data.trim()
      val commaIdx = if (trimmed.startsWith("data:", ignoreCase = true)) trimmed.indexOf(',') else -1
      val payload = if (commaIdx >= 0) trimmed.substring(commaIdx + 1) else trimmed
      if (payload.isEmpty() || payload.length > 35 * 1024 * 1024) return false

      val bytes = Base64.decode(payload, Base64.DEFAULT)
      if (bytes.isEmpty() || bytes.size > maxBytes) return false

      val rawCleanName = filename
        .replace(Regex("[^\\p{L}\\p{N}._ -]"), "_")
        .replace(Regex("\\s+"), " ")
        .trim(' ', '.')
        .ifBlank { "document.bin" }
      val ext = rawCleanName.substringAfterLast('.', "").lowercase().take(12)
      val baseStem = if (rawCleanName.contains('.')) rawCleanName.substringBeforeLast('.') else rawCleanName
      val cleanName = if (ext.isNotEmpty() && rawCleanName.contains('.')) {
        "${baseStem.take(64).ifBlank { "document" }}.$ext"
      } else {
        baseStem.take(64).ifBlank { "document.bin" }
      }
      val resolvedMime = mimeType.trim().ifBlank {
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
      }

      // Clean stale temp preview files older than 30 minutes
      val cutoff = System.currentTimeMillis() - 30L * 60L * 1000L
      activity.cacheDir.listFiles()?.forEach { f ->
        if (f.isFile && f.name.startsWith("aez-open-") && f.lastModified() < cutoff) {
          runCatching { f.delete() }
        }
      }

      val file = File(activity.cacheDir, "aez-open-${System.currentTimeMillis()}-$cleanName")
      file.writeBytes(bytes)
      val uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        file
      )
      val viewIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, resolvedMime)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.runOnUiThread {
        try {
          activity.startActivity(Intent.createChooser(viewIntent, cleanName).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          })
        } catch (_: Exception) {
          try {
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
              type = resolvedMime
              putExtra(Intent.EXTRA_STREAM, uri)
              addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(Intent.createChooser(sendIntent, cleanName).apply {
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            })
          } catch (_: Exception) {
          }
        }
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
  fun startAgentService(text: String): Boolean {
    return try {
      val intent = Intent(activity, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_START
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_AGENT)
        putExtra(AgentForegroundService.EXTRA_TEXT, text.ifBlank { "Выполняет задачу…" })
      }
      ContextCompat.startForegroundService(activity, intent)
      activity.runOnUiThread { activity.ensureNotificationPermission() }
      true
    } catch (error: RuntimeException) {
      Log.w("AezakamiAgent", "Could not start the agent foreground service", error)
      false
    }
  }

  @JavascriptInterface
  fun notifyAgent(title: String, text: String) {
    AgentForegroundService.postAgentNotification(activity, title.take(128), text.take(256))
  }

  @JavascriptInterface
  fun stopAgentService() {
    try {
      val intent = Intent(activity, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_STOP
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_AGENT)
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
