package me.anishsaha.jellyglass

import android.content.Context
import android.view.Surface

/** Kotlin -> Rust. See crates/jellyglass-android/src/exports.rs. */
object Native {
    @JvmStatic external fun init(context: Context, startup: String)

    @JvmStatic external fun surfaceChanged(surface: Surface, width: Int, height: Int, density: Float)
    @JvmStatic external fun surfaceDestroyed()
    @JvmStatic external fun insets(top: Int, bottom: Int, keyboard: Int)
    @JvmStatic external fun touch(action: Int, x: Float, y: Float)
    @JvmStatic external fun text(kind: Int, text: String)
    @JvmStatic external fun deleteText(before: Int, after: Int)
    @JvmStatic external fun key(key: Int)
    @JvmStatic external fun back()

    @JvmStatic external fun playRequest(id: Int): String
    @JvmStatic external fun playerEvent(id: Int, kind: Int, positionMs: Long, paused: Boolean, audio: Int, subtitle: Int)

    /** Blocks on the network. */
    @JvmStatic external fun convert(id: Int, level: Int, positionMs: Long, audio: Int, subtitle: Int): String
}
