package me.anishsaha.jellyglass

import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.util.Rational
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.accessibility.CaptioningManager
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.C
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.text.CueGroup
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.PlayerMessage
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** What the player can do besides playing: gestures, picture, speed, subtitles, loop, timer, frames, window. */
@OptIn(UnstableApi::class)
class PlayerTools(
    private val activity: PlayerActivity,
    private val player: ExoPlayer,
    private val view: PlayerView,
    request: JSONObject,
    private val renderers: ShiftedTextRenderers,
    http: DataSource.Factory,
    private val audio: () -> List<Entry>,
    private val subtitles: () -> List<Choice>,
) : PlayerActions, PlayerGestures.Target, Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val prefs = activity.getSharedPreferences("player", Context.MODE_PRIVATE)
    private val sound = activity.getSystemService(AudioManager::class.java)
    private val gestures = PlayerGestures(activity, this)
    private lateinit var controls: PlayerControls
    private lateinit var overlay: PlayerOverlay
    private lateinit var stats: PlayerStats

    override val chapters = request.getJSONArray("chapters").objects().map { Chapter(it.getLong("startMs"), it.getString("name")) }
    private val segments = request.getJSONArray("segments").objects().map { Segment(it.getString("kind"), it.getLong("startMs"), it.getLong("endMs")) }
    private val fps = request.getJSONObject("details").optDouble("fps", 0.0).takeIf { it > 0 }
    private val sheet = request.optJSONObject("trickplay")
    private val thumbnails = sheet?.let { Thumbnails(it, http) }

    fun attach(controls: PlayerControls, overlay: PlayerOverlay, stats: PlayerStats) {
        this.controls = controls
        this.overlay = overlay
        this.stats = stats
        controls.mark(segments)
        controls.name(overlay.skip, "Skip")
        controls.name(overlay.unlock, "Unlock")
        view.setOnTouchListener(gestures)
        view.subtitleView?.let(::sizeSubtitles)
        player.addListener(this)
        player.setVideoFrameMetadataListener { presentationTimeUs, _, _, _ -> frameUs = presentationTimeUs }
        ContextCompat.registerReceiver(activity, receiver, IntentFilter(ACTION), ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    fun release() {
        activity.unregisterReceiver(receiver)
        loopEnd?.cancel()
        player.removeListener(this)
        thumbnails?.release()
        main.removeCallbacksAndMessages(null)
    }

    override fun touched(v: View, e: MotionEvent) = gestures.onTouch(v, e)

    /** True if there was something to go back from. */
    fun back(): Boolean {
        if (locked) overlay.offerUnlock() else if (controls.menuOpen) controls.closeMenu() else return false
        return true
    }

    override fun close() = activity.finish()

    override fun onShown(shown: Boolean) {
        // Subtitles make room for the bar and the buttons above it.
        view.subtitleView?.animate()?.translationY(if (shown) -(PlayerControls.BAR + PlayerControls.TOOLS + 18) * activity.resources.displayMetrics.density else 0f)?.setDuration(160)
        overlay.controlsShown(shown)
        watchSegments()
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        watchSegments()
        if (activity.isInPictureInPictureMode) activity.setPictureInPictureParams(windowParams())
    }

    override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) = watchSegments()

    override fun onCues(cues: CueGroup) {
        if (Log.isLoggable(PlayerControls.TAG, Log.DEBUG)) Log.d(PlayerControls.TAG, "CUE ${player.currentPosition} ${cues.cues.firstOrNull()?.text ?: "-"}")
    }

    // ---- tracks, subtitles

    override fun audioMenu() = audio()

    override fun subtitleMenu(): List<Entry> {
        val choices = subtitles()
        if (choices.none { it.chosen && it.id != -1 }) return choices
        val name = { id: Int -> activity.getString(id) }
        val delay = Stepper(name(R.string.delay), ::delayText, { renderers.delayMs = 0 }) {
            renderers.delayMs = (renderers.delayMs + it * 100).coerceIn(-60_000, 60_000)
        }
        val size = Stepper(name(R.string.size), { "$subtitleSize %" }, { subtitleSize = 100 }) { subtitleSize += it * 10 }
        return choices + if (subtitlesArePictures()) listOf(delay) else listOf(delay, size)
    }

    private fun delayText() = if (renderers.delayMs == 0L) activity.getString(R.string.on_time) else "%+.1f s".format(Locale.ROOT, renderers.delayMs / 1000f)

    /** Those of discs. They have the size they were drawn in. */
    private fun subtitlesArePictures(): Boolean {
        val group = player.currentTracks.groups.firstOrNull { it.type == C.TRACK_TYPE_TEXT && it.isSelected } ?: return false
        val format = (0 until group.length).first { group.isTrackSelected(it) }.let(group::getTrackFormat)
        return listOf(format.codecs, format.sampleMimeType).any { it in listOf(MimeTypes.APPLICATION_PGS, MimeTypes.APPLICATION_VOBSUB, MimeTypes.APPLICATION_DVBSUBS) }
    }

    /** Percent. */
    private var subtitleSize = prefs.getInt("subtitleSize", 100)
        set(v) {
            field = v.coerceIn(50, 250)
            prefs.edit().putInt("subtitleSize", field).apply()
            view.subtitleView?.let(::sizeSubtitles)
        }

    private fun sizeSubtitles(v: SubtitleView) {
        // On top of the size chosen in Android's settings, which is what the view starts with.
        val system = activity.getSystemService(CaptioningManager::class.java)?.takeIf { it.isEnabled }?.fontScale ?: 1f
        v.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * system * subtitleSize / 100)
    }

    // ---- speed

    private fun speedText(s: Float = player.playbackParameters.speed) = "%.2f".format(Locale.ROOT, s).trimEnd('0').trimEnd('.') + "\u00d7"

    private fun setSpeed(s: Float) = player.setPlaybackSpeed(((s * 100).roundToInt() / 100f).coerceIn(0.25f, 4f))

    override fun speedMenu(): List<Entry> = listOf(0.25f, 0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f, 3f).map { s ->
        Choice(if (s == 1f) activity.getString(R.string.normal) else speedText(s), (s * 100).toInt(), player.playbackParameters.speed == s) { setSpeed(s) }
    } + Stepper(activity.getString(R.string.fine), ::speedText, { setSpeed(1f) }) { setSpeed(player.playbackParameters.speed + it * 0.05f) }

    override fun changeSpeed(steps: Int) {
        setSpeed(player.playbackParameters.speed + steps * 0.05f)
        overlay.hint(speedText())
    }

    // ---- picture

    private val pictures = listOf(
        AspectRatioFrameLayout.RESIZE_MODE_FIT to R.string.picture_fit,
        AspectRatioFrameLayout.RESIZE_MODE_ZOOM to R.string.picture_crop,
        AspectRatioFrameLayout.RESIZE_MODE_FILL to R.string.picture_stretch,
    )

    fun pictureName() = activity.getString(pictures.first { it.first == view.resizeMode }.second)

    private fun setPicture(mode: Int) {
        if (view.resizeMode == mode) return
        view.resizeMode = mode
        overlay.hint(pictureName())
    }

    override fun pictureMenu() = pictures.map { (mode, name) -> Choice(activity.getString(name), mode, view.resizeMode == mode) { setPicture(mode) } }

    override fun nextPicture() = setPicture(pictures[(pictures.indexOfFirst { it.first == view.resizeMode } + 1) % pictures.size].first)

    override fun pinch(larger: Boolean) = setPicture(if (larger) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT)

    // ---- stats

    override val statsOpen get() = ::stats.isInitialized && stats.open

    override fun toggleStats() = stats.open(!stats.open)

    // ---- touch

    override var locked = false
        private set

    override fun lock() {
        locked = true
        controls.locked = true
        controls.hide()
        overlay.skip(null)
        overlay.offerUnlock()
        controls.trace()
    }

    fun unlock() {
        locked = false
        controls.locked = false
        overlay.hideUnlock()
        controls.show()
    }

    override fun tap() {
        if (!locked) return controls.toggle()
        overlay.offerUnlock()
        overlay.post(controls::trace)
    }

    override fun doubleTap(side: Int, times: Int) {
        if (side == 0) return Util.handlePlayPauseButtonAction(player).let {}
        if (side < 0) player.seekBack() else player.seekForward()
        overlay.hint("%+d s".format(Locale.ROOT, side * times * (if (side < 0) player.seekBackIncrement else player.seekForwardIncrement) / 1000))
    }

    private var volume = -1f

    override fun swipeUp(left: Boolean, by: Float) {
        val change = by * 1.25f // the edges of the screen are out of reach
        if (left) {
            val window = activity.window.attributes
            val now = window.screenBrightness.takeIf { it >= 0 } ?: (Settings.System.getInt(activity.contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128) / 255f)
            window.screenBrightness = (now + change).coerceIn(0.01f, 1f)
            activity.window.attributes = window // for this window only: Android's own setting stays
            level(R.string.brightness, window.screenBrightness)
        } else {
            val top = sound.getStreamMaxVolume(AudioManager.STREAM_MUSIC).toFloat()
            val now = sound.getStreamVolume(AudioManager.STREAM_MUSIC)
            // The steps are coarse, so small movements add up here, unless the keys were used in between.
            if (volume < 0 || abs(volume * top - now) > 1) volume = now / top
            volume = (volume + change).coerceIn(0f, 1f)
            try {
                sound.setStreamVolume(AudioManager.STREAM_MUSIC, (volume * top).roundToInt(), 0)
            } catch (_: SecurityException) {
                // "Do not disturb" forbids it
            }
            level(R.string.volume, sound.getStreamVolume(AudioManager.STREAM_MUSIC) / top)
        }
    }

    private fun level(name: Int, v: Float) = overlay.hint("${activity.getString(name)} ${(v * 100).roundToInt()} %", v)

    private var usualSpeed: Float? = null

    override fun hold(): Boolean {
        val now = player.playbackParameters.speed
        if (!player.isPlaying || now >= 2f) return false
        usualSpeed = now
        player.setPlaybackSpeed(2f)
        overlay.hint(speedText(2f), stay = true)
        return true
    }

    override fun holdEnd() {
        usualSpeed?.let(player::setPlaybackSpeed)
        usualSpeed = null
        overlay.hideHint()
    }

    private var scrubFrom = C.TIME_UNSET
    private var scrubTo = 0L

    override fun scrub(share: Float) {
        val length = player.duration
        if (length == C.TIME_UNSET || !player.isCurrentMediaItemSeekable) return
        if (scrubFrom == C.TIME_UNSET) scrubFrom = player.currentPosition
        // The whole width: a tenth of the film, but enough to be useful in a short one.
        scrubTo = (scrubFrom + share * maxOf(90_000L, length / 10)).roundToLong().coerceIn(0, length)
        val by = scrubTo - scrubFrom
        look(scrubTo, null, "${PlayerControls.time(scrubTo)}  (${if (by < 0) "\u2212" else "+"}${PlayerControls.time(abs(by))})")
    }

    override fun scrubEnd(commit: Boolean) {
        if (scrubFrom != C.TIME_UNSET && commit) player.seekTo(scrubTo)
        scrubFrom = C.TIME_UNSET
        overlay.hidePreview()
    }

    override fun preview(ms: Long?, x: Float) = if (ms == null) overlay.hidePreview() else look(ms, x, PlayerControls.time(ms))

    private fun look(ms: Long, x: Float?, text: String) {
        val chapter = chapters.lastOrNull { it.startMs <= ms }?.name
        overlay.preview(if (chapter == null) text else "$text\n$chapter", x, sheet?.let { it.getInt("width") to it.getInt("height") })
        thumbnails?.at(ms, overlay::picture)
    }

    // ---- intro, credits

    private var current: Segment? = null
    private var noticedAt = 0L
    private val watch = Runnable { watchSegments() }

    /** The button is there for the first seconds, and later whenever the others are. */
    private fun watchSegments() {
        main.removeCallbacks(watch)
        if (segments.isEmpty()) return
        val now = player.currentPosition
        val s = segments.firstOrNull { now >= it.startMs && now < it.endMs - 500 }
        if (s !== current) noticedAt = SystemClock.elapsedRealtime()
        current = s
        val shown = s != null && !locked && (controls.shown || SystemClock.elapsedRealtime() - noticedAt < 8000)
        val was = overlay.skip.visibility
        overlay.skip(if (shown) activity.getString(SKIP.getValue(s!!.kind)) else null)
        if (overlay.skip.visibility != was) overlay.post(controls::trace)
        if (player.isPlaying) main.postDelayed(watch, 500)
    }

    fun skip() {
        current?.let { player.seekTo(it.endMs.coerceAtMost(player.duration.takeIf { d -> d != C.TIME_UNSET } ?: it.endMs)) }
    }

    // ---- loop

    private var loopEnd: PlayerMessage? = null
    override var loop: LongRange? = null
        private set
    override var loopStart: Long? = null
        private set

    /** Nothing, A, A to B, nothing. */
    override fun stepLoop() {
        val now = player.currentPosition
        val a = loopStart
        if (loop != null) {
            loopEnd?.cancel()
            loop = null
            overlay.hint(activity.getString(R.string.loop_off))
        } else if (a == null || now < a + 500) {
            loopStart = now
            overlay.hint(activity.getString(R.string.loop_a, PlayerControls.exact(now)))
        } else {
            // A film that reaches its end closes the player.
            val b = if (player.duration == C.TIME_UNSET) now else now.coerceAtMost(player.duration - 300)
            loopStart = null
            loop = a..b
            loopEnd = player.createMessage { _, _ -> loopBack() }.setLooper(Looper.getMainLooper()).setPosition(b).setDeleteAfterDelivery(false).send()
            player.seekTo(a)
            overlay.hint(activity.getString(R.string.loop_on, PlayerControls.exact(a), PlayerControls.exact(b)))
        }
    }

    private fun loopBack() {
        val from = loop?.first ?: return
        if (Log.isLoggable(PlayerControls.TAG, Log.DEBUG)) Log.d(PlayerControls.TAG, "LOOP ${player.currentPosition} to $from")
        player.seekTo(from)
    }

    // ---- single frames

    /** Time of the picture on the screen. Written on the playback thread. */
    @Volatile private var frameUs = -1L
    private var steppingSince = 0L

    /**
     * Media3 shows the first frame at or after the place it is sent to. So just behind this frame is
     * the next one, and one and a half frames back is the one before, at a constant frame rate.
     */
    override fun stepFrame(forward: Boolean) {
        val at = frameUs
        if (at < 0) return
        player.pause()
        val now = SystemClock.elapsedRealtime()
        if (now - steppingSince < 1500) return // the last one is not there yet
        steppingSince = now
        val length = 1e6 / (player.videoFormat?.frameRate?.takeIf { it > 0 }?.toDouble() ?: fps ?: 24.0)
        val to = if (forward) at / 1000 + 1 else ((at - 1.5 * length) / 1000).toLong()
        player.seekTo(to.coerceAtLeast(0))
    }

    override fun onRenderedFirstFrame() {
        if (steppingSince == 0L) return
        steppingSince = 0
        overlay.hint(PlayerControls.exact(frameUs / 1000))
    }

    // ---- sleep

    private var sleepAt = 0L
    override val sleepSet get() = sleepAt != 0L

    private val sleep = Runnable {
        sleepAt = 0
        player.pause()
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        overlay.hint(activity.getString(R.string.sleep_done))
        controls.update()
    }

    override fun sleepMenu(): List<Entry> {
        val left = if (sleepSet) activity.getString(R.string.sleep_left, (sleepAt - SystemClock.uptimeMillis()) / 60_000 + 1) else ""
        return listOf(0, 5, 15, 30, 45, 60, 90, 120).map { m ->
            Choice(if (m == 0) activity.getString(R.string.off) else activity.getString(R.string.sleep_minutes, m), m, m == 0 && !sleepSet, if (m == 0) left else "") {
                main.removeCallbacks(sleep)
                sleepAt = if (m == 0) 0 else SystemClock.uptimeMillis() + m * 60_000L
                if (m > 0) main.postAtTime(sleep, sleepAt)
            }
        }
    }

    // ---- small window (picture in picture)

    override val canLeaveToWindow = activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
    private var statsBefore = false

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = when (intent.getIntExtra(ACTION, 0)) {
            1 -> player.seekBack()
            2 -> Util.handlePlayPauseButtonAction(player).let {}
            else -> player.seekForward()
        }
    }

    override fun leaveToWindow() {
        controls.hide()
        val entered = try {
            activity.enterPictureInPictureMode(windowParams())
        } catch (_: IllegalStateException) {
            false
        }
        if (!entered) overlay.hint(activity.getString(R.string.window_refused))
    }

    private fun windowParams(): PictureInPictureParams {
        val video = player.videoSize
        val params = PictureInPictureParams.Builder().setActions(
            listOf(
                button(1, R.drawable.ic_rewind, R.string.rewind),
                if (Util.shouldShowPlayButton(player)) button(2, R.drawable.ic_play, R.string.play) else button(2, R.drawable.ic_pause, R.string.pause),
                button(3, R.drawable.ic_forward, R.string.forward),
            ),
        )
        if (video.width > 0 && video.height > 0) {
            // Android refuses anything narrower or wider than this.
            val shape = (video.width * video.pixelWidthHeightRatio / video.height).coerceIn(0.42f, 2.38f)
            params.setAspectRatio(Rational((shape * 1000).roundToInt(), 1000))
        }
        val at = Rect()
        if (view.videoSurfaceView?.getGlobalVisibleRect(at) == true) params.setSourceRectHint(at)
        return params.build()
    }

    private fun button(what: Int, icon: Int, name: Int): RemoteAction {
        val intent = Intent(ACTION).setPackage(activity.packageName).putExtra(ACTION, what)
        val pending = PendingIntent.getBroadcast(activity, what, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return RemoteAction(Icon.createWithResource(activity, icon), activity.getString(name), activity.getString(name), pending)
    }

    /** Only the picture in there; Android draws the buttons. */
    fun window(small: Boolean) {
        if (small) {
            statsBefore = stats.open
            stats.open(false)
            controls.closeMenu()
            controls.hide()
        }
        val visible = if (small) View.GONE else View.VISIBLE
        overlay.visibility = visible
        if (small) controls.visibility = visible
        if (!small) {
            stats.open(statsBefore)
            controls.show()
        }
        if (Log.isLoggable(PlayerControls.TAG, Log.DEBUG)) Log.d(PlayerControls.TAG, "WINDOW $small")
    }

    private companion object {
        const val ACTION = "me.anishsaha.jellyglass.PLAYER"
        val SKIP = mapOf(
            "intro" to R.string.skip_intro,
            "outro" to R.string.skip_outro,
            "recap" to R.string.skip_recap,
            "preview" to R.string.skip_preview,
            "commercial" to R.string.skip_commercial,
        )
    }
}
