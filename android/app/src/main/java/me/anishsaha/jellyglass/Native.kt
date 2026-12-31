package me.anishsaha.jellyglass

import android.content.Context
import android.view.Surface

/** Kotlin -> Rust. See crates/jellyglass-android/src/exports.rs. */
object Native {
    /** On the main thread, before anything else. */
    @JvmStatic external fun init()

    /** Opens everything on disk: once, on a worker thread. */
    @JvmStatic external fun start(context: Context, startup: String)

    @JvmStatic external fun surfaceChanged(surface: Surface, width: Int, height: Int, density: Float)
    @JvmStatic external fun surfaceDestroyed()
    @JvmStatic external fun insets(top: Int, bottom: Int, keyboard: Int, left: Int, right: Int)
    @JvmStatic external fun touch(action: Int, x: Float, y: Float, speedX: Float, speedY: Float)
    @JvmStatic external fun text(kind: Int, text: String)
    @JvmStatic external fun deleteText(before: Int, after: Int)
    @JvmStatic external fun key(key: Int)
    @JvmStatic external fun back()

    @JvmStatic external fun visible(on: Boolean)
    @JvmStatic external fun networkAvailable()

    @JvmStatic external fun playRequest(id: String): String
    @JvmStatic external fun playerRestored(id: String)
    @JvmStatic external fun playerEvent(id: String, kind: Int, positionMs: Long, paused: Boolean, audio: Int, subtitle: Int)

    @JvmStatic external fun downloadService(what: Int)
    @JvmStatic external fun pauseDownloads()

    /** [status]: PackageInstaller's, or one of SelfUpdate's own. */
    @JvmStatic external fun appInstall(status: Int, detail: String)

    /** May wait a moment: not on the main thread. */
    @JvmStatic external fun downloadStatus(): String
}
