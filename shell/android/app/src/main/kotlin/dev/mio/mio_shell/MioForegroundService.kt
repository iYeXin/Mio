package dev.mio.mio_shell

import android.app.ActivityManager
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

/**
 * Keeps the process alive while a long task runs in the WebView.
 *
 * The notification is required by Android: a foreground service without one is
 * killed. `dataSync` is the right type for downloads and uploads.
 */
class MioForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra("title") ?: "Mio"
        val text = intent?.getStringExtra("text") ?: "Running in the background"
        val type = foregroundTypeMask(intent?.getStringExtra("type") ?: "dataSync")
        val notification = buildNotification(this, title, text)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && type != 0) {
                startForeground(NOTIFICATION_ID, notification, type)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            running = true
        } catch (error: Exception) {
            running = false
            stopSelf()
            throw error
        }
        // START_STICKY would restart an empty service after the Flutter engine
        // and page are gone, which is not the lifetime this API promises.
        return START_NOT_STICKY
    }

    /**
     * Android 15+ gives dataSync foreground services a daily runtime budget.
     * The system calls this before the timeout becomes an ANR; stop cleanly.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        running = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        running = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        const val NOTIFICATION_ID = 4101
        const val CHANNEL_ID = "mio.foreground"

        fun start(context: Context, title: String, text: String, type: String) {
            val intent = Intent(context, MioForegroundService::class.java).apply {
                putExtra("title", title)
                putExtra("text", text)
                putExtra("type", type)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, MioForegroundService::class.java))
        }

        /**
         * Whether the service is really running.
         *
         * The static flag only tracks this process: after a kill/restart it can
         * disagree with the system. `getRunningServices` answers for real, but it
         * may return an empty list (or miss a service started moments ago), so the
         * flag is the fallback rather than the source of truth.
         */
        @Suppress("DEPRECATION")
        fun isRunning(context: Context): Boolean {
            val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val services = manager?.getRunningServices(Int.MAX_VALUE).orEmpty()
            if (services.isEmpty()) return running
            return services.any { info ->
                info.service.className == MioForegroundService::class.java.name
            }
        }

        @Volatile
        var running: Boolean = false

        /** Maps a config type name to ServiceInfo's foreground-service bit. */
        fun foregroundTypeMask(type: String): Int = when (type) {
            "dataSync" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            "mediaPlayback" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            "phoneCall" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
            "location" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            "connectedDevice" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            "mediaProjection" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            "camera" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
            "microphone" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            "health" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH
            "remoteMessaging" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            "specialUse" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            else -> 0
        }

        fun buildNotification(context: Context, title: String, text: String): Notification {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Background work",
                    NotificationManager.IMPORTANCE_LOW,
                )
                manager.createNotificationChannel(channel)
            }

            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val pending = launch?.let {
                PendingIntent.getActivity(
                    context,
                    0,
                    it,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }

            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, CHANNEL_ID)
            } else {
                Notification.Builder(context)
            }
            return builder
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(R.drawable.ic_mio_notification)
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .apply {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                    }
                }
                .apply { if (pending != null) setContentIntent(pending) }
                .build()
        }
    }
}
