package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.util.Log
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/** Bytes that reached the player, counted on its loading threads. */
@OptIn(UnstableApi::class)
class ByteCounter : TransferListener {
    val total = AtomicLong()

    override fun onTransferInitializing(source: DataSource, spec: DataSpec, isNetwork: Boolean) = Unit
    override fun onTransferStart(source: DataSource, spec: DataSpec, isNetwork: Boolean) = Unit
    override fun onTransferEnd(source: DataSource, spec: DataSpec, isNetwork: Boolean) = Unit
    override fun onBytesTransferred(source: DataSource, spec: DataSpec, isNetwork: Boolean, bytes: Int) {
        total.addAndGet(bytes.toLong())
    }
}

/**
 * "Stats for nerds": what Media3 reports about this playback, once per second while it is open and
 * nothing at all while it is closed. [details] is what the server says about the file. Shows no
 * addresses, because those of converted streams carry the access token.
 */
@OptIn(UnstableApi::class)
@SuppressLint("ViewConstructor")
class PlayerStats(
    context: Context,
    private val player: ExoPlayer,
    private val details: JSONObject,
    private val local: Boolean,
    private val bytes: ByteCounter,
    /** The server's description of the audio track that plays. */
    private val audioSource: () -> String,
    /** How the picture is fitted to the screen. */
    private val picture: () -> String,
) : LinearLayout(context), AnalyticsListener {
    private val main = Handler(Looper.getMainLooper())
    private val dp = resources.displayMetrics.density
    private val text = TextView(context)
    private val buffer = Graph(context, resources.getString(R.string.buffer), GlassDrawable.ACCENT) { "%.1f s".format(Locale.ROOT, it) }
    private val traffic = Graph(context, resources.getString(if (local) R.string.read_speed else R.string.network), 0xFFFFC46B.toInt(), ::megabits)

    private var videoDecoder = ""
    private var audioDecoder = ""

    /** Decoder name to "hardware" or "software". */
    private val kinds = mutableMapOf<String, String>()
    private var output: AudioSink.AudioTrackConfig? = null
    private var estimate = 0L
    private var lastBytes = 0L
    private var lastFrames = 0
    private var lastAt = 0L

    private val tick = object : Runnable {
        override fun run() {
            refresh()
            main.postDelayed(this, 1000)
        }
    }

    init {
        orientation = VERTICAL
        visibility = GONE
        background = GlassDrawable(context, null, 18f, slab = 0xCC12141A.toInt())
        val pad = (12 * dp).toInt()
        setPadding(pad, pad * 3 / 4, pad, pad)
        text.typeface = Typeface.MONOSPACE
        text.textSize = 10f
        text.setTextColor(Color.WHITE)
        text.setLineSpacing(2 * dp, 1f)
        addView(text, LayoutParams(MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        val graphs = LinearLayout(context)
        graphs.addView(buffer, LayoutParams(0, (46 * dp).toInt(), 1f))
        graphs.addView(traffic, LayoutParams(0, (46 * dp).toInt(), 1f).apply { leftMargin = pad })
        addView(graphs, LayoutParams(MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 2 })
        player.addAnalyticsListener(this)
    }

    val open get() = visibility == VISIBLE

    fun open(on: Boolean) {
        main.removeCallbacks(tick)
        visibility = if (on) VISIBLE else GONE
        if (!on) return
        // A pause in counting is not a period without traffic.
        listOf(buffer, traffic).forEach { it.clear() }
        lastAt = 0
        tick.run()
    }

    fun release() {
        main.removeCallbacks(tick)
        player.removeAnalyticsListener(this)
    }

    // ---- what Media3 tells only once

    override fun onVideoDecoderInitialized(time: EventTime, name: String, at: Long, took: Long) {
        videoDecoder = name
    }

    override fun onAudioDecoderInitialized(time: EventTime, name: String, at: Long, took: Long) {
        audioDecoder = name
    }

    override fun onAudioTrackInitialized(time: EventTime, config: AudioSink.AudioTrackConfig) {
        output = config
    }

    override fun onBandwidthEstimate(time: EventTime, tookMs: Int, loaded: Long, bits: Long) {
        estimate = bits
    }

    /** Media3 knows the kind, but lists decoders by the format they are for. */
    private fun decoder(name: String, format: Format?): String {
        val type = format?.sampleMimeType
        if (name.isEmpty() || type == null) return name
        val kind = kinds.getOrPut(name) {
            try {
                val info = MediaCodecUtil.getDecoderInfos(type, false, false).firstOrNull { it.name == name }
                if (info == null) "" else if (info.hardwareAccelerated) "hardware" else "software"
            } catch (_: MediaCodecUtil.DecoderQueryException) {
                ""
            }
        }
        return join(name, kind)
    }

    // ---- once per second

    private fun refresh() {
        val now = SystemClock.elapsedRealtime()
        val seconds = if (lastAt == 0L) 0f else (now - lastAt) / 1000f
        val counters = player.videoDecoderCounters?.apply { ensureUpdated() }
        val loaded = bytes.total.get()
        val shown = counters?.renderedOutputBufferCount ?: 0
        val speed = if (seconds > 0) (loaded - lastBytes) * 8 / seconds else 0f
        val fps = if (seconds > 0) (shown - lastFrames).coerceAtLeast(0) / seconds else 0f
        val ahead = player.totalBufferedDuration / 1000f
        if (seconds > 0) {
            buffer.add(ahead)
            traffic.add(speed)
        }
        lastAt = now
        lastBytes = loaded
        lastFrames = shown

        val lines = listOf(
            "Play" to details.optString("method"),
            "Why" to details.optString("why"),
            "File" to details.optString("file"),
            "" to details.optString("video"),
            "" to audioSource(),
            "Video" to describe(player.videoFormat),
            "" to decoder(videoDecoder, player.videoFormat),
            "Audio" to describe(player.audioFormat),
            "" to join(decoder(audioDecoder, player.audioFormat), output?.let { "out ${encoding(it.encoding)} ${kilohertz(it.sampleRate)}" }),
            "Buffer" to "%.1f s, %s ".format(Locale.ROOT, ahead, if (player.isLoading) "loading" else "idle"),
            (if (local) "Disk" else "Net") to join(megabits(speed), if (local || estimate == 0L) null else "estimate ${megabits(estimate.toFloat())}"),
            "Frames" to "%.1f fps, %d shown, %d dropped".format(Locale.ROOT, fps, shown, counters?.droppedBufferCount ?: 0),
            "Screen" to join("${rootView.width}\u00d7${rootView.height}", display?.let { "%.0f Hz".format(Locale.ROOT, it.refreshRate) }, picture(), "%.2f\u00d7".format(Locale.ROOT, player.playbackParameters.speed)),
        ).filter { it.second.isNotBlank() }
        val indent = text.paint.measureText(" ".repeat(7)).toInt()
        text.text = SpannableStringBuilder().apply {
            lines.forEachIndexed { i, (name, value) ->
                if (i > 0) append('\n')
                val from = length
                append(name.padEnd(7), ForegroundColorSpan(GlassDrawable.ACCENT), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                append(value)
                // A long value goes on under itself, not under its name.
                setSpan(LeadingMarginSpan.Standard(0, indent), from, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        if (Log.isLoggable(PlayerControls.TAG, Log.DEBUG)) lines.forEach { (name, value) -> Log.d(PlayerControls.TAG, "STATS $name: $value") }
    }

    /** What arrives at the decoder, which after a conversion is not what the file holds. */
    private fun describe(f: Format?): String {
        if (f == null) return ""
        val video = f.width != Format.NO_VALUE
        return join(
            f.codecs ?: f.sampleMimeType?.substringAfter('/'),
            if (video) "${f.width}\u00d7${f.height}" else null,
            if (f.frameRate > 0) "%.3f".format(Locale.ROOT, f.frameRate).trimEnd('0').trimEnd('.') + " fps" else null,
            if (video) range(f) else null,
            if (f.channelCount > 0) "${f.channelCount} ch" else null,
            if (f.sampleRate > 0) kilohertz(f.sampleRate) else null,
            if (f.bitrate > 0) megabits(f.bitrate.toFloat()) else null,
        )
    }

    private fun range(f: Format): String? = when (f.colorInfo?.colorTransfer) {
        C.COLOR_TRANSFER_ST2084 -> "HDR (PQ)"
        C.COLOR_TRANSFER_HLG -> "HDR (HLG)"
        C.COLOR_TRANSFER_SDR -> "SDR"
        else -> null // the file does not say
    }

    private fun encoding(e: Int) = when (e) {
        C.ENCODING_PCM_16BIT -> "PCM 16-bit"
        C.ENCODING_PCM_24BIT -> "PCM 24-bit"
        C.ENCODING_PCM_32BIT -> "PCM 32-bit"
        C.ENCODING_PCM_FLOAT -> "PCM float"
        C.ENCODING_AC3 -> "AC-3 passthrough"
        C.ENCODING_E_AC3, C.ENCODING_E_AC3_JOC -> "E-AC-3 passthrough"
        C.ENCODING_DTS, C.ENCODING_DTS_HD -> "DTS passthrough"
        C.ENCODING_DOLBY_TRUEHD -> "TrueHD passthrough"
        else -> "encoding $e"
    }

    private fun kilohertz(hz: Int) = "%.1f kHz".format(Locale.ROOT, hz / 1000f)

    private fun join(vararg parts: String?) = parts.filterNot { it.isNullOrBlank() }.joinToString(" ")
}

private fun megabits(bits: Float) = if (bits < 1e6f) "%.0f kb/s".format(Locale.ROOT, bits / 1000) else "%.1f Mb/s".format(Locale.ROOT, bits / 1e6f)

/** The last minute of one number, on a scale of its own. */
@SuppressLint("ViewConstructor")
private class Graph(context: Context, private val name: String, color: Int, private val say: (Float) -> String) : View(context) {
    private val dp = resources.displayMetrics.density
    private val values = FloatArray(60)
    private var count = 0
    private val path = Path()
    private val line = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        this.color = color
        style = Paint.Style.STROKE
        strokeWidth = 1.5f * dp
    }
    private val area = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color and 0xFFFFFF or 0x38000000 }
    private val base = Paint().apply { this.color = 0x40FFFFFF }
    private val words = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        this.color = 0xCCFFFFFF.toInt()
        textSize = 9 * resources.displayMetrics.scaledDensityCompat()
    }

    fun clear() {
        count = 0
        invalidate()
    }

    fun add(v: Float) {
        if (count == values.size) values.copyInto(values, 0, 1) else count++
        values[count - 1] = v
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        var top = 0f
        for (i in 0 until count) top = maxOf(top, values[i])
        canvas.drawText(if (count == 0) name else "$name, max ${say(top)}", 0f, -words.ascent(), words)
        val from = words.textSize * 1.5f
        val bottom = height - dp
        canvas.drawRect(0f, bottom, width.toFloat(), bottom + dp, base)
        if (count < 2) return
        val step = width / (values.size - 1f)
        val x = { i: Int -> width - (count - 1 - i) * step }
        val y = { i: Int -> bottom - (if (top > 0) values[i] / top else 0f) * (bottom - from) }
        path.rewind()
        path.moveTo(x(0), y(0))
        for (i in 1 until count) path.lineTo(x(i), y(i))
        canvas.drawPath(path, line)
        path.lineTo(width.toFloat(), bottom)
        path.lineTo(x(0), bottom)
        path.close()
        canvas.drawPath(path, area)
    }
}

/** Pixels per sp, for text that is drawn and not in a TextView. */
private fun android.util.DisplayMetrics.scaledDensityCompat() = android.util.TypedValue.applyDimension(android.util.TypedValue.COMPLEX_UNIT_SP, 1f, this)
