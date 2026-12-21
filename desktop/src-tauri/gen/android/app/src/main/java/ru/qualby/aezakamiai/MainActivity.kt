package ru.qualby.aezakamiai

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class MainActivity : TauriActivity() {
  private var attachedWebView: WebView? = null
  private val stopReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action == AgentForegroundService.ACTION_STOP_REQUESTED) {
        attachedWebView?.post {
          attachedWebView?.evaluateJavascript(
            "try{if(window.__AEZAKAMI_ANDROID_STOP_AGENT__)window.__AEZAKAMI_ANDROID_STOP_AGENT__();}catch(_){}",
            null
          )
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val filter = IntentFilter(AgentForegroundService.ACTION_STOP_REQUESTED)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      registerReceiver(stopReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("DEPRECATION")
      registerReceiver(stopReceiver, filter)
    }
  }

  override fun onDestroy() {
    try {
      unregisterReceiver(stopReceiver)
    } catch (_: Exception) {
    }
    super.onDestroy()
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    attachedWebView = webView
    webView.addJavascriptInterface(AndroidAgentBridge(this), "AndroidAgentBridge")

    ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
      val density = v.resources.displayMetrics.density.coerceAtLeast(1f)
      val sysBars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val topDp = (sysBars.top / density)
      val bottomDp = (sysBars.bottom / density)
      val imeDp = (ime.bottom / density)
      val js =
        "document.documentElement.style.setProperty('--android-inset-top','${topDp}px');" +
        "document.documentElement.style.setProperty('--android-inset-bottom','${bottomDp}px');" +
        "document.documentElement.style.setProperty('--android-ime-bottom','${imeDp}px');"
      webView.post { webView.evaluateJavascript(js, null) }
      insets
    }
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
}
