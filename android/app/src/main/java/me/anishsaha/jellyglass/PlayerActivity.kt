package me.anishsaha.jellyglass

import android.app.AlertDialog
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.annotation.OptIn
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Plays what Rust prepared. The Intent carries only a number; the address and token come through JNI.
 * What to do when the phone cannot decode something is decided in Rust (`Native.convert`).
 */
@OptIn(UnstableApi::class)
class PlayerActivity : ComponentActivity(), Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var view: PlayerView
    private lateinit var player: ExoPlayer
    private lateinit var audioButton: TextView
    private lateinit var request: JSONObject
    private var id = 0
    private var level = 0
    private var tracksApplied = false
    private var converting = false
    private var started = false
    private var stopped = false

    private val tick = object : Runnable {
        override fun run() {
            report(PROGRESS)
            main.postDelayed(this, 10_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        id = intent.getIntExtra("id", 0)
        val json = Native.playRequest(id)
        if (json.isEmpty()) { // the process was restarted; the details page is where to continue
            stopped = true
            finish()
            return
        }
        request = JSONObject(json)

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }

        val attributes = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
        player = ExoPlayer.Builder(this)
            .setAudioAttributes(attributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(10_000)
            .setSeekForwardIncrementMs(10_000)
            .build()
        player.addListener(this)
        buildViews()
        load(request.getLong("startMs"))
    }

    private fun buildViews() {
        view = PlayerView(this)
        view.player = player
        view.setBackgroundColor(Color.BLACK)
        view.setShowSubtitleButton(true)
        view.setShowNextButton(false)
        view.setShowPreviousButton(false)
        view.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
        view.controllerShowTimeoutMs = 3500

        val dp = resources.displayMetrics.density
        fun label(size: Float, color: Int) = TextView(this).apply {
            textSize = size
            setTextColor(color)
            maxLines = 1
        }
        val back = label(17f, Color.WHITE).apply {
            text = getString(R.string.back)
            setPadding((8 * dp).toInt(), (14 * dp).toInt(), (20 * dp).toInt(), (14 * dp).toInt())
            setOnClickListener { finish() }
        }
        val titles = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(label(17f, Color.WHITE).apply { text = request.getString("title") })
            val sub = request.getString("subtitle")
            if (sub.isNotEmpty()) addView(label(13f, 0xCCFFFFFF.toInt()).apply { text = sub })
        }
        // A converted stream has one audio track, so ExoPlayer's own menu cannot offer the others.
        audioButton = label(15f, Color.WHITE).apply {
            text = getString(R.string.audio)
            setPadding((20 * dp).toInt(), (14 * dp).toInt(), (8 * dp).toInt(), (14 * dp).toInt())
            setOnClickListener { chooseAudio() }
        }
        val bar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(back)
            addView(titles, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(audioButton)
        }
        ViewCompat.setOnApplyWindowInsetsListener(bar) { v, all ->
            val cut = all.getInsets(WindowInsetsCompat.Type.displayCutout())
            val side = (16 * dp).toInt()
            v.setPadding(side + cut.left, (8 * dp).toInt(), side + cut.right, 0)
            all
        }
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { bar.visibility = it })
        val root = FrameLayout(this)
        root.addView(view)
        root.addView(bar, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        setContentView(root)
    }

    private fun load(positionMs: Long) {
        tracksApplied = false
        val converted = request.getBoolean("transcoding")
        audioButton.visibility = if (converted && request.getJSONArray("audio").length() > 1) View.VISIBLE else View.GONE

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
        val http = DefaultHttpDataSource.Factory()
            .setDefaultRequestProperties(mapOf("Authorization" to request.getString("authorization")))
        val source = DefaultMediaSourceFactory(this).setDataSourceFactory(http).createMediaSource(item)
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverrides()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .build()
        player.setMediaSource(source, positionMs)
        player.playWhenReady = true
        player.prepare()
    }

    // ---- tracks. Jellyfin numbers streams within the file, ExoPlayer groups them by type.

    private class Choice(val group: Tracks.Group, val track: Int, val jellyfinIndex: Int)

    private fun choices(tracks: Tracks, type: Int): List<Choice> {
        val all = tracks.groups.filter { it.type == type }.flatMap { g -> (0 until g.length).map { g to it } }
        val embedded = request.getJSONArray(if (type == C.TRACK_TYPE_AUDIO) "audio" else "embeddedSubtitles").objects().map { it.getInt("index") }
        var next = 0
        return all.map { (group, track) ->
            val external = group.getTrackFormat(track).id?.substringAfter(EXTERNAL, "")?.toIntOrNull()
            Choice(group, track, external ?: embedded.getOrElse(next++) { -1 })
        }
    }

    private fun selected(type: Int): Int {
        if (request.getBoolean("transcoding") && type == C.TRACK_TYPE_AUDIO) return request.number("audioIndex")
        return choices(player.currentTracks, type).firstOrNull { it.group.isTrackSelected(it.track) }?.jellyfinIndex ?: -1
    }

    override fun onTracksChanged(tracks: Tracks) {
        if (tracks.isEmpty) return
        if (!tracksApplied) {
            tracksApplied = true
            val lacks = { type: Int -> tracks.containsType(type) && !tracks.isTypeSupported(type) }
            if (lacks(C.TRACK_TYPE_VIDEO)) return convert(2)
            if (lacks(C.TRACK_TYPE_AUDIO)) return convert(1)
            val wanted = request.number("audioIndex")
            val audio = choices(tracks, C.TRACK_TYPE_AUDIO).firstOrNull { it.jellyfinIndex == wanted }
            if (audio != null && !audio.group.isTrackSupported(audio.track)) return convert(1)
            val text = choices(tracks, C.TRACK_TYPE_TEXT).firstOrNull { it.jellyfinIndex == request.number("subtitleIndex") }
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

    private fun chooseAudio() {
        val tracks = request.getJSONArray("audio").objects()
        val current = tracks.indexOfFirst { it.getInt("index") == request.number("audioIndex") }
        AlertDialog.Builder(this)
            .setTitle(R.string.audio)
            .setSingleChoiceItems(tracks.map { it.getString("label") }.toTypedArray(), current) { dialog, i ->
                dialog.dismiss()
                if (i != current) convert(level.coerceAtLeast(1), tracks[i].getInt("index"))
            }
            .show()
    }

    // ---- when the phone cannot decode it

    private fun convert(to: Int, audio: Int = request.number("audioIndex")) {
        if (converting) return
        converting = true
        val position = player.currentPosition
        val subtitle = selected(C.TRACK_TYPE_TEXT)
        player.stop()
        worker.execute {
            val answer = Native.convert(id, to, position, audio, subtitle)
            main.post {
                if (isDestroyed || isFinishing) return@post
                converting = false
                when (answer) {
                    "" -> fail(getString(R.string.cannot_play))
                    "ask" -> AlertDialog.Builder(this)
                        .setTitle(R.string.convert_title)
                        .setMessage(R.string.convert_body)
                        .setPositiveButton(R.string.convert_yes) { _, _ -> convert(2, audio) }
                        .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
                        .setOnCancelListener { finish() }
                        .show()
                    else -> {
                        level = to
                        started = false
                        request = JSONObject(answer)
                        load(position)
                    }
                }
            }
        }
    }

    override fun onPlayerError(error: PlaybackException) {
        when (error.errorCode) {
            in 2000..2999 -> fail(getString(R.string.no_connection)) // input/output
            in 3000..4999 -> when { // container, decoder
                level == 0 -> convert(1)
                else -> fail(getString(R.string.cannot_play))
            }
            else -> fail(getString(R.string.cannot_play))
        }
    }

    private fun fail(message: String) {
        AlertDialog.Builder(this)
            .setMessage(message)
            .setPositiveButton(R.string.try_again) { _, _ -> load(player.currentPosition) }
            .setNegativeButton(R.string.close) { _, _ -> finish() }
            .setOnCancelListener { finish() }
            .show()
    }

    // ---- reporting

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        main.removeCallbacks(tick)
        if (isPlaying) {
            if (!started) {
                started = true
                report(START)
            }
            main.postDelayed(tick, 10_000)
        }
        if (started) report(PROGRESS)
    }

    override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
        if (started && reason == Player.DISCONTINUITY_REASON_SEEK) report(PROGRESS)
    }

    override fun onPlaybackStateChanged(state: Int) {
        if (state == Player.STATE_ENDED) finish()
    }

    private fun report(kind: Int) {
        if (converting || stopped) return
        Native.playerEvent(id, kind, player.currentPosition, !player.playWhenReady, selected(C.TRACK_TYPE_AUDIO), selected(C.TRACK_TYPE_TEXT))
    }

    private fun stop() {
        if (stopped || !::player.isInitialized) return
        if (started) report(STOP)
        stopped = true
        main.removeCallbacks(tick)
    }

    override fun onStop() {
        super.onStop()
        if (::player.isInitialized) player.pause()
        if (isFinishing) stop()
    }

    override fun onDestroy() {
        stop()
        worker.shutdown()
        if (::player.isInitialized) player.release()
        super.onDestroy()
    }

    private companion object {
        const val START = 0
        const val PROGRESS = 1
        const val STOP = 2
        const val EXTERNAL = "external:"
    }
}

private fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
private fun JSONObject.number(name: String) = if (isNull(name)) -1 else getInt(name)
private fun JSONObject.text(name: String): String? = if (isNull(name)) null else getString(name)
