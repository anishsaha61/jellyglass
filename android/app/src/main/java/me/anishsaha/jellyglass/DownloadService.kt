package me.anishsaha.jellyglass

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Keeps the process alive and the radio awake while Rust downloads, and shows the progress. Rust
 * decides when it starts and stops.
 */
class DownloadService : Service() {
    private val manager by lazy { getSystemService(NotificationManager::class.java) }
    private val thread = HandlerThread("jg-notification")
    private lateinit var worker: Handler
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    @Volatile private var stopped = false
    private var shown = ""

    private val refresh = object : Runnable {
        override fun run() {
            val status = Native.downloadStatus()
            if (stopped) return
            if (status != shown) {
                shown = status
                manager.notify(PROGRESS, progress(JSONObject(status)))
            }
            worker.postDelayed(this, 1000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == PAUSE) {
            Native.pauseDownloads()
            return START_NOT_STICKY
        }
        if (thread.isAlive) return START_NOT_STICKY
        channel(this)
        try {
            val first = progress(JSONObject().put("title", getString(R.string.downloads)).put("text", "").put("percent", -1))
            val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
            ServiceCompat.startForeground(this, PROGRESS, first, type)
        } catch (e: RuntimeException) { // no time left today, or started from the background
            Log.w("Jellyglass", "download service: ${e.javaClass.simpleName}")
            Native.downloadService(REFUSED)
            stopSelf()
            return START_NOT_STICKY
        }
        stayAwake()
        thread.start()
        worker = Handler(thread.looper).apply { post(refresh) }
        Native.downloadService(RUNNING)
        return START_NOT_STICKY
    }

    /** Android 15 and later: the daily allowance is used up. Not stopping within seconds is a crash. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.i("Jellyglass", "download service: time limit")
        Native.downloadService(TIME_LIMIT)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        val note = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.downloads_stopped))
            .setContentText(getString(R.string.downloads_continue))
            .setContentIntent(open())
            .setAutoCancel(true)
            .build()
        manager.notify(LIMIT, note)
    }

    override fun onDestroy() {
        stopped = true
        if (::worker.isInitialized) worker.removeCallbacksAndMessages(null)
        thread.quit()
        wake?.takeIf { it.isHeld }?.release()
        wifi?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    /** The service only lives while something is being downloaded, so its locks do too. */
    @SuppressLint("WakelockTimeout")
    @Suppress("DEPRECATION")
    private fun stayAwake() {
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jellyglass:downloads")
            .apply { setReferenceCounted(false); acquire() }
        wifi = applicationContext.getSystemService(WifiManager::class.java)
            ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "jellyglass:downloads")
            ?.apply { setReferenceCounted(false); acquire() }
    }

    /** Like the launcher does: brings the app back as it was, also with the player on top. */
    private fun open() = PendingIntent.getActivity(
        this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE,
    )

    private fun progress(s: JSONObject): Notification {
        val percent = s.getInt("percent")
        val pause = PendingIntent.getService(
            this, 1, Intent(this, DownloadService::class.java).setAction(PAUSE), PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(s.getString("title"))
            .setContentText(s.getString("text"))
            .setProgress(100, percent.coerceAtLeast(0), percent < 0)
            .setContentIntent(open())
            .addAction(0, getString(R.string.pause), pause)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .build()
    }

    companion object {
        private const val CHANNEL = "downloads"
        private const val PROGRESS = 1
        private const val LIMIT = 2
        private const val PAUSE = "pause"

        // For Native.downloadService
        private const val RUNNING = 0
        private const val TIME_LIMIT = 1
        private const val REFUSED = 2

        private fun channel(context: Context) {
            val channel = NotificationChannel(CHANNEL, context.getString(R.string.downloads), NotificationManager.IMPORTANCE_LOW)
            channel.setShowBadge(false)
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }

        fun start(context: Context, activity: Activity?) {
            context.getSystemService(NotificationManager::class.java).cancel(LIMIT)
            // Downloads run without it too, they are just not shown.
            if (Build.VERSION.SDK_INT >= 33 && activity != null &&
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            }
            try {
                ContextCompat.startForegroundService(context, Intent(context, DownloadService::class.java))
            } catch (e: IllegalStateException) { // the app is no longer on screen
                Log.w("Jellyglass", "download service: ${e.javaClass.simpleName}")
                Native.downloadService(REFUSED)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, DownloadService::class.java))
        }
    }
}
