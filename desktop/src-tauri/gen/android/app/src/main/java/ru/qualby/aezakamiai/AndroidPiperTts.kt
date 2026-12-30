package ru.qualby.aezakamiai

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import androidx.annotation.Keep
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * On-demand offline neural TTS powered by sherpa-onnx v1.12.36 + Piper VITS models (with espeak-ng).
 * Voice packs are downloaded into noBackupFilesDir/piper-tts/<lang>/ only when requested by the user.
 */
@Keep
class AndroidPiperTts(
  context: Context,
  private val emitSpeechEvent: (String, String) -> Unit,
  private val emitPackEvent: (String, String, String) -> Unit,
) {
  data class VoicePack(
    val code: String,
    val label: String,
    val archiveUrl: String,
    val onnxFile: String,
    val sizeBytes: Long,
  )

  companion object {
    private const val BASE_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models"
    private const val MIN_FREE_BYTES = 180L * 1024 * 1024
    private const val MAX_EXTRACTED_BYTES = 260L * 1024 * 1024

    val PACKS = linkedMapOf(
      "ru" to VoicePack(
        code = "ru",
        label = "Русский (Ирина)",
        archiveUrl = "$BASE_URL/vits-piper-ru_RU-irina-medium-int8.tar.bz2",
        onnxFile = "ru_RU-irina-medium.onnx",
        sizeBytes = 21_149_417L,
      ),
      "en" to VoicePack(
        code = "en",
        label = "English (Lessac)",
        archiveUrl = "$BASE_URL/vits-piper-en_US-lessac-medium-int8.tar.bz2",
        onnxFile = "en_US-lessac-medium.onnx",
        sizeBytes = 20_969_179L,
      ),
      "zh" to VoicePack(
        code = "zh",
        label = "中文 (Huayan)",
        archiveUrl = "$BASE_URL/vits-piper-zh_CN-huayan-medium.tar.bz2",
        onnxFile = "zh_CN-huayan-medium.onnx",
        sizeBytes = 67_255_926L,
      ),
      "es" to VoicePack(
        code = "es",
        label = "Español (Davefx)",
        archiveUrl = "$BASE_URL/vits-piper-es_ES-davefx-medium-int8.tar.bz2",
        onnxFile = "es_ES-davefx-medium.onnx",
        sizeBytes = 21_171_632L,
      ),
      "de" to VoicePack(
        code = "de",
        label = "Deutsch (Thorsten)",
        archiveUrl = "$BASE_URL/vits-piper-de_DE-thorsten-medium-int8.tar.bz2",
        onnxFile = "de_DE-thorsten-medium.onnx",
        sizeBytes = 20_949_833L,
      ),
    )

    private fun baseLang(language: String): String =
      language.trim().lowercase().substringBefore('-').substringBefore('_')
  }

  private val appContext = context.applicationContext
  private val rootDir = File(appContext.noBackupFilesDir, "piper-tts")
  private val downloadExecutor = Executors.newSingleThreadExecutor()
  private val speechExecutor = Executors.newSingleThreadExecutor()

  private val sessionSeq = AtomicLong(0L)
  @Volatile private var activeSessionId: String? = null
  @Volatile private var downloadingLang: String? = null
  @Volatile private var currentTrack: AudioTrack? = null

  private val engineLock = Any()
  private var loadedLang: String? = null
  private var engine: OfflineTts? = null

  private fun packDir(code: String): File = File(rootDir, code)

  private fun findOnnxFile(dir: File): File? {
    if (!dir.isDirectory) return null
    val direct = dir.listFiles()?.firstOrNull { it.isFile && it.name.endsWith(".onnx") }
    if (direct != null) return direct
    return dir.listFiles()?.firstOrNull { it.isDirectory }
      ?.listFiles()?.firstOrNull { it.isFile && it.name.endsWith(".onnx") }
  }

  private fun resolveModelFiles(code: String): Triple<File, File, File>? {
    val dir = packDir(code)
    val onnx = findOnnxFile(dir) ?: return null
    val modelRoot = onnx.parentFile ?: return null
    val tokens = File(modelRoot, "tokens.txt")
    val dataDir = File(modelRoot, "espeak-ng-data")
    val phontab = File(dataDir, "phontab")
    if (onnx.length() <= 1024L || !tokens.isFile || tokens.length() <= 0L) return null
    if (!dataDir.isDirectory || !phontab.isFile || phontab.length() <= 0L) return null
    return Triple(onnx, tokens, dataDir)
  }

  fun isInstalled(language: String): Boolean {
    val code = baseLang(language)
    if (!PACKS.containsKey(code)) return false
    return resolveModelFiles(code) != null
  }

  fun packsJson(): String {
    return JSONArray().apply {
      for ((code, pack) in PACKS) {
        put(
          JSONObject()
            .put("code", code)
            .put("label", pack.label)
            .put("sizeBytes", pack.sizeBytes)
            .put("installed", resolveModelFiles(code) != null)
            .put("downloading", downloadingLang == code)
        )
      }
    }.toString()
  }

  @Synchronized
  fun download(request: String, language: String) {
    val code = baseLang(language)
    val pack = PACKS[code] ?: run {
      emitPackEvent(request, "error", "Неизвестный голосовой пакет")
      return
    }
    if (resolveModelFiles(code) != null) {
      emitPackEvent(request, "downloaded", code)
      return
    }
    if (downloadingLang != null) {
      emitPackEvent(request, "busy", downloadingLang.orEmpty())
      return
    }
    downloadingLang = code
    emitPackEvent(request, "downloading", "0")
    downloadExecutor.execute {
      val tmpArchive = File(rootDir, "$code.tar.bz2.part")
      val tmpDir = File(rootDir, "$code.extract")
      val destDir = packDir(code)
      var conn: HttpURLConnection? = null
      try {
        require(rootDir.isDirectory || rootDir.mkdirs()) { "Не удалось создать папку голосов" }
        if (rootDir.usableSpace < MIN_FREE_BYTES) {
          throw IllegalStateException("Недостаточно места (нужно ~180 МБ свободно)")
        }
        tmpArchive.delete()
        tmpDir.deleteRecursively()

        var urlStr = pack.archiveUrl
        var redirects = 0
        val activeConn: HttpURLConnection
        while (true) {
          val c = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 20_000
            readTimeout = 45_000
            setRequestProperty("User-Agent", "aezakami-android")
          }
          conn = c
          val httpCode = c.responseCode
          if (httpCode in listOf(301, 302, 303, 307, 308)) {
            val loc = c.getHeaderField("Location") ?: throw IllegalStateException("Пустой редирект")
            c.disconnect()
            conn = null
            redirects++
            if (redirects > 6) throw IllegalStateException("Слишком много редиректов")
            urlStr = URL(URL(urlStr), loc).toString()
            continue
          }
          if (httpCode != HttpURLConnection.HTTP_OK) {
            throw IllegalStateException("Ошибка загрузки (HTTP $httpCode)")
          }
          activeConn = c
          break
        }

        val total = activeConn.contentLengthLong.takeIf { it > 0L } ?: pack.sizeBytes
        var downloaded = 0L
        var lastPct = -1
        activeConn.inputStream.use { input ->
          FileOutputStream(tmpArchive).use { out ->
            val buf = ByteArray(64 * 1024)
            while (true) {
              val n = input.read(buf)
              if (n < 0) break
              out.write(buf, 0, n)
              downloaded += n
              val pct = ((downloaded * 100L) / total.coerceAtLeast(1L)).toInt().coerceIn(0, 99)
              if (pct != lastPct && pct % 2 == 0) {
                lastPct = pct
                emitPackEvent(request, "progress", pct.toString())
              }
            }
            out.flush()
          }
        }
        activeConn.disconnect()
        conn = null

        emitPackEvent(request, "extracting", "99")
        require(tmpDir.mkdirs()) { "Не удалось создать временную папку" }
        val tmpRootCanonical = tmpDir.canonicalPath + File.separator
        var extractedBytes = 0L

        FileInputStream(tmpArchive).use { fis ->
          BufferedInputStream(fis).use { bis ->
            BZip2CompressorInputStream(bis).use { bzis ->
              TarArchiveInputStream(bzis).use { tis ->
                while (true) {
                  val entry = tis.nextEntry ?: break
                  val rawName = entry.name.replace('\\', '/')
                  val cleanName = rawName.removePrefix("./").trimStart('/')
                  if (cleanName.isBlank()) continue
                  // Flatten top-level vits-piper-* wrapper directory if present; preserve espeak-ng-data/
                  val firstSeg = cleanName.substringBefore('/')
                  val relative = if (firstSeg.startsWith("vits-piper-") && cleanName.contains('/')) {
                    cleanName.substringAfter('/')
                  } else {
                    cleanName
                  }
                  if (relative.isBlank()) continue
                  val outFile = File(tmpDir, relative)
                  val canonical = outFile.canonicalPath
                  if (!canonical.startsWith(tmpRootCanonical)) {
                    throw SecurityException("Небезопасный путь в архиве: ${entry.name}")
                  }
                  if (entry.isDirectory) {
                    outFile.mkdirs()
                  } else {
                    outFile.parentFile?.mkdirs()
                    FileOutputStream(outFile).use { fos ->
                      val buf = ByteArray(64 * 1024)
                      while (true) {
                        val n = tis.read(buf)
                        if (n < 0) break
                        extractedBytes += n
                        if (extractedBytes > MAX_EXTRACTED_BYTES) {
                          throw IllegalStateException("Архив голоса превысил лимит размера")
                        }
                        fos.write(buf, 0, n)
                      }
                    }
                  }
                }
              }
            }
          }
        }

        destDir.deleteRecursively()
        if (!tmpDir.renameTo(destDir)) {
          tmpDir.copyRecursively(destDir, overwrite = true)
          tmpDir.deleteRecursively()
        }
        if (resolveModelFiles(code) == null) {
          destDir.deleteRecursively()
          throw IllegalStateException("Файлы голоса неполные после распаковки")
        }
        emitPackEvent(request, "downloaded", code)
      } catch (e: Exception) {
        tmpDir.deleteRecursively()
        emitPackEvent(request, "error", e.message ?: "Ошибка установки голоса")
      } finally {
        try { conn?.disconnect() } catch (_: Exception) {}
        tmpArchive.delete()
        downloadingLang = null
      }
    }
  }

  fun deletePack(language: String): Boolean {
    val code = baseLang(language)
    if (downloadingLang == code) return false
    stop()
    synchronized(engineLock) {
      if (loadedLang == code) {
        runCatching { engine?.free() }
        engine = null
        loadedLang = null
      }
    }
    return packDir(code).deleteRecursively()
  }

  private fun getOrLoadEngine(code: String): OfflineTts? {
    val files = resolveModelFiles(code) ?: return null
    synchronized(engineLock) {
      if (loadedLang == code && engine != null) return engine
      runCatching { engine?.free() }
      engine = null
      loadedLang = null
      return try {
        val (onnx, tokens, dataDir) = files
        val vits = OfflineTtsVitsModelConfig(
          model = onnx.absolutePath,
          tokens = tokens.absolutePath,
          dataDir = dataDir.absolutePath,
        )
        val config = OfflineTtsConfig(
          model = OfflineTtsModelConfig(
            vits = vits,
            numThreads = 2,
            debug = false,
            provider = "cpu",
          ),
        )
        val created = OfflineTts(assetManager = null, config = config)
        engine = created
        loadedLang = code
        created
      } catch (_: Throwable) {
        engine = null
        loadedLang = null
        null
      }
    }
  }

  fun speak(id: String, text: String, language: String, append: Boolean): Boolean {
    val code = baseLang(language)
    if (resolveModelFiles(code) == null) return false
    val clean = text.trim()
    if (clean.isEmpty()) {
      emitSpeechEvent(id, "done")
      return true
    }
    val mySeq = if (!append || activeSessionId != id) {
      stopInternal()
      activeSessionId = id
      sessionSeq.incrementAndGet()
    } else {
      sessionSeq.get()
    }

    speechExecutor.execute {
      if (sessionSeq.get() != mySeq || activeSessionId != id) return@execute
      val tts = getOrLoadEngine(code)
      if (tts == null) {
        if (activeSessionId == id) emitSpeechEvent(id, "unavailable")
        return@execute
      }
      var track: AudioTrack? = null
      try {
        val audio = synchronized(engineLock) {
          if (engine !== tts || sessionSeq.get() != mySeq || activeSessionId != id) return@execute
          tts.generate(text = clean, sid = 0, speed = 1.0f)
        }
        if (sessionSeq.get() != mySeq || activeSessionId != id) return@execute
        val samples = audio.samples
        val sr = audio.sampleRate
        if (samples.isEmpty() || sr <= 0) {
          emitSpeechEvent(id, "done")
          return@execute
        }
        val minBuf = AudioTrack.getMinBufferSize(
          sr,
          AudioFormat.CHANNEL_OUT_MONO,
          AudioFormat.ENCODING_PCM_FLOAT,
        ).coerceAtLeast(8192)
        track = AudioTrack.Builder()
          .setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_ASSISTANT)
              .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
              .build()
          )
          .setAudioFormat(
            AudioFormat.Builder()
              .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
              .setSampleRate(sr)
              .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
              .build()
          )
          .setBufferSizeInBytes(minBuf * 2)
          .setTransferMode(AudioTrack.MODE_STREAM)
          .build()
        currentTrack = track
        track.play()
        if (sessionSeq.get() == mySeq && activeSessionId == id) {
          emitSpeechEvent(id, "chunk_start")
        }

        var offset = 0
        var writeFailed = false
        val chunk = 4096
        while (offset < samples.size) {
          if (sessionSeq.get() != mySeq || activeSessionId != id) break
          val len = minOf(chunk, samples.size - offset)
          val written = track.write(samples, offset, len, AudioTrack.WRITE_BLOCKING)
          if (written <= 0) {
            writeFailed = true
            break
          }
          offset += written
        }
        if (sessionSeq.get() == mySeq && activeSessionId == id) {
          if (writeFailed) {
            emitSpeechEvent(id, "error")
          } else {
            val totalFrames = offset.toLong()
            val maxWaitMs = ((totalFrames * 1000L) / sr.coerceAtLeast(1) + 400L).coerceIn(250L, 4500L)
            val deadline = android.os.SystemClock.elapsedRealtime() + maxWaitMs
            while (sessionSeq.get() == mySeq && activeSessionId == id && android.os.SystemClock.elapsedRealtime() < deadline) {
              if (track.playbackHeadPosition.toLong() >= totalFrames) break
              try { Thread.sleep(25L) } catch (_: InterruptedException) { break }
            }
            if (sessionSeq.get() == mySeq && activeSessionId == id) {
              emitSpeechEvent(id, "done")
            }
          }
        }
      } catch (_: Throwable) {
        if (sessionSeq.get() == mySeq && activeSessionId == id) {
          emitSpeechEvent(id, "error")
        }
      } finally {
        if (currentTrack === track) currentTrack = null
        runCatching { track?.stop() }
        runCatching { track?.release() }
      }
    }
    return true
  }

  private fun stopInternal() {
    sessionSeq.incrementAndGet()
    activeSessionId = null
    val track = currentTrack
    currentTrack = null
    runCatching { track?.pause() }
    runCatching { track?.flush() }
    runCatching { track?.stop() }
  }

  fun stop() {
    stopInternal()
  }

  fun close() {
    stopInternal()
    synchronized(engineLock) {
      runCatching { engine?.free() }
      engine = null
      loadedLang = null
    }
    downloadExecutor.shutdownNow()
    speechExecutor.shutdownNow()
  }
}
