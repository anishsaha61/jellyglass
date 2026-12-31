package me.anishsaha.jellyglass

import android.app.Activity
import android.app.Application
import android.content.Context
import android.media.MediaCodecList
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import kotlin.concurrent.thread

/** Starts the Rust runtime, which lives as long as the process. */
class JellyglassApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Bridge.app = this
        System.loadLibrary("jellyglass_android")
        Native.init()
        registerActivityLifecycleCallbacks(Visibility())
        thread(name = "jg-start") {
            Native.start(this, startup())
            watchNetwork()
        }
    }

    private fun startup(): String {
        val decoders = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
            .filterNot { it.isEncoder }
            .flatMap { it.supportedTypes.asList() }
            .distinct()
        val version = packageManager.getPackageInfo(packageName, 0).versionName ?: "0"
        return JSONObject()
            .put("filesDir", filesDir.path)
            .put("privateDir", noBackupFilesDir.path)
            .put("cacheDir", cacheDir.path)
            .put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}")
            .put("deviceId", deviceId())
            .put("version", version)
            .put("decoders", JSONArray(decoders))
            .put("installed", SelfUpdate.installed(this))
            .put("testReleases", getString(R.string.test_releases))
            .toString()
    }

    private fun deviceId(): String {
        val prefs = getSharedPreferences("device", Context.MODE_PRIVATE)
        return prefs.getString("id", null)
            ?: UUID.randomUUID().toString().also { prefs.edit().putString("id", it).apply() }
    }

    /** Any network, also a VPN or a Wi-Fi without internet: the server may be on either. */
    private fun watchNetwork() {
        val any = NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        getSystemService(ConnectivityManager::class.java).registerNetworkCallback(
            any,
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = Native.networkAvailable()
            },
        )
    }

    /** The app is on screen while any of its Activities is, so opening the player is not leaving. */
    private class Visibility : ActivityLifecycleCallbacks {
        private var started = 0

        override fun onActivityStarted(activity: Activity) {
            if (started++ == 0) Native.visible(true)
        }

        override fun onActivityStopped(activity: Activity) {
            if (--started == 0) Native.visible(false)
        }

        override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
        override fun onActivityResumed(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = Unit
    }
}
