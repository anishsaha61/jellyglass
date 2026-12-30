package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.Drawable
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
import android.widget.HorizontalScrollView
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
import java.util.Locale

/** A line of a menu. */
sealed interface Entry

/** [id] is only for the test, which finds entries by it. [details]: small print. */
class Choice(val name: String, val id: Int, val chosen: Boolean, val details: String = "", val pick: () -> Unit) : Entry

/** A value with "less" and "more"; a tap on the value itself is [reset]. */
class Stepper(val name: String, val value: () -> String, val reset: () -> Unit, val step: (Int) -> Unit) : Entry

/** What the buttons do beyond Media3's [Player]. */
interface PlayerActions {
    val chapters: List<Chapter>
    val statsOpen: Boolean
    val sleepSet: Boolean
    val loop: LongRange?
    val loopStart: Long?
    val canLeaveToWindow: Boolean

    fun audioMenu(): List<Entry>
    fun subtitleMenu(): List<Entry>
    fun speedMenu(): List<Entry>
    fun pictureMenu(): List<Entry>
    fun sleepMenu(): List<Entry>
    fun toggleStats()
    fun stepLoop()
    fun stepFrame(forward: Boolean)
    fun nextPicture()
    fun changeSpeed(steps: Int)
    fun lock()
    fun leaveToWindow()

    /** While the seek bar is dragged; [x] is where the thumb is in the window. Null: it was let go. */
    fun preview(ms: Long?, x: Float)
    fun touched(v: View, e: android.view.MotionEvent): Boolean
    fun onShown(shown: Boolean)
    fun onMenu()
    fun close()
}

class Chapter(val startMs: Long, val name: String)

/** What can be skipped. */
class Segment(val kind: String, val startMs: Long, val endMs: Long)

/**
 * The player's buttons, seek bar and menus, all from [GlassDrawable]. Covers the video; a tap beside
 * the buttons hides it, and so do a few seconds of playback.
 */
@OptIn(UnstableApi::class)
@SuppressLint("ViewConstructor", "ClickableViewAccessibility")
class PlayerControls(
    private val activity: PlayerActivity,
    private val player: Player,
    private val backdrop: Backdrop?,
    title: String,
    subtitle: String,
    private val actions: PlayerActions,
) : FrameLayout(activity), Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val dp = resources.displayMetrics.density
    private val glass = mutableListOf<View>()
    private val names = LinkedHashMap<View, String>()

    private val play = button(R.drawable.ic_play, R.string.play) { Util.handlePlayPauseButtonAction(player) }
    private val audioButton = button(R.drawable.ic_audio, R.string.audio) { openMenu(R.string.audio) { actions.audioMenu() } }
    private val subtitleButton = button(R.drawable.ic_subtitles, R.string.subtitles) { openMenu(R.string.subtitles) { actions.subtitleMenu() } }
    private val chapterButton = button(R.drawable.ic_chapters, R.string.chapters) { openMenu(R.string.chapters) { chapterMenu() } }
    private val sleepButton = button(R.drawable.ic_sleep, R.string.sleep) { openMenu(R.string.sleep) { actions.sleepMenu() } }
    private val loopButton = button(R.drawable.ic_loop, R.string.loop) { actions.stepLoop() }
    private val statsButton = button(R.drawable.ic_stats, R.string.stats) { actions.toggleStats() }
    private val frameButtons = listOf(
        button(R.drawable.ic_frame_back, R.string.frame_back) { actions.stepFrame(false) },
        button(R.drawable.ic_frame_next, R.string.frame_next) { actions.stepFrame(true) },
    )
    private val position = label(13f, Color.WHITE)
    private val duration = label(13f, Color.WHITE)
    private val bar = SeekBar(activity)
    private val marks = Marks()
    private val edges = FrameLayout(activity)
    private var menu: View? = null

    /** Shows the open menu anew. False: only its entries, not the steppers below them. */
    private var refill: (Boolean) -> Unit = {}
    private var scrubbing = false
    private var serial = 0

    var shown = false
        private set
    val menuOpen get() = menu != null

    /** While true nothing brings the buttons up. */
    var locked = false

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
        setOnTouchListener { v, e -> actions.touched(v, e) }
        // A light veil at the top and the bottom, where the text is.
        addView(veil(GradientDrawable.Orientation.TOP_BOTTOM), LayoutParams(MATCH_PARENT, px(110), Gravity.TOP))
        addView(veil(GradientDrawable.Orientation.BOTTOM_TOP), LayoutParams(MATCH_PARENT, px(170), Gravity.BOTTOM))
        addView(edges, LayoutParams(MATCH_PARENT, MATCH_PARENT))
        edges.clipChildren = false
        edges.addView(top(title, subtitle), LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))
        edges.addView(middle(), LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        edges.addView(tools(), LayoutParams(WRAP_CONTENT, px(TOOLS), Gravity.BOTTOM or Gravity.END).apply { bottomMargin = px(BAR + 6) })
        edges.addView(bottom(), LayoutParams(MATCH_PARENT, px(BAR), Gravity.BOTTOM))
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
            debug { "PRESS $contentDescription" }
            click()
            update()
            keepOpen()
        }
    }.onGlass()

    /** Buttons of things that are on have their symbol in colour. */
    private fun View.lit(on: Boolean) {
        foregroundTintList = if (on) ColorStateList.valueOf(GlassDrawable.ACCENT) else null
    }

    private fun LinearLayout.item(v: View, w: Int, h: Int, weight: Float = 0f, left: Int = 0) =
        addView(v, LinearLayout.LayoutParams(if (w > 0) px(w) else w, if (h > 0) px(h) else h, weight).apply { leftMargin = px(left) })

    private fun top(title: String, subtitle: String) = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        clipChildren = false
        item(button(R.drawable.ic_back, R.string.back) { actions.close() }, 48, 48)
        val heading = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(px(18), px(4), px(18), px(4))
            minimumHeight = px(48)
            addView(label(15f, Color.WHITE).apply { text = title })
            if (subtitle.isNotEmpty()) addView(label(12f, 0xD9FFFFFF.toInt()).apply { text = subtitle })
        }.onGlass()
        val room = FrameLayout(activity).apply { addView(heading, LayoutParams(WRAP_CONTENT, WRAP_CONTENT)) }
        item(room, 0, WRAP_CONTENT, weight = 1f, left = 12)
        item(audioButton, 48, 48, left = 12)
        item(subtitleButton, 48, 48, left = 12)
        item(button(R.drawable.ic_speed, R.string.speed) { openMenu(R.string.speed) { actions.speedMenu() } }, 48, 48, left = 12)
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

    /** The smaller buttons above the seek bar. In a narrow window they scroll. */
    private fun tools() = HorizontalScrollView(activity).apply {
        isHorizontalScrollBarEnabled = false
        overScrollMode = OVER_SCROLL_NEVER
        clipChildren = false
        val row = LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            setPadding(px(4), 0, 0, 0)
            val all = frameButtons + listOf(
                chapterButton,
                loopButton,
                sleepButton,
                button(R.drawable.ic_picture, R.string.picture) { openMenu(R.string.picture) { actions.pictureMenu() } },
                statsButton,
                button(R.drawable.ic_window, R.string.window) { actions.leaveToWindow() }.apply { visibility = if (actions.canLeaveToWindow) VISIBLE else GONE },
                button(R.drawable.ic_lock, R.string.lock) { actions.lock() },
            )
            all.forEach { item(it, 44, 44, left = 8) }
        }
        chapterButton.visibility = if (actions.chapters.isEmpty()) GONE else VISIBLE
        addView(row, LayoutParams(WRAP_CONTENT, MATCH_PARENT))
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
            progressDrawable = LayerDrawable(arrayOf(line(0x33FFFFFF, 0x73FFFFFF), clipped(0x59FFFFFF), clipped(GlassDrawable.ACCENT), marks)).apply {
                setId(0, android.R.id.background)
                setId(1, android.R.id.secondaryProgress)
                setId(2, android.R.id.progress)
                for (i in 0..3) {
                    setLayerHeight(i, px(if (i == 3) 14 else 6))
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
                    if (scrubbing) preview() else player.seekTo(progress.toLong())
                    keepOpen()
                }

                override fun onStartTrackingTouch(bar: SeekBar) {
                    scrubbing = true
                    preview()
                    keepOpen()
                }

                override fun onStopTrackingTouch(bar: SeekBar) {
                    scrubbing = false
                    actions.preview(null, 0f)
                    player.seekTo(bar.progress.toLong())
                    keepOpen()
                }
            })
        }
    }.onGlass()

    private fun preview() {
        val at = IntArray(2)
        bar.getLocationInWindow(at)
        val track = bar.width - bar.paddingLeft - bar.paddingRight
        actions.preview(bar.progress.toLong(), at[0] + bar.paddingLeft + track * bar.progress / bar.max.coerceAtLeast(1).toFloat())
    }

    /** On the seek bar: gaps between chapters, what can be skipped, the loop. */
    private inner class Marks : Drawable() {
        var segments = emptyList<Segment>()
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

        override fun draw(canvas: Canvas) {
            val length = bar.max.toFloat()
            if (player.duration == C.TIME_UNSET || length <= 0) return
            val (w, h) = bounds.width() to bounds.height()
            fun x(ms: Long) = bounds.left + w * (ms / length).coerceIn(0f, 1f)
            val middle = bounds.exactCenterY()
            fun span(from: Long, to: Long, color: Int, half: Float) {
                paint.color = color
                canvas.drawRect(x(from), middle - half, x(to), middle + half, paint)
            }
            segments.forEach { span(it.startMs, it.endMs, 0x99FFC46B.toInt(), 1.5f * dp) }
            paint.color = 0xE6101116.toInt()
            for (c in actions.chapters) if (c.startMs > 0) canvas.drawRect(x(c.startMs) - dp, middle - 3 * dp, x(c.startMs) + dp, middle + 3 * dp, paint)
            actions.loop?.let { span(it.first, it.last, 0x668AFFC1, 3 * dp) }
            paint.color = LOOP
            listOfNotNull(actions.loop?.first ?: actions.loopStart, actions.loop?.last).forEach {
                canvas.drawRect(x(it) - dp, middle - h / 2f, x(it) + dp, middle + h / 2f, paint)
            }
        }

        override fun setAlpha(alpha: Int) = Unit
        override fun setColorFilter(filter: ColorFilter?) = Unit

        @Deprecated("Deprecated in Java")
        override fun getOpacity() = PixelFormat.TRANSLUCENT
    }

    fun mark(segments: List<Segment>) {
        marks.segments = segments
        bar.invalidate()
    }

    // ---- menus

    private fun chapterMenu(): List<Entry> {
        val now = actions.chapters.indexOfLast { it.startMs <= player.currentPosition }
        return actions.chapters.mapIndexed { i, c -> Choice(c.name, i, i == now, time(c.startMs)) { player.seekTo(c.startMs) } }
    }

    private fun openMenu(title: Int, entries: () -> List<Entry>) {
        closeMenu()
        val rows = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val foot = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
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
            addView(foot, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }.onGlass(28f, veil = 125)
        val cover = FrameLayout(activity).apply {
            setOnClickListener { closeMenu() }
            setPadding(edges.paddingLeft, edges.paddingTop, edges.paddingRight, edges.paddingBottom)
            addView(panel, LayoutParams(px(330), WRAP_CONTENT, Gravity.END or Gravity.CENTER_VERTICAL))
        }
        fun fill(all: Boolean) {
            (if (all) listOf(rows, foot) else listOf(rows)).forEach {
                forget(it, itself = false)
                it.removeAllViews()
            }
            for (e in entries()) when (e) {
                is Choice -> {
                    val row = choice(activity.getString(title), e)
                    rows.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = px(2) })
                    if (e.chosen && all) row.post { list.scrollTo(0, (row.top - px(60)).coerceAtLeast(0)) }
                }
                is Stepper -> if (all) foot.addView(stepper(e), LinearLayout.LayoutParams(MATCH_PARENT, px(52)))
            }
            post(::trace)
        }
        fill(true)
        refill = ::fill
        edges.visibility = INVISIBLE
        menu = cover
        addView(cover, LayoutParams(MATCH_PARENT, MATCH_PARENT))
        actions.onMenu()
        ((0 until rows.childCount).map(rows::getChildAt).firstOrNull { it.isSelected } ?: rows.getChildAt(0))?.requestFocus()
        keepOpen()
    }

    private fun choice(menu: String, c: Choice) = label(15f, Color.WHITE).apply {
        text = c.name
        if (c.details.isNotEmpty()) {
            maxLines = 3
            append("\n")
            append(android.text.SpannableString(c.details).apply {
                setSpan(android.text.style.RelativeSizeSpan(0.76f), 0, length, 0)
                setSpan(android.text.style.ForegroundColorSpan(0xCCFFFFFF.toInt()), 0, length, 0)
            })
        }
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = px(48)
        setPadding(px(16), px(5), px(16), px(5))
        compoundDrawablePadding = px(12)
        val mark = activity.getDrawable(R.drawable.ic_check)
        if (!c.chosen) mark?.mutate()?.alpha = 0
        setCompoundDrawablesRelativeWithIntrinsicBounds(mark, null, null, null)
        isSelected = c.chosen
        isFocusable = true
        // The panel has already bent and blurred what is behind.
        background = GlassRow(activity, c.chosen)
        names[this] = "$menu ${c.id}"
        setOnClickListener {
            closeMenu()
            c.pick()
            update()
        }
    }

    private fun stepper(s: Stepper) = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(px(16), 0, px(4), 0)
        item(label(14f, 0xE6FFFFFF.toInt()).apply { text = s.name }, 0, WRAP_CONTENT, weight = 1f)
        val value = label(14f, Color.WHITE).apply {
            text = s.value()
            gravity = Gravity.CENTER
            contentDescription = activity.getString(R.string.reset, s.name)
            names[this] = "${s.name} reset"
            setOnClickListener {
                s.reset()
                refill(true)
            }
        }
        fun change(icon: Int, by: Int, name: String) = label(10f, Color.WHITE).apply {
            foreground = activity.getDrawable(icon)
            foregroundGravity = Gravity.CENTER
            contentDescription = "${s.name} $name"
            isFocusable = true
            background = GlassRow(activity, true)
            names[this] = "${s.name} $name"
            val go = {
                s.step(by)
                value.text = s.value()
                debug { "SET ${s.name} ${s.value()}" }
                refill(false) // another entry may be the chosen one now
            }
            setOnClickListener {
                go()
                keepOpen()
            }
            // Held: goes on.
            setOnLongClickListener {
                val more = object : Runnable {
                    override fun run() {
                        if (!isPressed || !isAttachedToWindow) return
                        go()
                        main.postDelayed(this, 90)
                    }
                }
                more.run()
                true
            }
        }
        item(change(R.drawable.ic_minus, -1, activity.getString(R.string.less)), 42, 42)
        item(value, 74, 42)
        item(change(R.drawable.ic_plus, 1, activity.getString(R.string.more)), 42, 42)
    }

    fun closeMenu() {
        val open = menu ?: return
        menu = null
        refill = {}
        removeView(open)
        forget(open, itself = true)
        edges.visibility = VISIBLE
        actions.onMenu()
        keepOpen()
    }

    private fun forget(gone: View, itself: Boolean) {
        fun inside(v: View): Boolean = v === gone || (v.parent as? View)?.let(::inside) == true
        val lost = { v: View -> inside(v) && (itself || v !== gone) }
        glass.removeAll(lost)
        names.keys.removeAll(lost)
    }

    // ---- showing and hiding

    fun toggle() = if (shown) hide() else show()

    fun show() {
        if (locked || activity.isInPictureInPictureMode) return
        if (!shown) {
            shown = true
            visibility = VISIBLE
            alpha = 0f
            animate().alpha(1f).setDuration(160).withEndAction(null)
            backdrop?.start()
            tick.run()
            actions.onShown(true)
        }
        keepOpen()
    }

    fun hide() {
        if (!shown || scrubbing || menuOpen) return
        shown = false
        main.removeCallbacks(hideLater)
        main.removeCallbacks(tick)
        backdrop?.stop()
        animate().alpha(0f).setDuration(160).withEndAction {
            if (!shown) visibility = GONE
            trace()
        }
        actions.onShown(false)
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

    /** Media keys always work; arrow and OK keys first bring up the buttons. The rest is for keyboards. */
    fun key(code: Int, repeated: Boolean): Boolean {
        when (code) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_SPACE -> if (!repeated) Util.handlePlayPauseButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_PLAY -> if (!repeated) Util.handlePlayButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_PAUSE -> if (!repeated) Util.handlePauseButtonAction(player)
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> if (player.playbackState != Player.STATE_ENDED) player.seekForward()
            KeyEvent.KEYCODE_MEDIA_REWIND -> player.seekBack()
            KeyEvent.KEYCODE_MEDIA_NEXT -> if (!repeated) chapter(1)
            KeyEvent.KEYCODE_MEDIA_PREVIOUS -> if (!repeated) chapter(-1)
            KeyEvent.KEYCODE_COMMA -> actions.stepFrame(false)
            KeyEvent.KEYCODE_PERIOD -> actions.stepFrame(true)
            KeyEvent.KEYCODE_LEFT_BRACKET -> actions.changeSpeed(-1)
            KeyEvent.KEYCODE_RIGHT_BRACKET -> actions.changeSpeed(1)
            KeyEvent.KEYCODE_I -> if (!repeated) actions.toggleStats()
            KeyEvent.KEYCODE_L -> if (!repeated) actions.stepLoop()
            KeyEvent.KEYCODE_Z -> if (!repeated) actions.nextPicture()
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (shown) return false
                show()
                play.requestFocus()
                return true
            }
            else -> return false
        }
        update()
        if (code in MEDIA_KEYS || code == KeyEvent.KEYCODE_SPACE) show()
        return true
    }

    /** To the next chapter, or to the start of this one, or, near its start, of the one before. */
    private fun chapter(by: Int) {
        val now = player.currentPosition
        val to = if (by > 0) actions.chapters.firstOrNull { it.startMs > now } else actions.chapters.lastOrNull { it.startMs < now - 3000 }
        if (to != null) player.seekTo(to.startMs) else if (by > 0) player.seekToNext() else player.seekToPrevious()
    }

    // ---- what the player does

    override fun onEvents(player: Player, events: Player.Events) {
        update()
        val stopped = events.containsAny(Player.EVENT_PLAY_WHEN_READY_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED) && Util.shouldShowPlayButton(player)
        if (stopped && player.playbackState != Player.STATE_IDLE) show()
        // Starts the countdown once playback runs.
        if (events.contains(Player.EVENT_IS_PLAYING_CHANGED)) keepOpen()
    }

    fun update() {
        val paused = Util.shouldShowPlayButton(player)
        play.foreground = activity.getDrawable(if (paused) R.drawable.ic_play else R.drawable.ic_pause)
        play.contentDescription = activity.getString(if (paused) R.string.play else R.string.pause)
        audioButton.visibility = if (actions.audioMenu().isNotEmpty()) VISIBLE else GONE
        subtitleButton.visibility = if (actions.subtitleMenu().size > 1) VISIBLE else GONE
        frameButtons.forEach { it.visibility = if (paused) VISIBLE else GONE }
        loopButton.lit(actions.loop != null || actions.loopStart != null)
        sleepButton.lit(actions.sleepSet)
        statsButton.lit(actions.statsOpen)
        bar.invalidate()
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

    /** A button outside of this view that the test should find. */
    fun name(v: View, name: String) {
        names[v] = name
    }

    /** For ci/emulator.sh, after `setprop log.tag.JellyglassPlayer DEBUG`: names and places as in render.rs. */
    fun trace() {
        if (!Log.isLoggable(TAG, Log.DEBUG)) return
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
        const val TAG = "JellyglassPlayer"

        /** Heights in dp, for what has to stay clear of them. */
        const val BAR = 52
        const val TOOLS = 52
        const val LOOP = 0xFF8AFFC1.toInt()

        val MEDIA_KEYS = setOf(
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS,
        )

        fun time(ms: Long): String = DateUtils.formatElapsedTime(ms.coerceAtLeast(0) / 1000)

        /** For ci/emulator.sh. */
        inline fun debug(what: () -> String) {
            if (Log.isLoggable(TAG, Log.DEBUG)) Log.d(TAG, what())
        }

        /** With milliseconds, for frames. */
        fun exact(ms: Long): String = time(ms) + ".%03d".format(Locale.ROOT, ms.coerceAtLeast(0) % 1000)
    }
}
