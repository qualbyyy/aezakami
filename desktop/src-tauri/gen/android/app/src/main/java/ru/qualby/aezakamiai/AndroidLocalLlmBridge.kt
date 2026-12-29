package ru.qualby.aezakamiai

import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.util.concurrent.Executors

class AndroidLocalLlmBridge(
  private val activity: MainActivity,
  private val downloader: LocalModelDownloader,
  private val bridgeServer: LocalOpenAiBridgeServer,
) {
  private val warmupExecutor = Executors.newSingleThreadExecutor()

  @JavascriptInterface
  fun isAvailable(): Boolean = true

  @JavascriptInterface
  fun getBridgeInfo(): String {
    bridgeServer.start()
    return JSONObject()
      .put("platform", "android")
      .put("engine", "litert-lm")
      .put("baseUrl", bridgeServer.getBaseUrl())
      .put("apiKey", bridgeServer.authToken)
      .toString()
  }

  @JavascriptInterface
  fun getStateJson(): String {
    val appCtx = activity.applicationContext
    val models = LocalModelCatalog.toJsonArray(
      appCtx,
      downloader.getSnapshots(),
      LiteRtLocalEngine.getLoadedModelId(),
    )
    return JSONObject()
      .put("platform", "android")
      .put("engine", "litert-lm")
      .put("baseUrl", bridgeServer.getBaseUrl())
      .put("hasHfToken", downloader.hasHfToken())
      .put("storage", LocalModelCatalog.getStorageStats(appCtx))
      .put("runtime", LiteRtLocalEngine.getStatusJson(appCtx))
      .put("models", models)
      .toString()
  }

  @JavascriptInterface
  fun startDownload(modelId: String): Boolean {
    activity.runOnUiThread { activity.ensureNotificationPermission() }
    return downloader.startDownload(modelId.trim())
  }

  @JavascriptInterface
  fun pauseDownload(modelId: String): Boolean {
    return downloader.pauseDownload(modelId.trim())
  }

  @JavascriptInterface
  fun cancelDownload(modelId: String): Boolean {
    return downloader.cancelDownload(modelId.trim())
  }

  @JavascriptInterface
  fun deleteModel(modelId: String): Boolean {
    val clean = modelId.trim()
    if (LiteRtLocalEngine.getLoadedModelId() == clean) {
      LiteRtLocalEngine.cancelActiveGeneration()
      LiteRtLocalEngine.unload("model_deleted")
    }
    return downloader.deleteModel(clean)
  }

  @JavascriptInterface
  fun unloadModel(): Boolean {
    LiteRtLocalEngine.cancelActiveGeneration()
    LiteRtLocalEngine.unload("user_request")
    return true
  }

  @JavascriptInterface
  fun setPreferredBackend(backend: String): Boolean {
    LiteRtLocalEngine.setPreferredBackend(activity.applicationContext, backend)
    return true
  }

  @JavascriptInterface
  fun setContextLimit(tokens: Int): Boolean {
    LiteRtLocalEngine.setContextOverrideTokens(activity.applicationContext, tokens)
    return true
  }

  @JavascriptInterface
  fun setHfToken(token: String): Boolean {
    downloader.setHfToken(token)
    return true
  }

  @JavascriptInterface
  fun warmupModel(modelId: String): Boolean {
    val clean = modelId.trim()
    if (clean.isEmpty()) return false
    warmupExecutor.execute {
      try {
        LiteRtLocalEngine.ensureModelLoaded(activity.applicationContext, clean)
      } catch (_: Exception) {
      }
    }
    return true
  }
}
