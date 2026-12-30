package ru.qualby.aezakamiai

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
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
  }

  override fun onCreate() {
    super.onCreate()
    createChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_STOP_REQUESTED -> {
        val bcast = Intent(ACTION_STOP_REQUESTED).setPackage(packageName)
        sendBroadcast(bcast)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_UPDATE -> {
        val text = intent.getStringExtra(EXTRA_TEXT) ?: "Выполняет задачу…"
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildNotification(text))
        return START_NOT_STICKY
      }
      else -> {
        val text = intent?.getStringExtra(EXTRA_TEXT) ?: "Выполняет задачу…"
        val notif = buildNotification(text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
          startForeground(NOTIF_ID, notif)
        }
        return START_NOT_STICKY
      }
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

  private fun buildNotification(text: String): Notification {
    val copy = localizedCopy()
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPending = PendingIntent.getActivity(
      this,
      1,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val stopIntent = Intent(this, AgentForegroundService::class.java).apply {
      action = ACTION_STOP_REQUESTED
    }
    val stopPending = PendingIntent.getService(
      this,
      2,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(copy.title)
      .setContentText(text)
      .setContentIntent(openPending)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .addAction(0, copy.stop, stopPending)
      .build()
  }
}
