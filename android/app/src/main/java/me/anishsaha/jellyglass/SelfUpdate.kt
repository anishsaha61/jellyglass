package me.anishsaha.jellyglass

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import androidx.lifecycle.Lifecycle
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * What only Android can do for an update of this app: describe an APK, and install it. Whether it may
 * be installed is decided in Rust (crates/jellyglass-updates).
 */
object SelfUpdate {
    // For Native.appInstall, next to PackageInstaller's own STATUS_ numbers (up to 8).
    private const val NEEDS_PERMISSION = 100
    private const val FILE_CHANGED = 101
    private const val NOT_WRITTEN = 102
    private const val NO_SETTINGS = 103

    private const val CHANNEL = "updates"
    private const val UPDATED = 3
    private const val PREFS = "update"
    private const val STARTED = "started"

    private val worker = Executors.newSingleThreadExecutor()

    /** The one whose answers count, or -1. */
    @Volatile private var session = -1

    /** Counts installs and cancels, so that a cancelled one does not go on. */
    @Volatile private var round = 0

    @Suppress("DEPRECATION")
    @SuppressLint("PackageManagerGetSignatures") // Android 8, and Android 9 for files, know nothing else.
    private val flags = PackageManager.GET_SIGNATURES or
        if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else 0

    fun installed(context: Context): JSONObject =
        describe(context.packageManager.getPackageInfo(context.packageName, flags))

    /** Null if Android cannot read the file or its signature is not valid. */
    fun inspect(context: Context, path: String): JSONObject? =
        context.packageManager.getPackageArchiveInfo(path, flags)?.let(::describe)

    @Suppress("DEPRECATION")
    private fun describe(info: PackageInfo): JSONObject {
        val signers = (if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else null) ?: info.signatures
        return JSONObject()
            .put("package", info.packageName)
            .put("versionName", info.versionName ?: "")
            .put("versionCode", PackageInfoCompat.getLongVersionCode(info))
            .put("signers", JSONArray(signers.orEmpty().map { hex(MessageDigest.getInstance("SHA-256").digest(it.toByteArray())) }))
    }

    private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

    private fun report(status: Int, detail: String = "") {
        Log.i("Jellyglass", "update: status $status $detail")
        Native.appInstall(status, detail)
    }

    fun install(context: Context, path: String, sha256: String) {
        val mine = ++round
        worker.execute {
            if (!context.packageManager.canRequestPackageInstalls()) {
                report(NEEDS_PERMISSION)
                return@execute
            }
            try {
                commit(context, File(path), sha256, mine)
            } catch (e: IOException) {
                report(NOT_WRITTEN, e.toString())
            } catch (e: RuntimeException) { // SecurityException, IllegalStateException
                report(PackageInstaller.STATUS_FAILURE, e.toString())
            }
        }
    }

    @SuppressLint("RequestInstallPackagesPolicy") // about Google Play, where this app is not
    private fun commit(context: Context, apk: File, sha256: String, mine: Int) {
        val installer = context.packageManager.packageInstaller
        abandonAll(installer)
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(context.packageName)
        params.setSize(apk.length())
        params.setInstallReason(PackageManager.INSTALL_REASON_USER)
        // A wish. Android asks the user anyway whenever its own conditions are not met.
        if (Build.VERSION.SDK_INT >= 31 && !context.resources.getBoolean(R.bool.test_always_ask)) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { s ->
            val sum = MessageDigest.getInstance("SHA-256")
            s.openWrite("jellyglass.apk", 0, apk.length()).use { out ->
                apk.inputStream().use { file ->
                    val buffer = ByteArray(1 shl 16)
                    while (true) {
                        val n = file.read(buffer)
                        if (n < 0) break
                        sum.update(buffer, 0, n)
                        out.write(buffer, 0, n)
                    }
                }
                s.fsync(out)
            }
            // What was checked is what is installed.
            if (hex(sum.digest()) != sha256) {
                s.abandon()
                report(FILE_CHANGED)
                return
            }
            if (mine != round) {
                s.abandon()
                return
            }
            session = id
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(STARTED, true).commit()
            // Mutable: Android adds the result to it. Explicit, and the receiver is not exported.
            val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val answer = Intent(context, UpdateReceiver::class.java).setAction(UpdateReceiver.STATUS)
            s.commit(PendingIntent.getBroadcast(context, id, answer, PendingIntent.FLAG_UPDATE_CURRENT or mutable).intentSender)
        }
    }

    private fun abandonAll(installer: PackageInstaller) {
        session = -1
        for (old in installer.mySessions) {
            try {
                installer.abandonSession(old.sessionId)
            } catch (e: SecurityException) { // gone in the meantime
                Log.i("Jellyglass", "update: old session: ${e.javaClass.simpleName}")
            }
        }
    }

    fun cancel(context: Context) {
        round++
        worker.execute {
            started(context, false)
            abandonAll(context.packageManager.packageInstaller)
        }
    }

    private fun started(context: Context, on: Boolean) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(STARTED, on).apply()

    fun result(context: Context, intent: Intent) {
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        if (id != session) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val ask = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
            val from = Bridge.activity.get()?.takeIf { it.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) }
            Log.i("Jellyglass", "update: Android asks the user")
            if (ask != null && from != null) {
                from.startActivity(ask)
                return
            }
            // Nobody is looking. The panel offers it again.
            cancel(context)
            report(PackageInstaller.STATUS_FAILURE_ABORTED)
            return
        }
        session = -1
        started(context, false)
        report(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty())
    }

    /** Android's page "Install unknown apps" for this app. Some versions end the app when it is allowed (reported for Android 11). */
    fun askPermission(context: Context) {
        val page = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", context.packageName, null))
        try {
            Bridge.activity.get()?.startActivity(page)
        } catch (e: ActivityNotFoundException) {
            report(NO_SETTINGS)
        }
    }

    /** The first thing the new version does. Android closes the app for an update and does not open it again. */
    fun updated(context: Context) {
        if (!context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(STARTED, false)) return
        started(context, false)
        val manager = context.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, context.getString(R.string.updates), NotificationManager.IMPORTANCE_DEFAULT),
        )
        val version = context.packageManager.getPackageInfo(context.packageName, 0).versionName
        val open = PendingIntent.getActivity(
            context, 0, context.packageManager.getLaunchIntentForPackage(context.packageName), PendingIntent.FLAG_IMMUTABLE,
        )
        val note = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.updated, version))
            .setContentText(context.getString(R.string.updated_open))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        manager.notify(UPDATED, note)
    }

    fun opened(context: Context) = context.getSystemService(NotificationManager::class.java).cancel(UPDATED)
}

/** Not exported: only Android sends these. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            STATUS -> SelfUpdate.result(context.applicationContext, intent)
            Intent.ACTION_MY_PACKAGE_REPLACED -> SelfUpdate.updated(context.applicationContext)
        }
    }

    companion object {
        const val STATUS = "me.anishsaha.jellyglass.UPDATE_STATUS"
    }
}
