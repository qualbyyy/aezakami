package ru.qualby.aezakamiai

import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager
import android.os.StatFs
import androidx.core.content.ContextCompat
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class DownloadProgressSnapshot(
  val modelId: String,
  val status: String, // "queued" | "downloading" | "paused" | "completed" | "error"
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
    private const val MAX_AUTO_RETRIES = 8
    private const val WAKE_LOCK_TIMEOUT_MS = 30L * 60L * 1000L
  }

  private val executor = Executors.newSingleThreadExecutor()
  private val queueLock = Any()
  @Volatile private var activeModelId: String? = null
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

  fun isAnyDownloading(): Boolean =
    snapshots.values.any { it.status == "downloading" || it.status == "queued" }

  fun startDownload(modelId: String): Boolean {
    val spec = LocalModelCatalog.findSpec(appContext, modelId) ?: return false
    if (spec.downloadUrl.isBlank()) return false
    if (LocalModelCatalog.isDownloaded(appContext, spec)) {
      snapshots.remove(spec.id)
      onStateChanged("already_downloaded")
      return true
    }

    val cancelFlag = AtomicBoolean(false)
    val pauseFlag = AtomicBoolean(false)
    val shouldQueue: Boolean
    synchronized(queueLock) {
      val existing = snapshots[spec.id]
      if (existing?.status == "downloading" || existing?.status == "queued") return true
      cancelFlags[spec.id] = cancelFlag
      pauseFlags[spec.id] = pauseFlag
      shouldQueue = activeModelId != null || snapshots.values.any { it.status == "downloading" || it.status == "queued" }
      val partFile = LocalModelCatalog.getPartFile(appContext, spec)
      val initialBytes = if (partFile.isFile) partFile.length() else 0L
      snapshots[spec.id] = DownloadProgressSnapshot(
        modelId = spec.id,
        status = if (shouldQueue) "queued" else "downloading",
        downloadedBytes = initialBytes,
        totalBytes = spec.sizeBytes,
        percent = calcPercent(initialBytes, spec.sizeBytes),
        speedBps = 0L,
      )
      if (!shouldQueue) {
        activeModelId = spec.id
      }
    }
    onStateChanged(if (shouldQueue) "download_queued" else "download_started")

    executor.execute {
      runDownloadTask(spec, cancelFlag, pauseFlag)
    }
    return true
  }

  fun pauseDownload(modelId: String): Boolean {
    val isActive: Boolean
    synchronized(queueLock) {
      pauseFlags[modelId]?.set(true)
      isActive = activeModelId == modelId
      if (!isActive) {
        val current = snapshots[modelId]
        if (current?.status == "queued" || current?.status == "downloading") {
          val spec = LocalModelCatalog.findSpec(appContext, modelId)
          val partLen = spec?.let {
            val f = LocalModelCatalog.getPartFile(appContext, it)
            if (f.isFile) f.length() else 0L
          } ?: current.downloadedBytes
          snapshots[modelId] = current.copy(
            status = "paused",
            downloadedBytes = partLen,
            percent = calcPercent(partLen, current.totalBytes),
            speedBps = 0L,
          )
        }
      }
    }
    if (!isActive) {
      onStateChanged("download_paused")
    }
    return true
  }

  fun cancelDownload(modelId: String): Boolean {
    val isActive: Boolean
    val spec = LocalModelCatalog.findSpec(appContext, modelId)
    synchronized(queueLock) {
      cancelFlags[modelId]?.set(true)
      isActive = activeModelId == modelId
      if (!isActive) {
        if (spec != null) {
          try {
            LocalModelCatalog.getPartFile(appContext, spec).delete()
          } catch (_: Exception) {
          }
        }
        snapshots.remove(modelId)
      }
    }
    if (!isActive) {
      onStateChanged("download_cancelled")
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

  private fun acquireWakeLock(): PowerManager.WakeLock? {
    return try {
      val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return null
      pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aezakami:ModelDownload").apply {
        setReferenceCounted(false)
        acquire(WAKE_LOCK_TIMEOUT_MS)
      }
    } catch (_: Exception) {
      null
    }
  }

  @Suppress("DEPRECATION")
  private fun acquireWifiLock(): WifiManager.WifiLock? {
    return try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        ?: return null
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wm.createWifiLock(mode, "aezakami:ModelDownloadWifi").apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun isTransientStreamError(e: Exception): Boolean {
    if (e is EOFException || e is SocketException || e is SocketTimeoutException || e is InterruptedIOException) {
      return true
    }
    val msg = e.message?.lowercase().orEmpty()
    return msg.contains("unexpected end of stream") ||
      msg.contains("connection reset") ||
      msg.contains("broken pipe") ||
      msg.contains("premature eof") ||
      msg.contains("software caused connection abort") ||
      msg.contains("network is unreachable") ||
      msg.contains("timed out")
  }

  private fun runDownloadTask(
    spec: LocalModelSpec,
    cancelFlag: AtomicBoolean,
    pauseFlag: AtomicBoolean,
  ) {
    val destFile = LocalModelCatalog.getModelFile(appContext, spec)
    val partFile = LocalModelCatalog.getPartFile(appContext, spec)
    val initialBytes = if (partFile.isFile) partFile.length() else 0L

    val earlyStateEvent: String?
    synchronized(queueLock) {
      // Ignore stale queued runnables if this model was cancelled/paused and re-queued
      if (cancelFlags[spec.id] !== cancelFlag || pauseFlags[spec.id] !== pauseFlag) {
        return
      }
      if (cancelFlag.get() || pauseFlag.get()) {
        if (cancelFlag.get()) {
          try {
            partFile.delete()
          } catch (_: Exception) {
          }
          snapshots.remove(spec.id)
          earlyStateEvent = "download_cancelled"
        } else {
          snapshots[spec.id] = DownloadProgressSnapshot(
            modelId = spec.id,
            status = "paused",
            downloadedBytes = initialBytes,
            totalBytes = spec.sizeBytes,
            percent = calcPercent(initialBytes, spec.sizeBytes),
            speedBps = 0L,
          )
          earlyStateEvent = "download_paused"
        }
        if (activeModelId == spec.id) activeModelId = null
      } else {
        activeModelId = spec.id
        snapshots[spec.id] = DownloadProgressSnapshot(
          modelId = spec.id,
          status = "downloading",
          downloadedBytes = initialBytes,
          totalBytes = spec.sizeBytes,
          percent = calcPercent(initialBytes, spec.sizeBytes),
          speedBps = 0L,
        )
        earlyStateEvent = null
      }
    }
    if (earlyStateEvent != null) {
      onStateChanged(earlyStateEvent)
      return
    }
    onStateChanged("download_started")

    val wakeLock = acquireWakeLock()
    val wifiLock = acquireWifiLock()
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
      var retryCount = 0
      var knownTotalBytes = spec.sizeBytes
      var verifiedRemoteTotal = -1L
      var maxAchievedBytes = if (partFile.isFile) partFile.length() else 0L

      while (true) {
        if (cancelFlag.get() || pauseFlag.get()) break

        var resumeFrom = if (partFile.isFile) partFile.length() else 0L
        var conn: HttpURLConnection? = null
        try {
          conn = openFollowingRedirects(spec.downloadUrl, resumeFrom, hfToken)
          var code = conn.responseCode

          if (code == 416 && resumeFrom > 0L) {
            val contentRange = conn.getHeaderField("Content-Range").orEmpty()
            val remoteTotal = contentRange.substringAfter('/', "").trim().toLongOrNull()
            conn.disconnect()
            if (remoteTotal != null && remoteTotal > 0L && resumeFrom == remoteTotal) {
              verifiedRemoteTotal = remoteTotal
              knownTotalBytes = remoteTotal
              break
            }
            // File is longer than remote or range invalid -> reset corrupted partial file
            partFile.delete()
            resumeFrom = 0L
            maxAchievedBytes = 0L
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

          var isPartial = code == HttpURLConnection.HTTP_PARTIAL && resumeFrom > 0L
          if (isPartial) {
            // Strictly verify Content-Range: bytes <start>-<end>/<total>
            val cr = conn.getHeaderField("Content-Range").orEmpty().trim()
            val m = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE).matchEntire(cr)
            val rangeStart = m?.groupValues?.get(1)?.toLongOrNull()
            val rangeTotal = m?.groupValues?.get(3)?.toLongOrNull()
            if (rangeStart != resumeFrom) {
              conn.disconnect()
              partFile.delete()
              resumeFrom = 0L
              maxAchievedBytes = 0L
              isPartial = false
              conn = openFollowingRedirects(spec.downloadUrl, 0L, hfToken)
              code = conn.responseCode
              if (code != HttpURLConnection.HTTP_OK) {
                throw IOException("Некорректный Content-Range и ошибка перезапуска (HTTP $code)")
              }
            } else if (rangeTotal != null && rangeTotal > 0L) {
              verifiedRemoteTotal = rangeTotal
            }
          } else if (resumeFrom > 0L) {
            resumeFrom = 0L
          }

          val contentLength = conn.contentLengthLong
          if (!isPartial && contentLength > 0L) {
            verifiedRemoteTotal = contentLength
          } else if (isPartial && verifiedRemoteTotal <= 0L && contentLength > 0L) {
            verifiedRemoteTotal = resumeFrom + contentLength
          }

          val totalBytes = if (verifiedRemoteTotal > 0L) verifiedRemoteTotal else knownTotalBytes
          knownTotalBytes = totalBytes

          var downloaded = resumeFrom
          var lastEmitAt = 0L
          var lastSpeedAt = System.currentTimeMillis()
          var lastSpeedBytes = downloaded
          var currentSpeedBps = 0L

          conn.inputStream.use { input ->
            FileOutputStream(partFile, isPartial).use { out ->
              val buf = ByteArray(128 * 1024)
              while (true) {
                if (cancelFlag.get() || pauseFlag.get()) {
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
              out.flush()
              out.fd.sync()
            }
          }

          if (cancelFlag.get() || pauseFlag.get()) break

          // Guard against premature EOF or size mismatch (even when Content-Length is omitted)
          val expectedFinal = if (verifiedRemoteTotal > 0L) verifiedRemoteTotal else spec.sizeBytes
          if (expectedFinal > 0L && downloaded < expectedFinal) {
            throw EOFException("unexpected end of stream ($downloaded / $expectedFinal)")
          }
          if (verifiedRemoteTotal > 0L && downloaded != verifiedRemoteTotal) {
            partFile.delete()
            maxAchievedBytes = 0L
            throw IOException("Размер загруженного файла не совпадает с сервером ($downloaded != $verifiedRemoteTotal)")
          }

          // Completed cleanly
          break
        } catch (e: Exception) {
          if (cancelFlag.get() || pauseFlag.get()) break
          val currentLen = if (partFile.isFile) partFile.length() else 0L
          if (currentLen >= maxAchievedBytes + 1024L * 1024L) {
            maxAchievedBytes = currentLen
            retryCount = 0
          }
          if (isTransientStreamError(e) && retryCount < MAX_AUTO_RETRIES) {
            retryCount++
            val pct = calcPercent(currentLen, knownTotalBytes)
            snapshots[spec.id] = DownloadProgressSnapshot(
              modelId = spec.id,
              status = "downloading",
              downloadedBytes = currentLen,
              totalBytes = knownTotalBytes,
              percent = pct,
              speedBps = 0L,
            )
            updateForeground("Восстанавливаю загрузку ${spec.name}: $pct%…")
            onStateChanged("download_progress")
            val backoffMs = (1500L * retryCount).coerceAtMost(8000L)
            var slept = 0L
            while (slept < backoffMs && !cancelFlag.get() && !pauseFlag.get()) {
              Thread.sleep(250L)
              slept += 250L
            }
            continue
          }
          throw e
        } finally {
          try {
            conn?.disconnect()
          } catch (_: Exception) {
          }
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
        val currentLen = if (partFile.isFile) partFile.length() else 0L
        snapshots[spec.id] = DownloadProgressSnapshot(
          modelId = spec.id,
          status = "paused",
          downloadedBytes = currentLen,
          totalBytes = knownTotalBytes,
          percent = calcPercent(currentLen, knownTotalBytes),
          speedBps = 0L,
        )
        onStateChanged("download_paused")
        return
      }

      if (destFile.exists()) destFile.delete()
      if (!partFile.renameTo(destFile)) {
        throw IOException("Не удалось завершить сохранение файла модели на диск")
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
        val friendlyMsg = if (isTransientStreamError(e)) {
          "Соединение прервалось в фоне. Нажми \"Продолжить\", загрузка докачается с места обрыва."
        } else {
          e.message ?: "Ошибка сети при загрузке модели"
        }
        snapshots[spec.id] = DownloadProgressSnapshot(
          modelId = spec.id,
          status = "error",
          downloadedBytes = currentLen,
          totalBytes = spec.sizeBytes,
          percent = calcPercent(currentLen, spec.sizeBytes),
          speedBps = 0L,
          error = friendlyMsg,
        )
        onStateChanged("download_error")
      }
    } finally {
      synchronized(queueLock) {
        if (activeModelId == spec.id) activeModelId = null
      }
      try {
        if (wifiLock?.isHeld == true) wifiLock.release()
      } catch (_: Exception) {
      }
      try {
        if (wakeLock?.isHeld == true) wakeLock.release()
      } catch (_: Exception) {
      }
      cancelFlags.remove(spec.id, cancelFlag)
      pauseFlags.remove(spec.id, pauseFlag)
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
        readTimeout = 60_000
        requestMethod = "GET"
        setRequestProperty("User-Agent", "aezakami-android/0.7")
        setRequestProperty("Accept-Encoding", "identity")
        setRequestProperty("Connection", "keep-alive")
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
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_DOWNLOAD)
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
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_DOWNLOAD)
        putExtra(AgentForegroundService.EXTRA_TEXT, text)
      }
      appContext.startService(intent)
    } catch (_: Exception) {
    }
  }

  private fun stopForegroundIfIdle() {
    try {
      val intent = Intent(appContext, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_STOP
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_DOWNLOAD)
      }
      appContext.startService(intent)
    } catch (_: Exception) {
    }
  }
}
