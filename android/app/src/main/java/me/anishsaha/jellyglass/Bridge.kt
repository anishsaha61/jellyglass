package me.anishsaha.jellyglass

import android.app.Activity
import android.content.ActivityNotFoundException
import android.app.Application
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import android.widget.Toast
import androidx.annotation.Keep
import java.lang.ref.WeakReference
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Rust -> Kotlin. Called from Rust threads; anything about views goes to the main thread. */
@Keep
object Bridge {
    lateinit var app: Application
    @Volatile var activity = WeakReference<MainActivity>(null)
    var player = WeakReference<PlayerActivity>(null)

    private val main = Handler(Looper.getMainLooper())
    private const val KEY = "jellyglass-secrets"
    private const val AES = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12

    @JvmStatic
    fun keyboard(kind: Int, restart: Boolean) {
        main.post { activity.get()?.keyboard(kind, restart) }
    }

    /** False if there is no window to open it from. */
    @JvmStatic
    fun launchPlayer(id: String): Boolean {
        val from: Activity = activity.get() ?: player.get() ?: return false
        main.post { from.startActivity(Intent(from, PlayerActivity::class.java).putExtra(PlayerActivity.ID, id)) }
        return true
    }

    @JvmStatic
    fun playerReady(id: String) {
        main.post { player.get()?.takeIf { it.id == id }?.ready() }
    }

    @JvmStatic
    fun closePlayer(id: String) {
        main.post { player.get()?.takeIf { it.id == id }?.close() }
    }

    @JvmStatic
    fun downloadService(on: Boolean) {
        main.post { if (on) DownloadService.start(app, activity.get()) else DownloadService.stop(app) }
    }

    @JvmStatic
    fun leave() {
        main.post { activity.get()?.moveTaskToBack(true) }
    }

    /** A web page, e.g. a trailer, in the app the phone has for it. */
    @JvmStatic
    fun openUrl(url: String) {
        main.post {
            val page = Uri.parse(url)
            if (page.scheme != "https") return@post
            Log.i("Jellyglass", "link to ${page.host}")
            try {
                app.startActivity(Intent(Intent.ACTION_VIEW, page).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(app, "No app on this phone can open links", Toast.LENGTH_LONG).show()
            }
        }
    }

    /** JSON about an APK file, or null if it is none. */
    @JvmStatic
    fun inspectApk(path: String): String? = SelfUpdate.inspect(app, path)?.toString()

    @JvmStatic
    fun installApk(path: String, sha256: String) = SelfUpdate.install(app, path, sha256)

    @JvmStatic
    fun cancelInstall() = SelfUpdate.cancel(app)

    @JvmStatic
    fun askInstallPermission() {
        main.post { SelfUpdate.askPermission(app) }
    }

    @JvmStatic
    fun clipboard(): String? =
        app.getSystemService(ClipboardManager::class.java).primaryClip
            ?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(app)?.toString()

    @JvmStatic
    fun encrypt(plain: String): String? = try {
        val cipher = Cipher.getInstance(AES).apply { init(Cipher.ENCRYPT_MODE, key()) }
        Base64.encodeToString(cipher.iv + cipher.doFinal(plain.toByteArray()), Base64.NO_WRAP)
    } catch (e: GeneralSecurityException) {
        Log.e("Jellyglass", "encrypt: ${e.javaClass.simpleName}")
        null
    }

    /** Null when the key is gone, e.g. after a restore to another phone: signed out, not an error. */
    @JvmStatic
    fun decrypt(sealed: String): String? = try {
        val bytes = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(AES)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_BYTES))
        String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
    } catch (e: GeneralSecurityException) {
        Log.w("Jellyglass", "decrypt: ${e.javaClass.simpleName}")
        null
    } catch (e: IllegalArgumentException) {
        null
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY, null) as? SecretKey)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }
            .generateKey()
    }
}
