package me.anishsaha.jellyglass

import android.app.Application
import android.content.Context
import android.media.MediaCodecList
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Starts the Rust runtime, which lives as long as the process. */
class JellyglassApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Bridge.app = this
        System.loadLibrary("jellyglass_android")
        val decoders = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
            .filterNot { it.isEncoder }
            .flatMap { it.supportedTypes.asList() }
            .distinct()
        val version = packageManager.getPackageInfo(packageName, 0).versionName ?: "0"
        Native.init(
            this,
            JSONObject()
                .put("privateDir", noBackupFilesDir.path)
                .put("cacheDir", cacheDir.path)
                .put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}")
                .put("deviceId", deviceId())
                .put("version", version)
                .put("decoders", JSONArray(decoders))
                .toString(),
        )
    }

    private fun deviceId(): String {
        val prefs = getSharedPreferences("device", Context.MODE_PRIVATE)
        return prefs.getString("id", null)
            ?: UUID.randomUUID().toString().also { prefs.edit().putString("id", it).apply() }
    }
}
