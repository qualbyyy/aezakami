package ru.qualby.aezakamiai

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.NotificationCompat

class AgentForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "aezakami_agent_work"
    const val NOTIF_ID = 4102
    const val ACTION_START = "ru.qualby.aezakamiai.AGENT_START"
    const val ACTION_UPDATE = "ru.qualby.aezakamiai.AGENT_UPDATE"
    const val ACTION_STOP = "ru.qualby.aezakamiai.AGENT_STOP"
    const val ACTION_STOP_REQUESTED = "ru.qualby.aezakamiai.AGENT_STOP_REQUESTED"
    const val EXTRA_TEXT = "extra_text"
    const val EXTRA_WORK = "extra_work"
    const val WORK_AGENT = "agent"
    const val WORK_LITERT = "litert"
    const val WORK_LLAMA = "llama"
    const val WORK_DOWNLOAD = "download"

    fun postAgentNotification(context: Context, title: String, text: String) {
      val manager = NotificationManagerCompat.from(context)
      if (!manager.areNotificationsEnabled()) return
      val notification = NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.mipmap.ic_launcher)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(openApp(context))
        .setAutoCancel(true)
        .build()
      // Permission can be revoked between checking settings and posting.
      runCatching { manager.notify(NOTIF_ID + 1, notification) }
    }

    private fun openApp(context: Context): PendingIntent {
      val intent = Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      return PendingIntent.getActivity(
        context, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
  }

  override fun onCreate() {
    super.onCreate()
    createChannel()
  }

  private val activeWork = linkedMapOf<String, String>()
  private var agentWakeLock: PowerManager.WakeLock? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val work = intent?.getStringExtra(EXTRA_WORK) ?: WORK_AGENT
    val text = intent?.getStringExtra(EXTRA_TEXT) ?: "Выполняет задачу…"
    when (intent?.action) {
      ACTION_START -> {
        activeWork[work] = text
        // Every startForegroundService call must be followed by startForeground.
        val notification = currentNotification()
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
          } else {
            startForeground(NOTIF_ID, notification)
          }
        } catch (error: RuntimeException) {
          Log.w("AezakamiAgent", "Could not promote the foreground service", error)
          activeWork.remove(work)
          refreshNotification(startId)
          return START_NOT_STICKY
        }
        if (work == WORK_AGENT && agentWakeLock?.isHeld != true) {
          val power = getSystemService(PowerManager::class.java)
          agentWakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aezakami:Agent").apply {
            // Bound the lock even if the WebView disappears before its cleanup runs.
            acquire(30 * 60 * 1000L)
          }
        }
      }
      ACTION_UPDATE -> if (activeWork.containsKey(work)) {
        activeWork[work] = text
        refreshNotification(startId)
      } else if (activeWork.isEmpty()) {
        stopSelf(startId)
      }
      ACTION_STOP -> {
        activeWork.remove(work)
        if (work == WORK_AGENT) releaseAgentWakeLock()
        refreshNotification(startId)
      }
      ACTION_STOP_REQUESTED -> {
        // Keep downloads running when the user stops generation.
        activeWork.remove(WORK_AGENT)
        activeWork.remove(WORK_LITERT)
        activeWork.remove(WORK_LLAMA)
        releaseAgentWakeLock()
        sendBroadcast(Intent(ACTION_STOP_REQUESTED).setPackage(packageName))
        refreshNotification(startId)
      }
      else -> if (activeWork.isEmpty()) stopSelf(startId)
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    sendBroadcast(Intent(ACTION_STOP_REQUESTED).setPackage(packageName))
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    stopSelf()
  }

  override fun onDestroy() {
    releaseAgentWakeLock()
    super.onDestroy()
  }

  private fun releaseAgentWakeLock() {
    agentWakeLock?.let { if (it.isHeld) it.release() }
    agentWakeLock = null
  }

  private fun currentNotification(): Notification {
    val text = activeWork[WORK_AGENT] ?: activeWork.values.last()
    return buildNotification(text, activeWork.keys.any { it != WORK_DOWNLOAD })
  }

  private fun refreshNotification(startId: Int) {
    if (activeWork.isEmpty()) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf(startId)
    } else {
      getSystemService(NotificationManager::class.java).notify(NOTIF_ID, currentNotification())
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private data class NotifCopy(
    val channelName: String,
    val channelDesc: String,
    val title: String,
    val stop: String,
  )

  private fun localizedCopy(): NotifCopy {
    val lang = java.util.Locale.getDefault().language.lowercase()
    return when (lang) {
      "en" -> NotifCopy("Agent background tasks", "Keeps αezαkαmi agent active in the background", "αezαkαmi agent is running", "Stop")
      "es" -> NotifCopy("Tareas en segundo plano", "Mantiene activo αezαkαmi agent al minimizar", "αezαkαmi agent está activo", "Detener")
      "de" -> NotifCopy("Hintergrundaufgaben", "Hält αezαkαmi agent im Hintergrund aktiv", "αezαkαmi agent läuft", "Stopp")
      "zh" -> NotifCopy("后台任务", "在后台保持 αezαkαmi agent 运行", "αezαkαmi agent 正在运行", "停止")
      else -> NotifCopy("Фоновая работа агента", "Удерживает задачу αezαkαmi agent активной при сворачивании", "αezαkαmi agent работает", "Остановить")
    }
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
      val copy = localizedCopy()
      val ch = NotificationChannel(
        CHANNEL_ID,
        copy.channelName,
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = copy.channelDesc
        setShowBadge(false)
      }
      // createNotificationChannel is idempotent and refreshes localized name/description
      nm.createNotificationChannel(ch)
    }
  }

  private fun buildNotification(text: String, canStop: Boolean): Notification {
    val copy = localizedCopy()
    val stopIntent = Intent(this, AgentForegroundService::class.java).apply {
      action = ACTION_STOP_REQUESTED
    }
    val stopPending = PendingIntent.getService(
      this,
      2,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(copy.title)
      .setContentText(text)
      .setContentIntent(openApp(this))
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    if (canStop) builder.addAction(0, copy.stop, stopPending)
    return builder.build()
  }
}
