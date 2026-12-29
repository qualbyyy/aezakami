package ru.qualby.aezakamiai

import android.content.Context
import android.content.Intent
import android.os.StatFs
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class DownloadProgressSnapshot(
  val modelId: String,
  val status: String, // "downloading" | "paused" | "completed" | "error"
  val downloadedBytes: Long,
  val totalBytes: Long,
  val percent: Int,
  val speedBps: Long,
  val error: String? = null,
)

class LocalModelDownloader(
  private val appContext: Context,
  private val onStateChanged: (String) -> Unit,
) {
  companion object {
    private const val PREFS_NAME = "aezakami_local_llm"
    private const val KEY_HF_TOKEN = "hf_token"
    private const val MAX_REDIRECTS = 6
  }

  private val executor = Executors.newSingleThreadExecutor()
  private val snapshots = ConcurrentHashMap<String, DownloadProgressSnapshot>()
  private val cancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
  private val pauseFlags = ConcurrentHashMap<String, AtomicBoolean>()

  fun getHfToken(): String {
    val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    return prefs.getString(KEY_HF_TOKEN, "")?.trim().orEmpty()
  }

  fun hasHfToken(): Boolean = getHfToken().isNotEmpty()

  fun setHfToken(token: String) {
    val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putString(KEY_HF_TOKEN, token.trim()).apply()
    onStateChanged("hf_token_updated")
  }

  fun getSnapshots(): Map<String, DownloadProgressSnapshot> = snapshots.toMap()

  fun isAnyDownloading(): Boolean = snapshots.values.any { it.status == "downloading" }

  fun startDownload(modelId: String): Boolean {
    val spec = LocalModelCatalog.findSpec(appContext, modelId) ?: return false
    if (spec.downloadUrl.isBlank()) return false
    if (LocalModelCatalog.isDownloaded(appContext, spec)) {
      snapshots.remove(spec.id)
      onStateChanged("already_downloaded")
      return true
    }
    val existing = snapshots[spec.id]
    if (existing?.status == "downloading") return true

    val cancelFlag = AtomicBoolean(false)
    val pauseFlag = AtomicBoolean(false)
    cancelFlags[spec.id] = cancelFlag
    pauseFlags[spec.id] = pauseFlag

    val partFile = LocalModelCatalog.getPartFile(appContext, spec)
    val initialBytes = if (partFile.isFile) partFile.length() else 0L
    snapshots[spec.id] = DownloadProgressSnapshot(
      modelId = spec.id,
      status = "downloading",
      downloadedBytes = initialBytes,
      totalBytes = spec.sizeBytes,
      percent = calcPercent(initialBytes, spec.sizeBytes),
      speedBps = 0L,
    )
    onStateChanged("download_started")

    executor.execute {
      runDownloadTask(spec, cancelFlag, pauseFlag)
    }
    return true
  }

  fun pauseDownload(modelId: String): Boolean {
    pauseFlags[modelId]?.set(true)
    return true
  }

  fun cancelDownload(modelId: String): Boolean {
    cancelFlags[modelId]?.set(true)
    val spec = LocalModelCatalog.findSpec(appContext, modelId)
    if (spec != null) {
      val current = snapshots[spec.id]
      if (current?.status != "downloading") {
        try {
          LocalModelCatalog.getPartFile(appContext, spec).delete()
        } catch (_: Exception) {
        }
        snapshots.remove(spec.id)
        onStateChanged("download_cancelled")
      }
    }
    return true
  }

  fun deleteModel(modelId: String): Boolean {
    cancelFlags[modelId]?.set(true)
    val spec = LocalModelCatalog.findSpec(appContext, modelId) ?: return false
    snapshots.remove(spec.id)
    val f = LocalModelCatalog.getModelFile(appContext, spec)
    val p = LocalModelCatalog.getPartFile(appContext, spec)
    var ok = true
    if (f.exists()) ok = f.delete() && ok
    if (p.exists()) p.delete()
    onStateChanged("model_deleted")
    return ok
  }

  private fun runDownloadTask(
    spec: LocalModelSpec,
    cancelFlag: AtomicBoolean,
    pauseFlag: AtomicBoolean,
  ) {
    val destFile = LocalModelCatalog.getModelFile(appContext, spec)
    val partFile = LocalModelCatalog.getPartFile(appContext, spec)
    var conn: HttpURLConnection? = null
    try {
      val stat = StatFs(LocalModelCatalog.getModelsDir(appContext).absolutePath)
      val existingLen = if (partFile.isFile) partFile.length() else 0L
      val neededBytes = (spec.sizeBytes - existingLen).coerceAtLeast(0L) + 128L * 1024 * 1024
      if (stat.availableBytes < neededBytes) {
        val needGb = String.format("%.1f", neededBytes / (1024.0 * 1024.0 * 1024.0))
        throw IOException("Недостаточно свободного места на устройстве (нужно минимум ~$needGb ГБ)")
      }

      startOrUpdateForeground("Загрузка ${spec.name}…")

      val hfToken = getHfToken()
      var resumeFrom = existingLen
      conn = openFollowingRedirects(spec.downloadUrl, resumeFrom, hfToken)
      var code = conn.responseCode

      if (code == 416 && resumeFrom > 0L) {
        conn.disconnect()
        partFile.delete()
        resumeFrom = 0L
        conn = openFollowingRedirects(spec.downloadUrl, 0L, hfToken)
        code = conn.responseCode
      }

      if (code == 401 || code == 403) {
        val hint = if (spec.gated) {
          "Для этой модели нужна лицензия Hugging Face: прими условия на huggingface.co/${spec.repoId} и вставь токен HF в менеджере моделей."
        } else {
          "Сервер отклонил загрузку (HTTP $code). Проверь токен или сеть."
        }
        throw IOException(hint)
      }
      if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
        throw IOException("Ошибка загрузки (HTTP $code)")
      }

      val isPartial = code == HttpURLConnection.HTTP_PARTIAL && resumeFrom > 0L
      if (!isPartial && resumeFrom > 0L) {
        resumeFrom = 0L
      }

      val contentLength = conn.contentLengthLong
      val totalBytes = when {
        isPartial && contentLength > 0L -> resumeFrom + contentLength
        !isPartial && contentLength > 0L -> contentLength
        else -> spec.sizeBytes
      }

      var downloaded = resumeFrom
      var lastEmitAt = 0L
      var lastSpeedAt = System.currentTimeMillis()
      var lastSpeedBytes = downloaded
      var currentSpeedBps = 0L

      conn.inputStream.use { input ->
        FileOutputStream(partFile, isPartial).use { out ->
          val buf = ByteArray(128 * 1024)
          while (true) {
            if (cancelFlag.get()) {
              out.flush()
              break
            }
            if (pauseFlag.get()) {
              out.flush()
              break
            }
            val n = input.read(buf)
            if (n < 0) break
            if (n > 0) {
              out.write(buf, 0, n)
              downloaded += n
              val now = System.currentTimeMillis()
              val speedDt = now - lastSpeedAt
              if (speedDt >= 700L) {
                currentSpeedBps = ((downloaded - lastSpeedBytes) * 1000L) / speedDt.coerceAtLeast(1L)
                lastSpeedAt = now
                lastSpeedBytes = downloaded
              }
              if (now - lastEmitAt >= 260L) {
                lastEmitAt = now
                val pct = calcPercent(downloaded, totalBytes)
                snapshots[spec.id] = DownloadProgressSnapshot(
                  modelId = spec.id,
                  status = "downloading",
                  downloadedBytes = downloaded,
                  totalBytes = totalBytes,
                  percent = pct,
                  speedBps = currentSpeedBps,
                )
                updateForeground("Загрузка ${spec.name}: $pct%")
                onStateChanged("download_progress")
              }
            }
          }
          out.fd.sync()
        }
      }

      if (cancelFlag.get()) {
        try {
          partFile.delete()
        } catch (_: Exception) {
        }
        snapshots.remove(spec.id)
        onStateChanged("download_cancelled")
        return
      }

      if (pauseFlag.get()) {
        snapshots[spec.id] = DownloadProgressSnapshot(
          modelId = spec.id,
          status = "paused",
          downloadedBytes = downloaded,
          totalBytes = totalBytes,
          percent = calcPercent(downloaded, totalBytes),
          speedBps = 0L,
        )
        onStateChanged("download_paused")
        return
      }

      if (destFile.exists()) destFile.delete()
      if (!partFile.renameTo(destFile)) {
        partFile.copyTo(destFile, overwrite = true)
        partFile.delete()
      }

      snapshots.remove(spec.id)
      onStateChanged("download_completed")
    } catch (e: Exception) {
      if (cancelFlag.get()) {
        try {
          partFile.delete()
        } catch (_: Exception) {
        }
        snapshots.remove(spec.id)
        onStateChanged("download_cancelled")
      } else {
        val currentLen = if (partFile.isFile) partFile.length() else 0L
        snapshots[spec.id] = DownloadProgressSnapshot(
          modelId = spec.id,
          status = "error",
          downloadedBytes = currentLen,
          totalBytes = spec.sizeBytes,
          percent = calcPercent(currentLen, spec.sizeBytes),
          speedBps = 0L,
          error = e.message ?: "Ошибка сети при загрузке модели",
        )
        onStateChanged("download_error")
      }
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Exception) {
      }
      cancelFlags.remove(spec.id)
      pauseFlags.remove(spec.id)
      if (!isAnyDownloading()) {
        stopForegroundIfIdle()
      }
    }
  }

  private fun openFollowingRedirects(
    startUrl: String,
    rangeStart: Long,
    hfToken: String,
  ): HttpURLConnection {
    var currentUrl = startUrl
    for (hop in 0 until MAX_REDIRECTS) {
      val parsed = URL(currentUrl)
      val conn = (parsed.openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 25_000
        readTimeout = 45_000
        requestMethod = "GET"
        setRequestProperty("User-Agent", "aezakami-android/0.7")
        if (rangeStart > 0L) {
          setRequestProperty("Range", "bytes=$rangeStart-")
        }
        val host = parsed.host.lowercase()
        if (hfToken.isNotEmpty() && (host == "huggingface.co" || host.endsWith(".huggingface.co"))) {
          setRequestProperty("Authorization", "Bearer $hfToken")
        }
      }
      val code = conn.responseCode
      if (code in setOf(301, 302, 303, 307, 308)) {
        val loc = conn.getHeaderField("Location")
        conn.disconnect()
        if (loc.isNullOrBlank()) {
          throw IOException("Пустой редирект при загрузке")
        }
        currentUrl = URL(parsed, loc).toString()
        continue
      }
      return conn
    }
    throw IOException("Слишком много перенаправлений при загрузке модели")
  }

  private fun calcPercent(downloaded: Long, total: Long): Int {
    if (total <= 0L) return 0
    return ((downloaded * 100L) / total).toInt().coerceIn(0, 100)
  }

  private fun startOrUpdateForeground(text: String) {
    try {
      val intent = Intent(appContext, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_START
        putExtra(AgentForegroundService.EXTRA_TEXT, text)
      }
      ContextCompat.startForegroundService(appContext, intent)
    } catch (_: Exception) {
    }
  }

  private fun updateForeground(text: String) {
    try {
      val intent = Intent(appContext, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_UPDATE
        putExtra(AgentForegroundService.EXTRA_TEXT, text)
      }
      appContext.startService(intent)
    } catch (_: Exception) {
    }
  }

  private fun stopForegroundIfIdle() {
    if (LiteRtLocalEngine.isGeneratingNow()) return
    try {
      val intent = Intent(appContext, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_STOP
      }
      appContext.startService(intent)
    } catch (_: Exception) {
    }
  }
}
