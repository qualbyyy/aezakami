package ru.qualby.aezakamiai

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import androidx.annotation.Keep
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Locale
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/** Owns one microphone session and the local speech packs used by that session. */
@Keep
class AndroidDictation(context: Context, private val emit: (String, String, String) -> Unit) {
  companion object {
    private const val SAMPLE_RATE = 16_000
    private const val SESSION_LIMIT_MS = 120_000L
    private const val PACK_REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239"
    private val packs = linkedMapOf(
      "ru" to "en-ru-uk", "en" to "en-ru-uk", "uk" to "en-ru-uk",
      "be" to "be", "de" to "fr-de", "fr" to "fr-de", "es" to "en-es-it-pt",
      "it" to "en-es-it-pt", "pt" to "en-es-it-pt", "zh" to "zh", "ja" to "ja",
      "ko" to "ko", "ar" to "ar", "fa" to "fa", "tr" to "tr-az",
      "az" to "tr-az", "pl" to "pl-cs-sk", "cs" to "pl-cs-sk", "sk" to "pl-cs-sk",
      "hi" to "hi-mr-ur", "mr" to "hi-mr-ur", "ur" to "hi-mr-ur", "el" to "el",
      "sv" to "nl-sv-no-da-is-af", "nl" to "nl-sv-no-da-is-af", "da" to "nl-sv-no-da-is-af",
      "kk" to "kk-ky", "ky" to "kk-ky", "tg" to "tg", "vi" to "vi",
      "id" to "id-ms", "ms" to "id-ms", "th" to "th-lo", "lo" to "th-lo",
      "ro" to "ro-sq", "sq" to "ro-sq", "mn" to "mn", "my" to "my",
    )

    @JvmStatic private external fun nativeClearModel()
    @JvmStatic private external fun nativeRecognize(model: String, vad: String, language: String, source: AudioSource): String?
  }

  private val packDir = File(context.noBackupFilesDir, "dictation/$PACK_REVISION")
  private val worker = ScheduledThreadPoolExecutor(1).apply {
    removeOnCancelPolicy = true
    setExecuteExistingDelayedTasksAfterShutdownPolicy(false)
  }
  // Both the model and its eviction are confined to the microphone worker.
  private var modelEviction: ScheduledFuture<*>? = null
  @Volatile private var active: Capture? = null
  @Volatile private var downloading = false

  private class Capture(val id: String) {
    @Volatile var stop = false
    @Volatile var cancel = false
  }

  fun languages(): String {
    val vadReady = File(packDir, "silero_vad.onnx").isFile
    return JSONArray().apply {
      for ((code, pack) in packs) {
        put(JSONObject().put("code", code)
          .put("label", Locale.forLanguageTag(code).getDisplayLanguage(Locale.forLanguageTag("ru")))
          .put("installed", vadReady && File(packDir, "$pack.tzf").isFile))
      }
    }.toString()
  }

  @Synchronized
  fun download(request: String, language: String) {
    val pack = packs[language] ?: run {
      emit(request, "download_error", "")
      return
    }
    if (downloading || active != null) {
      emit(request, "busy", "")
      return
    }
    downloading = true
    worker.execute {
      try {
        require(packDir.isDirectory || packDir.mkdirs())
        check(packDir.usableSpace > 120L * 1024 * 1024)
        val vadDone = File(packDir, "silero_vad.onnx").isFile
        var reportedPct = if (vadDone) 10 else 1
        val emitMono = { nextPct: Int ->
          val clamped = nextPct.coerceIn(0, 99)
          if (clamped > reportedPct) {
            reportedPct = clamped
            emit(request, "progress", clamped.toString())
          }
        }
        emit(request, "progress", reportedPct.toString())
        installFile("silero_vad.onnx", 4L * 1024 * 1024) { pct ->
          emitMono((pct * 12) / 100)
        }
        installFile("$pack.tzf", 100L * 1024 * 1024) { pct ->
          emitMono(12 + (pct * 87) / 100)
        }
        emit(request, "downloaded", "")
      } catch (_: Exception) {
        emit(request, "download_error", "")
      } finally {
        downloading = false
      }
    }
  }

  private fun installFile(name: String, maxSize: Long, onProgress: ((Int) -> Unit)? = null) {
    val target = File(packDir, name)
    if (target.isFile) {
      onProgress?.invoke(100)
      return
    }
    val temporary = File.createTempFile("speech-", ".part", packDir)
    val connection = URL("https://huggingface.co/TelegramMessenger/TinyASR/resolve/$PACK_REVISION/models/$name.gz")
      .openConnection() as HttpURLConnection
    try {
      connection.connectTimeout = 20_000
      connection.readTimeout = 30_000
      val expectedBytes = connection.contentLengthLong.takeIf { it > 0L } ?: (if (name.endsWith(".onnx")) 2_000_000L else 36_000_000L)
      var lastPct = -1
      var rawRead = 0L
      val countingStream = object : java.io.FilterInputStream(connection.inputStream.buffered()) {
        override fun read(b: ByteArray, off: Int, len: Int): Int {
          val n = super.read(b, off, len)
          if (n > 0) {
            rawRead += n
            val pct = ((rawRead * 100L) / expectedBytes.coerceAtLeast(1L)).toInt().coerceIn(0, 99)
            if (pct != lastPct && pct % 2 == 0) {
              lastPct = pct
              onProgress?.invoke(pct)
            }
          }
          return n
        }
      }
      GZIPInputStream(countingStream).use { input ->
        temporary.outputStream().buffered().use { output ->
          val buffer = ByteArray(64 * 1024)
          var total = 0L
          while (!Thread.currentThread().isInterrupted) {
            val count = input.read(buffer)
            if (count == -1) break
            total += count
            check(total <= maxSize)
            output.write(buffer, 0, count)
          }
          check(total > 16 && !Thread.currentThread().isInterrupted)
        }
      }
      Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE)
    } finally {
      connection.disconnect()
      temporary.delete()
    }
  }

  @Synchronized
  fun stop(request: String? = null, cancelled: Boolean) {
    val capture = active ?: return
    if (request != null && request != capture.id) return
    if (cancelled) capture.cancel = true
    capture.stop = true
  }

  @Synchronized
  @SuppressLint("MissingPermission")
  fun start(request: String, language: String) {
    val pack = packs[language] ?: return
    if (downloading || active != null || LiteRtLocalEngine.isGeneratingNow() || LlamaCppLocalEngine.isGeneratingNow()) {
      emit(request, "busy", "")
      return
    }
    val modelFile = File(packDir, "$pack.tzf")
    val vadFile = File(packDir, "silero_vad.onnx")
    if (!modelFile.isFile || !vadFile.isFile) {
      emit(request, "missing", "")
      return
    }
    val capture = Capture(request)
    active = capture
    worker.execute {
      var source: AudioSource? = null
      var failed = false
      try {
        modelEviction?.cancel(false)
        if (capture.cancel) return@execute
        source = AudioSource(capture, emit)
        source.open()
        val error = nativeRecognize(modelFile.path, vadFile.path, language, source)
        failed = error != null || source.readFailed
      } catch (_: Exception) {
        failed = true
      } catch (_: LinkageError) {
        failed = true
      } finally {
        runCatching { source?.close() }
        if (!worker.isShutdown) {
          runCatching {
            modelEviction = worker.schedule({ nativeClearModel() }, 30, TimeUnit.SECONDS)
          }
        }
        active = null
        emit(request, if (capture.cancel) "cancelled" else if (failed) "error" else "done", "")
      }
    }
  }

  fun close() {
    stop(cancelled = true)
    worker.shutdownNow()
  }

  @Keep
  private class AudioSource(
    private val capture: Capture,
    private val emit: (String, String, String) -> Unit,
  ) {
    private val samples = ShortArray(SAMPLE_RATE / 10)
    private var recording: AudioRecord? = null
    private var startedAt = 0L
    private var lastLevelEmitAt = 0L
    var readFailed = false
      private set

    @SuppressLint("MissingPermission")
    fun open() {
      val format = AudioFormat.ENCODING_PCM_16BIT
      val mono = AudioFormat.CHANNEL_IN_MONO
      val minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, mono, format)
      check(minBuffer > 0)
      // Buffer the beginning of the utterance while a cold TinyASR model loads.
      val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE, mono, format,
        maxOf(minBuffer * 2, SAMPLE_RATE * 2 * Short.SIZE_BYTES))
      recording = recorder
      check(recorder.state == AudioRecord.STATE_INITIALIZED)
      recorder.startRecording()
      startedAt = SystemClock.elapsedRealtime()
      if (!capture.cancel) emit(capture.id, "ready", "")
    }

    fun readSamples(output: FloatArray): Int {
      if (capture.cancel) return -1
      if (capture.stop) return 0
      val recorder = recording ?: return -1
      if (SystemClock.elapsedRealtime() - startedAt > SESSION_LIMIT_MS) return 0
      val count = recorder.read(samples, 0, minOf(samples.size, output.size), AudioRecord.READ_BLOCKING)
      if (count <= 0) {
        readFailed = true
        return -1
      }
      var sumSq = 0.0
      for (i in 0 until count) {
        val norm = samples[i] / 32768f
        output[i] = norm
        sumSq += norm * norm
      }
      val nowMs = SystemClock.elapsedRealtime()
      if (nowMs - lastLevelEmitAt >= 75L) {
        lastLevelEmitAt = nowMs
        val rms = kotlin.math.sqrt(sumSq / count.coerceAtLeast(1))
        val level = (rms * 5.2).coerceIn(0.0, 1.0)
        emit(capture.id, "level", String.format(Locale.US, "%.2f", level))
      }
      return count
    }

    fun onTranscript(text: String, event: Int) {
      if (capture.cancel) return
      val kind = when (event) {
        1 -> "speech_start"
        2 -> "speech_end"
        3 -> "final"
        else -> "partial"
      }
      emit(capture.id, kind, text)
    }

    fun close() {
      val recorder = recording ?: return
      try {
        if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) recorder.stop()
      } finally {
        recorder.release()
      }
    }
  }
}
