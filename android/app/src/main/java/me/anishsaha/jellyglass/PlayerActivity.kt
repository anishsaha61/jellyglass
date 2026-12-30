package me.anishsaha.jellyglass

import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.SurfaceView
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.annotation.OptIn
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.DefaultTrackNameProvider
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * Plays what Rust prepared. The Intent carries only the id of the playback; the address and token
 * come through JNI. Whatever goes wrong is reported to Rust, which closes this player and may open
 * another one with a converted stream.
 */
@OptIn(UnstableApi::class)
class PlayerActivity : ComponentActivity(), Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var view: PlayerView
    private lateinit var player: ExoPlayer
    private lateinit var controls: PlayerControls
    private lateinit var overlay: PlayerOverlay
    private lateinit var stats: PlayerStats
    private lateinit var tools: PlayerTools
    private lateinit var request: JSONObject
    var id = ""
        private set
    private var tracksApplied = false
    private var started = false

    /** Rust has heard the last word about this playback. */
    private var done = false
    private var restoredPosition = -1L

    private val counter = ByteCounter()

    /** Thumbnails and everything else that is not the stream itself use this too: same header, same certificates. */
    private lateinit var http: DefaultHttpDataSource.Factory

    /** Several jumps in a row, such as single frames, are one report. */
    private val moved = Runnable { report(PROGRESS) }

    private val tick = object : Runnable {
        override fun run() {
            report(PROGRESS)
            main.postDelayed(this, 10_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        id = intent.getStringExtra(ID).orEmpty()
        restoredPosition = savedInstanceState?.getLong(POSITION, -1L) ?: -1L
        Bridge.player = WeakReference(this)
        onBackPressedDispatcher.addCallback(this) {
            if (!::tools.isInitialized || !tools.back()) finish()
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }

        val json = Native.playRequest(id)
        if (json.isEmpty()) {
            // The process was restarted. Rust prepares it again, then calls `ready` or `close`.
            Native.playerRestored(id)
        } else {
            open(json)
        }
    }

    fun ready() {
        if (isDestroyed || isFinishing || ::player.isInitialized) return
        val json = Native.playRequest(id)
        if (json.isEmpty()) close() else open(json)
    }

    fun close() {
        done = true
        finish()
    }

    private fun open(json: String) {
        request = JSONObject(json)
        val attributes = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
        http = DefaultHttpDataSource.Factory()
        request.getString("authorization").takeIf { it.isNotEmpty() }?.let { http.setDefaultRequestProperties(mapOf("Authorization" to it)) }
        val renderers = ShiftedTextRenderers(this)
        player = ExoPlayer.Builder(this, renderers)
            // Going back a little, also by single frames, should not load anything again.
            .setLoadControl(DefaultLoadControl.Builder().setBackBuffer(2_000, true).build())
            .setAudioAttributes(attributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(10_000)
            .setSeekForwardIncrementMs(10_000)
            .build()
        player.addListener(this)
        buildViews(renderers)
        load(if (restoredPosition >= 0) restoredPosition else request.getLong("startMs"))
    }

    private fun buildViews(renderers: ShiftedTextRenderers) {
        view = PlayerView(this)
        view.useController = false // ours is PlayerControls
        view.player = player
        view.setBackgroundColor(Color.BLACK)
        view.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
        val root = FrameLayout(this)
        root.addView(view)
        val video = view.videoSurfaceView as? SurfaceView
        val backdrop = if (video == null || request.optBoolean("lessGlass")) null else Backdrop(root, video) { player.isPlaying }
        tools = PlayerTools(this, player, view, request, renderers, http, ::audioChoices, ::subtitleChoices)
        overlay = PlayerOverlay(this, tools::skip, tools::unlock)
        stats = PlayerStats(this, player, request.getJSONObject("details"), local(), counter, ::audioDetails, tools::pictureName)
        controls = PlayerControls(this, player, backdrop, request.getString("title"), request.getString("subtitle"), tools)
        val dp = resources.displayMetrics.density
        root.addView(stats, FrameLayout.LayoutParams((336 * dp).toInt(), FrameLayout.LayoutParams.WRAP_CONTENT).apply {
            leftMargin = (20 * dp).toInt()
            topMargin = (72 * dp).toInt()
        })
        root.addView(controls)
        root.addView(overlay)
        // Clear of the camera, like the buttons.
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, all ->
            val cut = all.getInsets(WindowInsetsCompat.Type.displayCutout())
            overlay.setPadding(cut.left, cut.top, cut.right, cut.bottom)
            stats.translationX = cut.left.toFloat()
            stats.translationY = cut.top.toFloat()
            all
        }
        setContentView(root)
        tools.attach(controls, overlay, stats)
        controls.show()
    }

    private fun load(positionMs: Long) {
        tracksApplied = false
        val converted = request.getBoolean("transcoding")

        val subtitles = request.getJSONArray("externalSubtitles").objects().map {
            MediaItem.SubtitleConfiguration.Builder(Uri.parse(it.getString("url")))
                .setId(EXTERNAL + it.getInt("index"))
                .setMimeType(it.getString("mime"))
                .setLabel(it.getString("label"))
                .setLanguage(it.text("language"))
                .build()
        }
        val item = MediaItem.Builder()
            .setUri(request.getString("url"))
            .setMimeType(if (converted) MimeTypes.APPLICATION_M3U8 else null)
            .setSubtitleConfigurations(subtitles)
            .build()
        // Adds local files to what `http` can do.
        val data = DefaultDataSource.Factory(this, http).setTransferListener(counter)
        val source = DefaultMediaSourceFactory(this).setDataSourceFactory(data).createMediaSource(item)
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverrides()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .build()
        player.setMediaSource(source, positionMs)
        player.playWhenReady = true
        player.prepare()
    }

    // ---- tracks. Jellyfin numbers streams within the file, ExoPlayer groups them by type.

    private class Stream(val group: Tracks.Group, val track: Int, val jellyfinIndex: Int)

    private fun streams(tracks: Tracks, type: Int): List<Stream> {
        val all = tracks.groups.filter { it.type == type }.flatMap { g -> (0 until g.length).map { g to it } }
        val embedded = request.getJSONArray(if (type == C.TRACK_TYPE_AUDIO) "audio" else "embeddedSubtitles").objects().map { it.getInt("index") }
        var next = 0
        return all.map { (group, track) ->
            val external = group.getTrackFormat(track).id?.substringAfter(EXTERNAL, "")?.toIntOrNull()
            Stream(group, track, external ?: embedded.getOrElse(next++) { -1 })
        }
    }

    private fun selected(type: Int): Int {
        if (request.getBoolean("transcoding") && type == C.TRACK_TYPE_AUDIO) return request.number("audioIndex")
        return streams(player.currentTracks, type).firstOrNull { it.group.isTrackSelected(it.track) }?.jellyfinIndex ?: -1
    }

    override fun onTracksChanged(tracks: Tracks) {
        if (tracks.isEmpty || done) return
        if (!tracksApplied) {
            tracksApplied = true
            val lacks = { type: Int -> tracks.containsType(type) && !tracks.isTypeSupported(type) }
            if (lacks(C.TRACK_TYPE_VIDEO) || lacks(C.TRACK_TYPE_AUDIO)) return end(FAILED_DECODER)
            val wanted = request.number("audioIndex")
            val audio = streams(tracks, C.TRACK_TYPE_AUDIO).firstOrNull { it.jellyfinIndex == wanted }
            if (audio != null && !audio.group.isTrackSupported(audio.track)) return end(FAILED_DECODER)
            val text = streams(tracks, C.TRACK_TYPE_TEXT).firstOrNull { it.jellyfinIndex == request.number("subtitleIndex") }
            val change = player.trackSelectionParameters.buildUpon()
            if (audio != null && !request.getBoolean("transcoding")) {
                change.setOverrideForType(TrackSelectionOverride(audio.group.mediaTrackGroup, audio.track))
            }
            if (text != null && text.jellyfinIndex >= 0) {
                change.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                change.setOverrideForType(TrackSelectionOverride(text.group.mediaTrackGroup, text.track))
            }
            player.trackSelectionParameters = change.build()
        }
        if (started) report(PROGRESS)
    }

    /** What Jellyfin says about a stream, if it knows it. */
    private fun known(index: Int, vararg lists: String): JSONObject? =
        lists.flatMap { request.getJSONArray(it).objects() }.firstOrNull { it.getInt("index") == index }

    /** Jellyfin's names where it knows the stream, else what the file says. */
    private fun choice(type: Int, s: Stream, vararg lists: String): Choice {
        val known = known(s.jellyfinIndex, *lists)
        val name = known?.optString("label")?.takeIf { it.isNotEmpty() } ?: DefaultTrackNameProvider(resources).getTrackName(s.group.getTrackFormat(s.track))
        return Choice(name, s.jellyfinIndex, s.group.isTrackSelected(s.track), known?.optString("details").orEmpty()) { select(type, s) }
    }

    private fun audioDetails() = known(selected(C.TRACK_TYPE_AUDIO), "audio")?.optString("details").orEmpty()

    private fun audioChoices(): List<Choice> {
        val current = selected(C.TRACK_TYPE_AUDIO)
        if (request.getBoolean("transcoding")) {
            // A converted stream has one audio track; the others need a new stream.
            return request.getJSONArray("audio").objects().map {
                val index = it.getInt("index")
                Choice(it.getString("label"), index, index == current, it.optString("details")) { if (index != current) end(SWITCH_TRACK, audio = index) }
            }
        }
        return playable(C.TRACK_TYPE_AUDIO).map { choice(C.TRACK_TYPE_AUDIO, it, "audio") }
    }

    private fun subtitleChoices(): List<Choice> {
        val all = playable(C.TRACK_TYPE_TEXT)
        val off = Choice(getString(R.string.off), -1, all.none { it.group.isTrackSelected(it.track) }) { select(C.TRACK_TYPE_TEXT, null) }
        return listOf(off) + all.map { choice(C.TRACK_TYPE_TEXT, it, "embeddedSubtitles", "externalSubtitles") }
    }

    private fun playable(type: Int) = streams(player.currentTracks, type).filter { it.group.isTrackSupported(it.track) }

    private fun select(type: Int, s: Stream?) {
        val change = player.trackSelectionParameters.buildUpon().clearOverridesOfType(type).setTrackTypeDisabled(type, s == null)
        if (s != null) change.setOverrideForType(TrackSelectionOverride(s.group.mediaTrackGroup, s.track))
        player.trackSelectionParameters = change.build()
    }

    /** Keys that no button took: media keys of keyboards and headsets, and the first arrow key. */
    override fun onKeyDown(code: Int, event: KeyEvent): Boolean =
        (::controls.isInitialized && controls.key(code, event.repeatCount > 0)) || super.onKeyDown(code, event)

    override fun onKeyUp(code: Int, event: KeyEvent): Boolean =
        (::controls.isInitialized && code in PlayerControls.MEDIA_KEYS) || super.onKeyUp(code, event)

    override fun onPlayerError(error: PlaybackException) {
        Log.w("Jellyglass", "player: ${error.errorCodeName}")
        end(
            when (error.errorCode) {
                in 2000..2999 -> if (local()) FAILED_OTHER else FAILED_NETWORK // input/output
                in 3000..4999 -> FAILED_DECODER // container, decoder
                else -> FAILED_OTHER
            },
        )
    }

    private fun local() = request.getString("url").startsWith("file:")

    // ---- reporting

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        main.removeCallbacks(tick)
        if (isPlaying) {
            if (!started) {
                started = true
                report(STARTED)
            }
            main.postDelayed(tick, 10_000)
        }
        if (started) report(PROGRESS)
    }

    override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
        if (!started || reason != Player.DISCONTINUITY_REASON_SEEK) return
        main.removeCallbacks(moved)
        main.postDelayed(moved, 400)
    }

    override fun onPlaybackStateChanged(state: Int) {
        if (state == Player.STATE_ENDED) finish()
    }

    private fun report(kind: Int, audio: Int = selected(C.TRACK_TYPE_AUDIO)) {
        if (done) return
        Native.playerEvent(id, kind, player.currentPosition, !player.playWhenReady, audio, selected(C.TRACK_TYPE_TEXT))
    }

    /** The last report. After anything but STOPPED, Rust closes this player. */
    private fun end(kind: Int, audio: Int = request.number("audioIndex")) {
        if (done) return
        report(kind, if (kind == STOPPED) selected(C.TRACK_TYPE_AUDIO) else audio)
        done = true
        main.removeCallbacks(tick)
        main.removeCallbacks(moved)
        player.stop()
    }

    override fun onSaveInstanceState(state: Bundle) {
        super.onSaveInstanceState(state)
        if (::player.isInitialized) state.putLong(POSITION, player.currentPosition)
    }

    override fun onStop() {
        super.onStop()
        if (!::player.isInitialized) return
        if (isFinishing) end(STOPPED) else player.pause()
    }

    override fun onPictureInPictureModeChanged(small: Boolean, config: Configuration) {
        super.onPictureInPictureModeChanged(small, config)
        if (!::tools.isInitialized) return
        tools.window(small)
        // Not back on the screen but closed: Android stops the Activity first.
        if (!small && !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) finish()
    }

    override fun onDestroy() {
        main.removeCallbacks(tick)
        main.removeCallbacks(moved)
        if (::player.isInitialized) {
            // Otherwise Android only took the window away and will ask for it again.
            if (isFinishing) end(STOPPED)
            tools.release()
            controls.release()
            overlay.release()
            stats.release()
            player.release()
        }
        super.onDestroy()
    }

    companion object {
        const val ID = "id"
        private const val POSITION = "position"

        // For Native.playerEvent
        private const val STARTED = 0
        private const val PROGRESS = 1
        private const val STOPPED = 2
        private const val SWITCH_TRACK = 3
        private const val FAILED_DECODER = 4
        private const val FAILED_NETWORK = 5
        private const val FAILED_OTHER = 6
        private const val EXTERNAL = "external:"
    }
}

fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
private fun JSONObject.number(name: String) = if (isNull(name)) -1 else getInt(name)
private fun JSONObject.text(name: String): String? = if (isNull(name)) null else getString(name)
