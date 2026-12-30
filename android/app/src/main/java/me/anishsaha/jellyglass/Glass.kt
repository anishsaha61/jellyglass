package me.anishsaha.jellyglass

import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.StateListAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.View

/**
 * What is behind the player's glass. The video has a surface of its own that views cannot draw from,
 * so while controls are visible a thumbnail of it is copied a few times per second and blurred once,
 * for all of them. The copy lags the video a little, which a blur hides.
 */
class Backdrop(private val root: View, private val video: SurfaceView, private val playing: () -> Boolean) {
    private val main = Handler(Looper.getMainLooper())
    private val copied = Bitmap.createBitmap(WIDTH, WIDTH * 9 / 16, Bitmap.Config.ARGB_8888)
    private val filter = Paint(Paint.FILTER_BITMAP_FLAG)
    private val at = IntArray(2)
    private val origin = IntArray(2)
    private var pixels = IntArray(0)
    private var scratch = IntArray(0)
    private var sharp: Bitmap? = null
    private var soft: Bitmap? = null
    private var running = false
    private var busy = false
    private var failures = 0

    /** Null until the first copy, and for good if this phone cannot copy its video. */
    var sharpShader: BitmapShader? = null
        private set
    var softShader: BitmapShader? = null
        private set

    /** Screen pixels per thumbnail pixel. */
    var scale = 1f
        private set

    /** Called after every copy. */
    var onChange: () -> Unit = {}

    private val next = Runnable { copy() }

    fun start() {
        if (running) return
        running = true
        copy()
    }

    fun stop() {
        running = false
        main.removeCallbacks(next)
    }

    /** How bright it is behind a point of the window, 0 to 1. */
    fun brightness(x: Float, y: Float): Float {
        val b = soft ?: return 0f
        val i = (y / scale).toInt().coerceIn(0, b.height - 1) * b.width + (x / scale).toInt().coerceIn(0, b.width - 1)
        val c = pixels[i]
        return (Color.red(c) * 0.299f + Color.green(c) * 0.587f + Color.blue(c) * 0.114f) / 255f
    }

    private fun copy() {
        main.removeCallbacks(next)
        if (!running || busy || failures > 8) return
        if (!video.holder.surface.isValid || video.width == 0 || root.width == 0) {
            main.postDelayed(next, 100)
            return
        }
        busy = true
        try {
            PixelCopy.request(video, copied, { result -> done(result == PixelCopy.SUCCESS) }, main)
        } catch (_: IllegalArgumentException) {
            done(false) // the surface went away in between
        }
    }

    private fun done(ok: Boolean) {
        busy = false
        if (!running) return
        if (ok) {
            failures = 0
            compose()
            onChange()
        } else {
            failures++
        }
        main.postDelayed(next, if (playing()) 80 else 300)
    }

    /** The window as a thumbnail: black, the picture where the video is, then two box blurs. */
    private fun compose() {
        scale = root.width / WIDTH.toFloat()
        val height = (root.height / scale).toInt().coerceAtLeast(1)
        var a = sharp
        var b = soft
        if (a == null || b == null || a.height != height) {
            a = Bitmap.createBitmap(WIDTH, height, Bitmap.Config.ARGB_8888)
            b = Bitmap.createBitmap(WIDTH, height, Bitmap.Config.ARGB_8888)
            sharp = a
            soft = b
            pixels = IntArray(WIDTH * height)
            scratch = IntArray(WIDTH * height)
        }
        video.getLocationInWindow(at)
        root.getLocationInWindow(origin)
        val left = (at[0] - origin[0]) / scale
        val top = (at[1] - origin[1]) / scale
        Canvas(a).apply {
            drawColor(Color.BLACK)
            drawBitmap(copied, null, RectF(left, top, left + video.width / scale, top + video.height / scale), filter)
        }
        a.getPixels(pixels, 0, WIDTH, 0, 0, WIDTH, height)
        repeat(2) {
            blur(pixels, scratch, WIDTH, height, 1)
            blur(scratch, pixels, height, WIDTH, WIDTH)
        }
        b.setPixels(pixels, 0, WIDTH, 0, 0, WIDTH, height)
        // New ones every time: a shader may keep showing what its bitmap held at first.
        sharpShader = BitmapShader(a, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        softShader = BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
    }

    /** Box blur of 5 along lines of [length] whose pixels are [step] apart. */
    private fun blur(from: IntArray, to: IntArray, length: Int, lines: Int, step: Int) {
        val across = if (step == 1) length else 1
        for (line in 0 until lines) {
            for (i in 0 until length) {
                var r = 0
                var g = 0
                var b = 0
                for (d in -2..2) {
                    val c = from[line * across + (i + d).coerceIn(0, length - 1) * step]
                    r += c shr 16 and 255
                    g += c shr 8 and 255
                    b += c and 255
                }
                to[line * across + i * step] = Color.rgb(r / 5, g / 5, b / 5)
            }
        }
    }

    private companion object {
        const val WIDTH = 128
    }
}

/**
 * Clear glass for a view's background: the blurred video, bent inwards at the edge, under a thin
 * bright rim. [veil], 0 to 255, darkens it for text. Without a [backdrop] ("Less glass", a phone that cannot copy, or
 * something that stays on the video and must cost nothing) a dark translucent [slab].
 */
class GlassDrawable(context: Context, private val backdrop: Backdrop?, private val radiusDp: Float = 999f, private val veil: Int = 60, private val slab: Int = 0xD9262830.toInt()) : Drawable() {
    private val dp = context.resources.displayMetrics.density
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val lens = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 7 * dp
        alpha = 190
    }
    private val rim = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 1.2f * dp
    }
    private val light = Paint(Paint.ANTI_ALIAS_FLAG)
    private val flat = Paint(Paint.ANTI_ALIAS_FLAG)
    private val area = RectF()
    private val inner = RectF()
    private val matrix = Matrix()
    private val at = IntArray(2)
    private val origin = IntArray(2)
    private var pressed = false
    private var focused = false

    override fun onBoundsChange(bounds: Rect) {
        area.set(bounds)
        val (w, h) = area.width() to area.height()
        rim.shader = LinearGradient(area.left, area.top, area.left + w * 0.45f, area.bottom, intArrayOf(0xCCFFFFFF.toInt(), 0x40FFFFFF, 0x99FFFFFF.toInt()), floatArrayOf(0f, 0.55f, 1f), Shader.TileMode.CLAMP)
        light.shader = LinearGradient(0f, area.top, 0f, area.top + h * 0.5f, 0x24FFFFFF, 0x00FFFFFF, Shader.TileMode.CLAMP)
    }

    override fun draw(canvas: Canvas) {
        val radius = (radiusDp * dp).coerceAtMost(area.height().coerceAtMost(area.width()) / 2)
        val soft = backdrop?.softShader
        val sharp = backdrop?.sharpShader
        val view = callback as? View
        if (soft != null && sharp != null && view != null) {
            view.getLocationInWindow(at)
            view.rootView.getLocationInWindow(origin)
            val (x, y) = (at[0] - origin[0]).toFloat() to (at[1] - origin[1]).toFloat()
            matrix.setScale(backdrop.scale, backdrop.scale)
            matrix.postTranslate(-x, -y)
            soft.setLocalMatrix(matrix)
            fill.shader = soft
            canvas.drawRoundRect(area, radius, radius, fill)
            // The edge shows what lies further in, as a thick rounded edge does.
            matrix.postScale(1.35f, 1.35f, area.centerX(), area.centerY())
            sharp.setLocalMatrix(matrix)
            lens.shader = sharp
            stroke(canvas, lens, radius)
            // Bright pictures are darkened so that white symbols stay readable, dark ones are not.
            val behind = backdrop.brightness(x + area.centerX(), y + area.centerY())
            flat.color = Color.argb((veil + 100 * behind).toInt().coerceAtMost(255), 6, 7, 12)
        } else {
            flat.color = if (backdrop == null) slab else 0x8C15161C.toInt()
        }
        canvas.drawRoundRect(area, radius, radius, flat)
        flat.color = 0x12FFFFFF
        canvas.drawRoundRect(area, radius, radius, flat)
        canvas.drawRoundRect(area, radius, radius, light)
        if (pressed) {
            flat.color = 0x38FFFFFF
            canvas.drawRoundRect(area, radius, radius, flat)
        }
        stroke(canvas, rim, radius)
        if (focused) {
            flat.color = ACCENT
            flat.style = Paint.Style.STROKE
            flat.strokeWidth = 2 * dp
            stroke(canvas, flat, radius)
            flat.style = Paint.Style.FILL
        }
    }

    /** Inside the edge. */
    private fun stroke(canvas: Canvas, paint: Paint, radius: Float) {
        val half = paint.strokeWidth / 2
        inner.set(area)
        inner.inset(half, half)
        val r = (radius - half).coerceAtLeast(0f)
        canvas.drawRoundRect(inner, r, r, paint)
    }

    override fun isStateful() = true

    override fun onStateChange(state: IntArray): Boolean {
        val now = (android.R.attr.state_pressed in state) to (android.R.attr.state_focused in state)
        if (now == pressed to focused) return false
        pressed = now.first
        focused = now.second
        invalidateSelf()
        return true
    }

    override fun setAlpha(alpha: Int) = Unit

    override fun setColorFilter(filter: ColorFilter?) = Unit

    @Deprecated("Deprecated in Java")
    override fun getOpacity() = PixelFormat.TRANSLUCENT

    companion object {
        const val ACCENT = 0xFF8AB4FF.toInt()
    }
}

/** Glass swells a little under the finger. */
fun swelling(view: View) = StateListAnimator().apply {
    fun to(scale: Float) = ObjectAnimator.ofPropertyValuesHolder(
        view,
        PropertyValuesHolder.ofFloat(View.SCALE_X, scale),
        PropertyValuesHolder.ofFloat(View.SCALE_Y, scale),
    ).setDuration(120)
    addState(intArrayOf(android.R.attr.state_pressed), to(1.08f))
    addState(intArrayOf(), to(1f))
}

/** An entry on a glass panel: a bead when it is chosen or touched, otherwise nothing. */
class GlassRow(context: Context, chosen: Boolean) : StateListDrawable() {
    init {
        val dp = context.resources.displayMetrics.density
        fun bead(fill: Int, rim: Int) = GradientDrawable().apply {
            cornerRadius = 22 * dp
            setColor(fill)
            setStroke((dp * 1.2f).toInt().coerceAtLeast(1), rim)
        }
        addState(intArrayOf(android.R.attr.state_pressed), bead(0x59FFFFFF, 0xB3FFFFFF.toInt()))
        addState(intArrayOf(android.R.attr.state_focused), bead(0x33FFFFFF, GlassDrawable.ACCENT))
        addState(intArrayOf(), if (chosen) bead(0x33FFFFFF, 0x80FFFFFF.toInt()) else bead(0, 0))
    }
}
