package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.text.format.DateUtils
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util

/** An entry of a menu. [id] is only for the test, which finds entries by it. */
class Choice(val name: String, val id: Int, val chosen: Boolean, val pick: () -> Unit)

/**
 * The player's buttons, seek bar and menus, all from [GlassDrawable]. Covers the video; a tap beside
 * the buttons hides it, and so do a few seconds of playback.
 */
@OptIn(UnstableApi::class)
@SuppressLint("ViewConstructor")
class PlayerControls(
    private val activity: Activity,
    private val player: Player,
    private val backdrop: Backdrop?,
    title: String,
    subtitle: String,
    private val audio: () -> List<Choice>,
    private val subtitles: () -> List<Choice>,
    private val onShown: (Boolean) -> Unit,
) : FrameLayout(activity), Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val dp = resources.displayMetrics.density
    private val glass = mutableListOf<View>()
    private val names = LinkedHashMap<View, String>()

    private val play = button(R.drawable.ic_play, R.string.play) { Util.handlePlayPauseButtonAction(player) }
    private val audioButton = button(R.drawable.ic_audio, R.string.audio) { openMenu(R.string.audio, audio()) }
    private val subtitleButton = button(R.drawable.ic_subtitles, R.string.subtitles) { openMenu(R.string.subtitles, subtitles()) }
    private val position = label(13f, Color.WHITE)
    private val duration = label(13f, Color.WHITE)
    private val bar = SeekBar(activity)
    private val edges = FrameLayout(activity)
    private var menu: View? = null
    private var scrubbing = false
    private var serial = 0

    var shown = false
        private set
    val menuOpen get() = menu != null

    private val hideLater = Runnable { hide() }
    private val tick = object : Runnable {
        override fun run() {
            showPosition()
            main.postDelayed(this, 500)
        }
    }

    init {
        visibility = GONE
        isSoundEffectsEnabled = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        setOnClickListener { hide() }
        // A light veil at the top and the bottom, where the text is.
        addView(veil(GradientDrawable.Orientation.TOP_BOTTOM), FrameLayout.LayoutParams(MATCH_PARENT, px(110), Gravity.TOP))
        addView(veil(GradientDrawable.Orientation.BOTTOM_TOP), FrameLayout.LayoutParams(MATCH_PARENT, px(130), Gravity.BOTTOM))
        addView(edges, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        edges.addView(top(title, subtitle), FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))
        edges.addView(middle(), FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        edges.addView(bottom(), FrameLayout.LayoutParams(MATCH_PARENT, px(52), Gravity.BOTTOM))
        ViewCompat.setOnApplyWindowInsetsListener(edges) { v, all ->
            val cut = all.getInsets(WindowInsetsCompat.Type.displayCutout())
            v.setPadding(px(20) + cut.left, px(16) + cut.top, px(20) + cut.right, px(20) + cut.bottom)
            all
        }
        backdrop?.onChange = { glass.forEach { it.invalidate() } }
        player.addListener(this)
        update()
    }

    // ---- parts

    private fun px(v: Int) = (v * dp).toInt()

    private fun veil(from: GradientDrawable.Orientation) = View(activity).apply { background = GradientDrawable(from, intArrayOf(0x8C000000.toInt(), 0)) }

    private fun label(size: Float, color: Int) = TextView(activity).apply {
        textSize = size
        setTextColor(color)
        setShadowLayer(3 * dp, 0f, 0f, 0x99000000.toInt())
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
    }

    private fun <T : View> T.onGlass(radius: Float = 999f, veil: Int = 60): T {
        background = GlassDrawable(activity, backdrop, radius, veil)
        glass += this
        return this
    }

    private fun button(icon: Int, name: Int, click: () -> Unit) = label(10f, Color.WHITE).apply {
        gravity = Gravity.CENTER
        foreground = activity.getDrawable(icon)
        foregroundGravity = Gravity.CENTER
        contentDescription = activity.getString(name)
        stateListAnimator = swelling(this)
        isFocusable = true
        names[this] = activity.getString(name)
        setOnClickListener {
            click()
            keepOpen()
        }
    }.onGlass()

    private fun LinearLayout.item(v: View, w: Int, h: Int, weight: Float = 0f, left: Int = 0) =
        addView(v, LinearLayout.LayoutParams(if (w > 0) px(w) else w, if (h > 0) px(h) else h, weight).apply { leftMargin = px(left) })

    private fun top(title: String, subtitle: String) = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        clipChildren = false
        item(button(R.drawable.ic_back, R.string.back) { activity.finish() }, 48, 48)
        val heading = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(px(18), px(4), px(18), px(4))
            minimumHeight = px(48)
            addView(label(15f, Color.WHITE).apply { text = title })
            if (subtitle.isNotEmpty()) addView(label(12f, 0xD9FFFFFF.toInt()).apply { text = subtitle })
        }.onGlass()
        val room = FrameLayout(activity).apply { addView(heading, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT)) }
        item(room, 0, WRAP_CONTENT, weight = 1f, left = 12)
        item(audioButton, 48, 48, left = 12)
        item(subtitleButton, 48, 48, left = 12)
        item(button(R.drawable.ic_speed, R.string.speed) { openMenu(R.string.speed, speeds()) }, 48, 48, left = 12)
    }

    private fun middle() = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        clipChildren = false
        setPadding(px(8), px(8), px(8), px(8))
        val ten = "${player.seekBackIncrement / 1000}"
        item(button(R.drawable.ic_rewind, R.string.rewind) { player.seekBack() }.apply { text = ten }, 60, 60)
        item(play, 80, 80, left = 36)
        item(button(R.drawable.ic_forward, R.string.forward) { player.seekForward() }.apply { text = ten }, 60, 60, left = 36)
    }

    private fun bottom() = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(px(20), 0, px(20), 0)
        isClickable = true // beside the bar is not "hide"
        item(position, WRAP_CONTENT, WRAP_CONTENT)
        item(bar, 0, 48, weight = 1f, left = 4)
        item(duration, WRAP_CONTENT, WRAP_CONTENT, left = 4)
        bar.apply {
            fun line(color: Int, rim: Int = 0) = GradientDrawable().apply {
                cornerRadius = 4 * dp
                setColor(color)
                if (rim != 0) setStroke(px(1).coerceAtLeast(1), rim)
            }
            fun clipped(color: Int) = ClipDrawable(line(color), Gravity.START, ClipDrawable.HORIZONTAL)
            progressDrawable = LayerDrawable(arrayOf(line(0x33FFFFFF, 0x73FFFFFF), clipped(0x59FFFFFF), clipped(GlassDrawable.ACCENT))).apply {
                setId(0, android.R.id.background)
                setId(1, android.R.id.secondaryProgress)
                setId(2, android.R.id.progress)
                for (i in 0..2) {
                    setLayerHeight(i, px(6))
                    setLayerGravity(i, Gravity.CENTER_VERTICAL or Gravity.FILL_HORIZONTAL)
                }
            }
            thumb = GradientDrawable().apply {
                cornerRadius = 9 * dp
                setSize(px(26), px(18))
                setColor(0xE6FFFFFF.toInt())
                setStroke(px(1).coerceAtLeast(1), Color.WHITE)
            }
            thumbOffset = px(13)
            splitTrack = false
            contentDescription = activity.getString(R.string.position)
            names[this] = activity.getString(R.string.position)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(bar: SeekBar, progress: Int, fromUser: Boolean) {
                    if (!fromUser) return
                    position.text = time(progress.toLong())
                    // Arrow keys move it without touching it.
                    if (!scrubbing) player.seekTo(progress.toLong())
                    keepOpen()
                }

                override fun onStartTrackingTouch(bar: SeekBar) {
                    scrubbing = true
                    keepOpen()
                }

                override fun onStopTrackingTouch(bar: SeekBar) {
                    scrubbing = false
                    player.seekTo(bar.progress.toLong())
                    keepOpen()
                }
            })
        }
    }.onGlass()

    // ---- menus

    private fun speeds() = listOf(0.25f, 0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f).map { s ->
        val name = if (s == 1f) activity.getString(R.string.normal) else "${s.toString().removeSuffix(".0")}\u00d7"
        Choice(name, (s * 100).toInt(), player.playbackParameters.speed == s) { player.setPlaybackSpeed(s) }
    }

    private fun openMenu(title: Int, choices: List<Choice>) {
        closeMenu()
        val rows = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val list = ScrollView(activity).apply { addView(rows) }
        val panel = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(8), px(14), px(8), px(8))
            isClickable = true
            addView(label(17f, Color.WHITE).apply {
                setText(title)
                setPadding(px(16), 0, px(16), px(8))
            })
            addView(list, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, 1f))
        }.onGlass(28f, veil = 125)
        val cover = FrameLayout(activity).apply {
            setOnClickListener { closeMenu() }
            setPadding(edges.paddingLeft, edges.paddingTop, edges.paddingRight, edges.paddingBottom)
            addView(panel, FrameLayout.LayoutParams(px(300), WRAP_CONTENT, Gravity.END or Gravity.CENTER_VERTICAL))
        }
        for (c in choices) {
            val row = label(15f, Color.WHITE).apply {
                text = c.name
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = px(48)
                setPadding(px(16), 0, px(16), 0)
                compoundDrawablePadding = px(12)
                val mark = activity.getDrawable(R.drawable.ic_check)
                if (!c.chosen) mark?.mutate()?.alpha = 0
                setCompoundDrawablesRelativeWithIntrinsicBounds(mark, null, null, null)
                isSelected = c.chosen
                isFocusable = true
                // The panel has already bent and blurred what is behind.
                background = GlassRow(activity, c.chosen)
                names[this] = "${activity.getString(title)} ${c.id}"
                setOnClickListener {
                    closeMenu()
                    c.pick()
                }
            }
            rows.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = px(2) })
            if (c.chosen) row.post { list.scrollTo(0, (row.top - px(60)).coerceAtLeast(0)) }
        }
        edges.visibility = INVISIBLE
        menu = cover
        addView(cover, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        rows.getChildAt(choices.indexOfFirst { it.chosen }.coerceAtLeast(0))?.requestFocus()
        keepOpen()
    }

    fun closeMenu() {
        val open = menu ?: return
        menu = null
        removeView(open)
        forget(open)
        edges.visibility = VISIBLE
        keepOpen()
    }

    private fun forget(gone: View) {
        fun inside(v: View): Boolean = v === gone || (v.parent as? View)?.let(::inside) == true
        glass.removeAll(::inside)
        names.keys.removeAll(::inside)
    }

    // ---- showing and hiding

    fun show() {
        if (!shown) {
            shown = true
            visibility = VISIBLE
            alpha = 0f
            animate().alpha(1f).setDuration(160).withEndAction(null)
            backdrop?.start()
            tick.run()
            onShown(true)
        }
        keepOpen()
    }

    fun hide() {
        if (!shown || scrubbing || menuOpen) return
        shown = false
        main.removeCallbacks(hideLater)
        main.removeCallbacks(tick)
        backdrop?.stop()
        animate().alpha(0f).setDuration(160).withEndAction { if (!shown) visibility = GONE }
        onShown(false)
    }

    /** Stays for a few seconds more, or until playback goes on. */
    private fun keepOpen() {
        main.removeCallbacks(hideLater)
        if (!shown) return
        if (player.isPlaying && !scrubbing && !menuOpen) main.postDelayed(hideLater, 3500)
        post(::trace)
    }

    fun release() {
        player.removeListener(this)
        backdrop?.stop()
        main.removeCallbacksAndMessages(null)
    }

    /** Media keys always work; arrow and OK keys first bring up the buttons. */
    fun key(code: Int, repeated: Boolean): Boolean {
        when (code) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_SPACE -> if (!repeated) Util.handlePlayPauseButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_PLAY -> if (!repeated) Util.handlePlayButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_PAUSE -> if (!repeated) Util.handlePauseButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> if (player.playbackState != Player.STATE_ENDED) player.seekForward()
            KeyEvent.KEYCODE_MEDIA_REWIND -> player.seekBack()
            KeyEvent.KEYCODE_MEDIA_NEXT -> if (!repeated) player.seekToNext()
            KeyEvent.KEYCODE_MEDIA_PREVIOUS -> if (!repeated) player.seekToPrevious()
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (shown) return false
                show()
                play.requestFocus()
                return true
            }
            else -> return false
        }
        show()
        return true
    }

    // ---- what the player does

    override fun onEvents(player: Player, events: Player.Events) {
        update()
        val stopped = events.containsAny(Player.EVENT_PLAY_WHEN_READY_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED) && Util.shouldShowPlayButton(player)
        if (stopped && player.playbackState != Player.STATE_IDLE) show()
        // Starts the countdown once playback runs.
        if (events.contains(Player.EVENT_IS_PLAYING_CHANGED)) keepOpen()
    }

    private fun update() {
        val paused = Util.shouldShowPlayButton(player)
        play.foreground = activity.getDrawable(if (paused) R.drawable.ic_play else R.drawable.ic_pause)
        play.contentDescription = activity.getString(if (paused) R.string.play else R.string.pause)
        audioButton.visibility = if (audio().size > 1) VISIBLE else GONE
        subtitleButton.visibility = if (subtitles().size > 1) VISIBLE else GONE
        showPosition()
        post(::trace)
    }

    private fun showPosition() {
        val length = player.duration
        val known = length != C.TIME_UNSET
        bar.isEnabled = known && player.isCurrentMediaItemSeekable
        duration.text = if (known) time(length) else ""
        if (known) {
            bar.max = length.toInt()
            bar.keyProgressIncrement = 10_000
            bar.secondaryProgress = player.bufferedPosition.toInt()
        }
        if (scrubbing) return
        position.text = time(player.currentPosition)
        bar.progress = player.currentPosition.toInt()
    }

    private fun time(ms: Long): String = DateUtils.formatElapsedTime(ms.coerceAtLeast(0) / 1000)

    /** For ci/emulator.sh, after `setprop log.tag.JellyglassPlayer DEBUG`: names and places as in render.rs. */
    private fun trace() {
        if (!shown || !Log.isLoggable(TAG, Log.DEBUG)) return
        serial++
        val at = IntArray(2)
        for ((v, name) in names) {
            if (!v.isShown || v.width == 0) continue
            v.getLocationOnScreen(at)
            Log.d(TAG, "UI $serial ${at[0] + v.width / 2} ${at[1] + v.height / 2} $name")
        }
        Log.d(TAG, "UI $serial end")
    }

    companion object {
        private const val TAG = "JellyglassPlayer"
        val MEDIA_KEYS = setOf(
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS,
        )
    }
}
