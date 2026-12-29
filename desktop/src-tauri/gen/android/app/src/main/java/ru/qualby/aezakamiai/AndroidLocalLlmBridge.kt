package ru.qualby.aezakamiai

import android.webkit.JavascriptInterface
import org.json.JSONArray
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
      .put("engine", "litert-lm+llama-cpp")
      .put("llamaCppReady", LlamaCppNative.isAvailable())
      .put("baseUrl", bridgeServer.getBaseUrl())
      .put("apiKey", bridgeServer.authToken)
      .toString()
  }

  @JavascriptInterface
  fun getStateJson(): String {
    val appCtx = activity.applicationContext
    val llamaLoadedId = LlamaCppLocalEngine.getLoadedModelId()
    val activeLoadedId = llamaLoadedId ?: LiteRtLocalEngine.getLoadedModelId()
    val models = LocalModelCatalog.toJsonArray(
      appCtx,
      downloader.getSnapshots(),
      activeLoadedId,
    )
    val runtime = LiteRtLocalEngine.getStatusJson(appCtx)
    runtime.put("llamaCppReady", LlamaCppNative.isAvailable())
    if (llamaLoadedId != null) {
      runtime.put("loadedModelId", llamaLoadedId)
      runtime.put("loadedBackend", LlamaCppLocalEngine.getLoadedBackendName() ?: "CPU · llama.cpp")
      runtime.put("loadedContextTokens", LlamaCppLocalEngine.getLoadedContextTokens())
      runtime.put("generating", LlamaCppLocalEngine.isGeneratingNow())
      runtime.put("loadedEngine", LocalModelCatalog.ENGINE_LLAMA_CPP)
      val metrics = LlamaCppLocalEngine.getTelemetryFields()
      val keys = metrics.keys()
      while (keys.hasNext()) {
        val k = keys.next()
        runtime.put(k, metrics.opt(k))
      }
      val err = LlamaCppLocalEngine.getLastError()
      if (!err.isNullOrBlank()) runtime.put("lastError", err)
    } else if (LiteRtLocalEngine.getLoadedModelId() != null) {
      runtime.put("loadedEngine", LocalModelCatalog.ENGINE_LITERT_LM)
    } else {
      runtime.put("loadedEngine", JSONObject.NULL)
    }
    return JSONObject()
      .put("platform", "android")
      .put("engine", "litert-lm+llama-cpp")
      .put("engines", JSONArray().put("litert-lm").put("llama-cpp"))
      .put("llamaCppReady", LlamaCppNative.isAvailable())
      .put("baseUrl", bridgeServer.getBaseUrl())
      .put("hasHfToken", downloader.hasHfToken())
      .put("storage", LocalModelCatalog.getStorageStats(appCtx))
      .put("runtime", runtime)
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
    if (LlamaCppLocalEngine.getLoadedModelId() == clean) {
      LlamaCppLocalEngine.cancelActiveGeneration()
      LlamaCppLocalEngine.unload("model_deleted")
    }
    val deleted = downloader.deleteModel(clean)
    if (clean.startsWith("hf:")) {
      LocalModelCatalog.removeCustomHfModel(activity.applicationContext, clean)
    }
    return deleted
  }

  @JavascriptInterface
  fun unloadModel(): Boolean {
    LiteRtLocalEngine.cancelActiveGeneration()
    LiteRtLocalEngine.unload("user_request")
    LlamaCppLocalEngine.cancelActiveGeneration()
    LlamaCppLocalEngine.unload("user_request")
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
    if (!LlamaCppLocalEngine.isGeneratingNow()) {
      LlamaCppLocalEngine.unload("context_changed")
    }
    return true
  }

  @JavascriptInterface
  fun setHfToken(token: String): Boolean {
    downloader.setHfToken(token)
    return true
  }

  @JavascriptInterface
  fun importLocalModel(): Boolean {
    activity.runOnUiThread {
      activity.launchLocalModelPicker()
    }
    return true
  }

  @JavascriptInterface
  fun addCustomHfModel(urlOrRepo: String, filename: String, displayName: String): String {
    return try {
      val spec = LocalModelCatalog.addCustomHfModel(
        activity.applicationContext,
        urlOrRepo,
        filename,
        displayName,
      )
      activity.runOnUiThread { activity.ensureNotificationPermission() }
      downloader.startDownload(spec.id)
      JSONObject()
        .put("ok", true)
        .put("modelId", spec.id)
        .put("name", spec.name)
        .put("engine", spec.engine)
        .toString()
    } catch (e: Exception) {
      JSONObject()
        .put("ok", false)
        .put("error", e.message ?: "Не удалось добавить модель HuggingFace")
        .toString()
    }
  }

  @JavascriptInterface
  fun warmupModel(modelId: String): Boolean {
    val clean = modelId.trim()
    if (clean.isEmpty()) return false
    warmupExecutor.execute {
      try {
        val spec = LocalModelCatalog.findSpec(activity.applicationContext, clean)
        if (spec?.engine == LocalModelCatalog.ENGINE_LLAMA_CPP) {
          LlamaCppLocalEngine.ensureModelLoaded(activity.applicationContext, clean)
        } else {
          LiteRtLocalEngine.ensureModelLoaded(activity.applicationContext, clean)
        }
      } catch (_: Exception) {
      }
    }
    return true
  }
}
