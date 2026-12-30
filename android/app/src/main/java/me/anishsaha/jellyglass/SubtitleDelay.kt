package me.anishsaha.jellyglass

import android.content.Context
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ForwardingRenderer
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.text.TextOutput

/**
 * Media3 has no setting for subtitle delay, but its text renderer only knows the time it is told.
 * Tell it an earlier time and every line comes later, whatever kind of subtitle it is. Earlier than
 * the sound works too, because lines are loaded ahead with the video. One limit: right after a jump,
 * a line that began before the target is not there to be shown late.
 */
@OptIn(UnstableApi::class)
class ShiftedTextRenderers(context: Context) : DefaultRenderersFactory(context) {
    /** Later than in the file if positive. Read on the playback thread. */
    @Volatile var delayMs = 0L

    override fun buildTextRenderers(context: Context, output: TextOutput, looper: Looper, mode: Int, out: ArrayList<Renderer>) {
        val own = ArrayList<Renderer>()
        super.buildTextRenderers(context, output, looper, mode, own)
        own.mapTo(out) { Shifted(it) }
    }

    private inner class Shifted(real: Renderer) : ForwardingRenderer(real) {
        override fun render(positionUs: Long, elapsedRealtimeUs: Long) = super.render(positionUs - delayMs * 1000, elapsedRealtimeUs)

        /** The film is over when picture and sound are: a late last line must not hold it up. */
        override fun isEnded() = true
    }
}
