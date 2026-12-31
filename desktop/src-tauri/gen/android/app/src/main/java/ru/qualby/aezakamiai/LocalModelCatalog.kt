package ru.qualby.aezakamiai

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class LocalModelSpec(
  val id: String,
  val name: String,
  val shortDesc: String,
  val role: String, // "chat" | "embedding" | "tool"
  val repoId: String,
  val filename: String,
  val downloadUrl: String,
  val sizeBytes: Long,
  val ramMb: Int,
  val maxContextTokens: Int,
  val supportsVision: Boolean,
  val supportsThinking: Boolean,
  val supportsTools: Boolean,
  val prefersNpu: Boolean,
  val npuOnly: Boolean = false,
  val gated: Boolean,
  val recommended: Boolean,
  val badge: String,
  val custom: Boolean = false,
  val engine: String = LocalModelCatalog.ENGINE_LITERT_LM,
)

object LocalModelCatalog {
  const val MODELS_DIR_NAME = "local_models"
  const val ENGINE_LITERT_LM = "litert-lm"
  const val ENGINE_LLAMA_CPP = "llama-cpp"
  private const val PREFS_NAME = "aezakami_local_llm"
  private const val KEY_CUSTOM_HF_MODELS = "custom_hf_models_json"
  private const val HF_BASE = "https://huggingface.co"

  fun getModelsDir(context: Context): File {
    val dir = File(context.filesDir, MODELS_DIR_NAME)
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  fun detectSocModel(): String {
    val raw = buildString {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        append(Build.SOC_MODEL)
        append(' ')
        append(Build.SOC_MANUFACTURER)
        append(' ')
      }
      append(Build.HARDWARE ?: "")
      append(' ')
      append(Build.BOARD ?: "")
    }.uppercase()
    return when {
      raw.contains("SM8850") -> "SM8850"
      raw.contains("SM8750") || raw.contains("SUN") -> "SM8750"
      raw.contains("SM8650") || raw.contains("PINEAPPLE") -> "SM8650"
      raw.contains("SM8550") || raw.contains("KALAMA") -> "SM8550"
      raw.contains("QCS8275") -> "QCS8275"
      raw.contains("QCOM") || raw.contains("QUALCOMM") -> "QUALCOMM"
      else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !Build.SOC_MODEL.isNullOrBlank()) {
        Build.SOC_MODEL.uppercase()
      } else {
        Build.HARDWARE.uppercase()
      }
    }
  }

  fun isQualcommNpuSupported(soc: String = detectSocModel()): Boolean {
    return soc in setOf("SM8850", "SM8750", "SM8650", "SM8550", "QCS8275")
  }

  fun getDeviceMemoryInfo(context: Context): Pair<Long, Long> {
    return try {
      val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
      val mi = ActivityManager.MemoryInfo()
      am?.getMemoryInfo(mi)
      mi.availMem to mi.totalMem
    } catch (_: Exception) {
      0L to 0L
    }
  }

  fun getStorageStats(context: Context): JSONObject {
    val dir = getModelsDir(context)
    var usedModelsBytes = 0L
    dir.listFiles()?.forEach { f ->
      if (f.isFile && (f.name.endsWith(".litertlm", true) || f.name.endsWith(".gguf", true) || f.name.endsWith(".part", true))) {
        usedModelsBytes += f.length()
      }
    }
    var freeBytes = 0L
    var totalBytes = 0L
    try {
      val st = StatFs(dir.absolutePath)
      freeBytes = st.availableBytes
      totalBytes = st.totalBytes
    } catch (_: Exception) {
    }
    return JSONObject()
      .put("dir", dir.absolutePath)
      .put("usedModelsBytes", usedModelsBytes)
      .put("freeBytes", freeBytes)
      .put("totalBytes", totalBytes)
  }

  fun getCuratedSpecs(soc: String = detectSocModel()): List<LocalModelSpec> {
    val gemma3NpuSuffix = when (soc) {
      "SM8850" -> "sm8850"
      "SM8750" -> "sm8750"
      "SM8650" -> "sm8650"
      "SM8550" -> "sm8550"
      else -> null
    }
    val gemma3Filename = if (gemma3NpuSuffix != null) {
      "Gemma3-1B-IT_q4_ekv1280_$gemma3NpuSuffix.litertlm"
    } else {
      "gemma3-1b-it-int4.litertlm"
    }
    val gemma3Size = if (gemma3NpuSuffix != null) 689_350_000L else 584_400_000L

    val embNpuSuffix = when (soc) {
      "SM8850" -> "Qualcomm_SM8850"
      "SM8750" -> "Qualcomm_SM8750"
      "SM8650" -> "Qualcomm_SM8650"
      "SM8550" -> "Qualcomm_SM8550"
      "QCS8275" -> "Qualcomm_QCS8275"
      else -> null
    }
    val embFilename = if (embNpuSuffix != null) {
      "embeddinggemma-2-text-270m_$embNpuSuffix.litertlm"
    } else {
      "embeddinggemma-2-text-270m.litertlm"
    }
    val embSize = if (embNpuSuffix != null) 187_600_000L else 164_600_000L

    return listOf(
      LocalModelSpec(
        id = "gemma-4-e2b-it",
        name = "Gemma 4 E2B",
        shortDesc = "Оптимальный баланс скорости, размышлений, фото и инструментов",
        role = "chat",
        repoId = "litert-community/gemma-4-E2B-it-litert-lm",
        filename = "gemma-4-E2B-it.litertlm",
        downloadUrl = "$HF_BASE/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
        sizeBytes = 2_481_885_184L,
        ramMb = 3600,
        maxContextTokens = 4096,
        supportsVision = true,
        supportsThinking = true,
        supportsTools = true,
        prefersNpu = false,
        gated = false,
        recommended = true,
        badge = "Рекомендуется",
      ),
      LocalModelSpec(
        id = "gemma-4-e4b-it",
        name = "Gemma 4 E4B",
        shortDesc = "Максимальное качество для 12 ГБ RAM: код, фото, размышления, агент",
        role = "chat",
        repoId = "litert-community/gemma-4-E4B-it-litert-lm",
        filename = "gemma-4-E4B-it.litertlm",
        downloadUrl = "$HF_BASE/litert-community/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm",
        sizeBytes = 3_486_048_256L,
        ramMb = 5400,
        maxContextTokens = 4096,
        supportsVision = true,
        supportsThinking = true,
        supportsTools = true,
        prefersNpu = false,
        gated = false,
        recommended = false,
        badge = "Макс. качество",
      ),
      LocalModelSpec(
        id = "gemma-3-1b-it-npu",
        name = if (gemma3NpuSuffix != null) "Gemma 3 1B IT (NPU)" else "Gemma 3 1B IT",
        shortDesc = if (gemma3NpuSuffix != null) {
          "Ультрабыстрая 1B модель с компиляцией под Hexagon NPU ($soc)"
        } else {
          "Компактная и быстрая 1B модель для мгновенных ответов офлайн"
        },
        role = "chat",
        repoId = "litert-community/Gemma3-1B-IT",
        filename = gemma3Filename,
        downloadUrl = "$HF_BASE/litert-community/Gemma3-1B-IT/resolve/main/$gemma3Filename",
        sizeBytes = gemma3Size,
        ramMb = 1400,
        maxContextTokens = 1280,
        supportsVision = false,
        supportsThinking = false,
        supportsTools = true,
        prefersNpu = gemma3NpuSuffix != null,
        npuOnly = gemma3NpuSuffix != null,
        gated = true,
        recommended = false,
        badge = if (gemma3NpuSuffix != null) "Hexagon NPU" else "Быстрая",
      ),
      LocalModelSpec(
        id = "functiongemma-270m",
        name = "FunctionGemma 270M",
        shortDesc = "Вспомогательный маршрутизатор вызовов инструментов (не основная модель чата)",
        role = "tool",
        repoId = "litert-community/functiongemma-270m-ft-mobile-actions",
        filename = "mobile_actions_q8_ekv1024.litertlm",
        downloadUrl = "$HF_BASE/litert-community/functiongemma-270m-ft-mobile-actions/resolve/main/mobile_actions_q8_ekv1024.litertlm",
        sizeBytes = 289_000_000L,
        ramMb = 650,
        maxContextTokens = 1024,
        supportsVision = false,
        supportsThinking = false,
        supportsTools = true,
        prefersNpu = false,
        gated = true,
        recommended = false,
        badge = "Роутер",
      ),
      LocalModelSpec(
        id = "embeddinggemma-270m",
        name = if (embNpuSuffix != null) "EmbeddingGemma 270M (NPU)" else "EmbeddingGemma 270M",
        shortDesc = "Локальные векторные эмбеддинги для семантического поиска и памяти",
        role = "embedding",
        repoId = "litert-community/embeddinggemma-2-text-270m-litert-lm",
        filename = embFilename,
        downloadUrl = "$HF_BASE/litert-community/embeddinggemma-2-text-270m-litert-lm/resolve/main/$embFilename",
        sizeBytes = embSize,
        ramMb = 500,
        maxContextTokens = 2048,
        supportsVision = false,
        supportsThinking = false,
        supportsTools = false,
        prefersNpu = embNpuSuffix != null,
        gated = false,
        recommended = false,
        badge = if (embNpuSuffix != null) "NPU · Поиск" else "Поиск",
      ),
      LocalModelSpec(
        id = "qwen2.5-3b-instruct-gguf",
        name = "Qwen 2.5 3B (GGUF Q4)",
        shortDesc = "Универсальная GGUF-модель (llama.cpp): отличный русский, код и инструменты",
        role = "chat",
        repoId = "Qwen/Qwen2.5-3B-Instruct-GGUF",
        filename = "qwen2.5-3b-instruct-q4_k_m.gguf",
        downloadUrl = "$HF_BASE/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf",
        sizeBytes = 2_104_932_736L,
        ramMb = 3200,
        maxContextTokens = 8192,
        supportsVision = false,
        supportsThinking = true,
        supportsTools = true,
        prefersNpu = false,
        gated = false,
        recommended = false,
        badge = "GGUF · Q4_K_M",
        engine = ENGINE_LLAMA_CPP,
      ),
      LocalModelSpec(
        id = "llama-3.2-3b-instruct-gguf",
        name = "Llama 3.2 3B (GGUF Q4)",
        shortDesc = "Быстрая GGUF-модель Meta 3B (llama.cpp) для повседневного общения офлайн",
        role = "chat",
        repoId = "bartowski/Llama-3.2-3B-Instruct-GGUF",
        filename = "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
        downloadUrl = "$HF_BASE/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf",
        sizeBytes = 2_019_377_696L,
        ramMb = 3100,
        maxContextTokens = 8192,
        supportsVision = false,
        supportsThinking = false,
        supportsTools = true,
        prefersNpu = false,
        gated = false,
        recommended = false,
        badge = "GGUF · Q4_K_M",
        engine = ENGINE_LLAMA_CPP,
      ),
      LocalModelSpec(
        id = "qwen2.5-1.5b-instruct-gguf",
        name = "Qwen 2.5 1.5B (GGUF Q4)",
        shortDesc = "Лёгкая и очень быстрая GGUF-модель 1.5B (llama.cpp) на ~1.1 ГБ",
        role = "chat",
        repoId = "Qwen/Qwen2.5-1.5B-Instruct-GGUF",
        filename = "qwen2.5-1.5b-instruct-q4_k_m.gguf",
        downloadUrl = "$HF_BASE/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
        sizeBytes = 1_117_320_736L,
        ramMb = 1800,
        maxContextTokens = 8192,
        supportsVision = false,
        supportsThinking = true,
        supportsTools = true,
        prefersNpu = false,
        gated = false,
        recommended = false,
        badge = "GGUF · Лёгкая",
        engine = ENGINE_LLAMA_CPP,
      ),
    )
  }

  private fun loadCustomHfSpecs(context: Context): List<LocalModelSpec> {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_CUSTOM_HF_MODELS, null) ?: return emptyList()
    return try {
      val arr = JSONArray(raw)
      buildList {
        for (i in 0 until arr.length()) {
          val o = arr.optJSONObject(i) ?: continue
          val filename = o.optString("filename", "").trim()
          val url = o.optString("downloadUrl", "").trim()
          if (filename.isEmpty() || url.isEmpty()) continue
          val isGguf = filename.endsWith(".gguf", true)
          val id = o.optString("id", "").ifBlank {
            "hf:${filename.lowercase().replace(Regex("[^a-z0-9._-]+"), "-")}"
          }
          add(
            LocalModelSpec(
              id = id,
              name = o.optString("name", filename.substringBeforeLast('.')),
              shortDesc = "Пользовательская модель HuggingFace (${if (isGguf) "GGUF · llama.cpp" else "LiteRT-LM"})",
              role = "chat",
              repoId = o.optString("repoId", ""),
              filename = filename,
              downloadUrl = url,
              sizeBytes = o.optLong("sizeBytes", 0L),
              ramMb = 3200,
              maxContextTokens = if (isGguf) 8192 else 4096,
              supportsVision = false,
              supportsThinking = true,
              supportsTools = true,
              prefersNpu = false,
              gated = false,
              recommended = false,
              badge = if (isGguf) "GGUF · HF" else "LiteRT · HF",
              custom = true,
              engine = if (isGguf) ENGINE_LLAMA_CPP else ENGINE_LITERT_LM,
            )
          )
        }
      }
    } catch (_: Exception) {
      emptyList()
    }
  }

  fun addCustomHfModel(context: Context, urlOrRepo: String, rawFilename: String, rawName: String): LocalModelSpec {
    val input = urlOrRepo.trim()
    var repoId = ""
    var filename = rawFilename.trim().substringAfterLast('/')
    var downloadUrl = ""

    if (input.startsWith("https://", ignoreCase = true) || input.startsWith("http://", ignoreCase = true)) {
      val normalized = input.replace("/blob/", "/resolve/")
      if (!normalized.startsWith("https://huggingface.co/", ignoreCase = true)) {
        throw IllegalArgumentException("Поддерживаются прямые ссылки с huggingface.co или формат owner/repo.")
      }
      downloadUrl = normalized
      val afterHost = normalized.removePrefix("https://huggingface.co/").removePrefix("https://HUGGINGFACE.CO/")
      val parts = afterHost.split('/').filter { it.isNotBlank() }
      if (parts.size >= 2) repoId = "${parts[0]}/${parts[1]}"
      if (filename.isEmpty() && parts.isNotEmpty()) filename = parts.last().substringBefore('?')
    } else {
      repoId = input.trim('/')
      if (!repoId.contains('/') || repoId.split('/').size != 2) {
        throw IllegalArgumentException("Укажи репозиторий в формате owner/repo или полную ссылку HuggingFace.")
      }
      if (filename.isEmpty()) {
        throw IllegalArgumentException("Укажи имя файла .gguf (например, model-Q4_K_M.gguf).")
      }
      downloadUrl = "$HF_BASE/$repoId/resolve/main/$filename"
    }

    filename = filename.replace(Regex("[^A-Za-z0-9._-]"), "_")
    if (!filename.endsWith(".gguf", true) && !filename.endsWith(".litertlm", true)) {
      throw IllegalArgumentException("Файл должен иметь расширение .gguf или .litertlm.")
    }

    val isGguf = filename.endsWith(".gguf", true)
    val id = "hf:${filename.lowercase().replace(Regex("[^a-z0-9._-]+"), "-")}"
    val displayName = rawName.trim().ifEmpty { filename.substringBeforeLast('.') }

    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val existing = try {
      JSONArray(prefs.getString(KEY_CUSTOM_HF_MODELS, "[]") ?: "[]")
    } catch (_: Exception) {
      JSONArray()
    }
    val next = JSONArray()
    for (i in 0 until existing.length()) {
      val item = existing.optJSONObject(i) ?: continue
      if (!item.optString("id").equals(id, ignoreCase = true) &&
        !item.optString("filename").equals(filename, ignoreCase = true)
      ) {
        next.put(item)
      }
    }
    next.put(
      JSONObject()
        .put("id", id)
        .put("name", displayName)
        .put("repoId", repoId)
        .put("filename", filename)
        .put("downloadUrl", downloadUrl)
        .put("sizeBytes", 0L)
    )
    prefs.edit().putString(KEY_CUSTOM_HF_MODELS, next.toString()).apply()

    return LocalModelSpec(
      id = id,
      name = displayName,
      shortDesc = "Пользовательская модель HuggingFace (${if (isGguf) "GGUF · llama.cpp" else "LiteRT-LM"})",
      role = "chat",
      repoId = repoId,
      filename = filename,
      downloadUrl = downloadUrl,
      sizeBytes = 0L,
      ramMb = 3200,
      maxContextTokens = if (isGguf) 8192 else 4096,
      supportsVision = false,
      supportsThinking = true,
      supportsTools = true,
      prefersNpu = false,
      gated = false,
      recommended = false,
      badge = if (isGguf) "GGUF · HF" else "LiteRT · HF",
      custom = true,
      engine = if (isGguf) ENGINE_LLAMA_CPP else ENGINE_LITERT_LM,
    )
  }

  fun removeCustomHfModel(context: Context, modelId: String) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val existing = try {
      JSONArray(prefs.getString(KEY_CUSTOM_HF_MODELS, "[]") ?: "[]")
    } catch (_: Exception) {
      return
    }
    val next = JSONArray()
    for (i in 0 until existing.length()) {
      val item = existing.optJSONObject(i) ?: continue
      if (!item.optString("id").equals(modelId, ignoreCase = true)) {
        next.put(item)
      }
    }
    prefs.edit().putString(KEY_CUSTOM_HF_MODELS, next.toString()).apply()
  }

  fun getAllSpecs(context: Context): List<LocalModelSpec> {
    val curated = getCuratedSpecs().toMutableList()
    val knownFiles = curated.map { it.filename.lowercase() }.toMutableSet()
    for (hfSpec in loadCustomHfSpecs(context)) {
      if (hfSpec.filename.lowercase() !in knownFiles) {
        curated.add(hfSpec)
        knownFiles.add(hfSpec.filename.lowercase())
      }
    }
    val dir = getModelsDir(context)
    val knownIds = curated.mapTo(mutableSetOf()) { it.id.lowercase() }
    dir.listFiles()?.sortedBy { it.name }?.forEach { f ->
      val isLitert = f.isFile && f.name.endsWith(".litertlm", true)
      val isGguf = f.isFile && f.name.endsWith(".gguf", true)
      if ((isLitert || isGguf) && f.name.lowercase() !in knownFiles) {
        val base = f.name.substringBeforeLast('.')
        val legacyId = "custom:${base.lowercase().replace(Regex("[^a-z0-9._-]+"), "-")}"
        val id = if (knownIds.add(legacyId)) legacyId else {
          val uniqueId = "custom-file:${f.name}"
          knownIds.add(uniqueId.lowercase())
          uniqueId
        }
        curated.add(
          LocalModelSpec(
            id = id,
            name = base,
            shortDesc = if (isGguf) "Импортированная GGUF-модель (llama.cpp)" else "Импортированная локальная модель LiteRT-LM",
            role = "chat",
            repoId = "",
            filename = f.name,
            downloadUrl = "",
            sizeBytes = f.length(),
            ramMb = 2800,
            maxContextTokens = if (isGguf) 8192 else 2048,
            supportsVision = false,
            supportsThinking = false,
            supportsTools = false,
            prefersNpu = isLitert && (f.name.contains("sm8", true) || f.name.contains("npu", true)),
            gated = false,
            recommended = false,
            badge = if (isGguf) "GGUF · Своя" else "Своя",
            custom = true,
            engine = if (isGguf) ENGINE_LLAMA_CPP else ENGINE_LITERT_LM,
          )
        )
      }
    }
    return curated
  }

  fun findSpec(context: Context, modelId: String): LocalModelSpec? {
    val clean = modelId.trim()
    return getAllSpecs(context).firstOrNull {
      it.id.equals(clean, ignoreCase = true) ||
        it.filename.equals(clean, ignoreCase = true) ||
        it.name.equals(clean, ignoreCase = true)
    }
  }

  fun getModelFile(context: Context, spec: LocalModelSpec): File {
    return File(getModelsDir(context), spec.filename)
  }

  fun getPartFile(context: Context, spec: LocalModelSpec): File {
    return File(getModelsDir(context), "${spec.filename}.part")
  }

  fun isDownloaded(context: Context, spec: LocalModelSpec): Boolean {
    val f = getModelFile(context, spec)
    return f.isFile && f.length() > 1024 * 1024
  }

  fun getDownloadedChatModels(context: Context): List<LocalModelSpec> {
    return getAllSpecs(context).filter { it.role == "chat" && isDownloaded(context, it) }
  }

  fun toJsonArray(
    context: Context,
    activeDownloads: Map<String, DownloadProgressSnapshot>,
    loadedModelId: String?,
  ): JSONArray {
    val arr = JSONArray()
    for (spec in getAllSpecs(context)) {
      val file = getModelFile(context, spec)
      val part = getPartFile(context, spec)
      val downloaded = isDownloaded(context, spec)
      val dl = activeDownloads[spec.id]
      val partialBytes = if (!downloaded && part.isFile) part.length() else 0L
      val obj = JSONObject()
        .put("id", spec.id)
        .put("name", spec.name)
        .put("shortDesc", spec.shortDesc)
        .put("role", spec.role)
        .put("repoId", spec.repoId)
        .put("filename", spec.filename)
        .put("sizeBytes", if (downloaded) file.length() else spec.sizeBytes)
        .put("expectedSizeBytes", spec.sizeBytes)
        .put("ramMb", spec.ramMb)
        .put("maxContextTokens", spec.maxContextTokens)
        .put("supportsVision", spec.supportsVision)
        .put("supportsThinking", spec.supportsThinking)
        .put("supportsTools", spec.supportsTools)
        .put("prefersNpu", spec.prefersNpu)
        .put("gated", spec.gated)
        .put("recommended", spec.recommended)
        .put("badge", spec.badge)
        .put("custom", spec.custom)
        .put("engine", spec.engine)
        .put("downloaded", downloaded)
        .put("loaded", loadedModelId == spec.id)
        .put("partialBytes", partialBytes)
      if (dl != null) {
        obj.put(
          "download",
          JSONObject()
            .put("status", dl.status)
            .put("downloadedBytes", dl.downloadedBytes)
            .put("totalBytes", dl.totalBytes)
            .put("percent", dl.percent)
            .put("speedBps", dl.speedBps)
            .put("error", dl.error ?: JSONObject.NULL)
        )
      }
      arr.put(obj)
    }
    return arr
  }
}
