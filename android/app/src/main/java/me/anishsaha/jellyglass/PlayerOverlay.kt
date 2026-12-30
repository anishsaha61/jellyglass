package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.ViewOutlineProvider
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView

/**
 * Small things that appear over the video by themselves, also without the buttons: an answer to a
 * gesture, the preview while scrubbing, "skip intro", "unlock". Lets touches beside them through.
 * Their glass is a plain slab, so that nothing has to copy the video while it just plays.
 */
@SuppressLint("ViewConstructor")
class PlayerOverlay(activity: Activity, skip: () -> Unit, unlock: () -> Unit) : FrameLayout(activity) {
    private val main = Handler(Looper.getMainLooper())
    private val dp = resources.displayMetrics.density

    private val hintText = words(16f)
    private val hintBar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal)
    private val hint = LinearLayout(activity)

    private val picture = ImageView(activity)
    private val previewText = words(14f)
    private val preview = LinearLayout(activity)

    val skip = pill(R.drawable.ic_skip, skip)
    val unlock = pill(R.drawable.ic_unlock, unlock)
    private var controls = false

    private val hideHint = Runnable { hint.visibility = GONE }
    private val hideUnlock = Runnable { this.unlock.visibility = GONE }

    init {
        hint.apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            background = slab(999f)
            setPadding(px(22), px(10), px(22), px(10))
            visibility = GONE
            addView(hintText, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            hintBar.max = 100
            fun line(color: Int) = GradientDrawable().apply {
                cornerRadius = 3 * dp
                setColor(color)
            }
            hintBar.progressDrawable = LayerDrawable(arrayOf(line(0x40FFFFFF), ClipDrawable(line(GlassDrawable.ACCENT), Gravity.START, ClipDrawable.HORIZONTAL))).apply {
                setId(0, android.R.id.background)
                setId(1, android.R.id.progress)
            }
            addView(hintBar, LinearLayout.LayoutParams(px(150), px(5)).apply { topMargin = px(8) })
        }
        addView(hint, LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = px(28) })

        preview.apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            background = slab(18f)
            setPadding(px(5), px(5), px(5), px(5))
            visibility = GONE
            picture.scaleType = ImageView.ScaleType.CENTER_CROP
            picture.clipToOutline = true
            picture.outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: Outline) = o.setRoundRect(0, 0, v.width, v.height, 14 * dp)
            }
            picture.visibility = GONE
            addView(picture)
            previewText.maxLines = 2
            previewText.gravity = Gravity.CENTER
            previewText.setPadding(px(12), px(4), px(12), px(4))
            addView(previewText, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
        addView(preview, LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.START))
        addView(this.skip, LayoutParams(WRAP_CONTENT, px(48), Gravity.BOTTOM or Gravity.END).apply { marginEnd = px(28) })
        addView(this.unlock, LayoutParams(WRAP_CONTENT, px(48), Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = px(28) })
        this.unlock.setText(R.string.unlock)
        place()
    }

    private fun px(v: Int) = (v * dp).toInt()

    private fun slab(radius: Float) = GlassDrawable(context, null, radius, slab = 0xC014161C.toInt())

    private fun words(size: Float) = TextView(context).apply {
        textSize = size
        setTextColor(Color.WHITE)
        maxLines = 1
        fontFeatureSettings = "tnum"
    }

    private fun pill(icon: Int, click: () -> Unit) = words(15f).apply {
        background = slab(999f)
        gravity = Gravity.CENTER
        setPadding(px(18), 0, px(22), 0)
        compoundDrawablePadding = px(10)
        setCompoundDrawablesRelativeWithIntrinsicBounds(context.getDrawable(icon), null, null, null)
        stateListAnimator = swelling(this)
        isFocusable = true
        visibility = GONE
        setOnClickListener { click() }
    }

    /** [level]: 0 to 1 for something that has a range. */
    fun hint(text: String, level: Float? = null, stay: Boolean = false) {
        if (hintText.text.toString() != text && Log.isLoggable(PlayerControls.TAG, Log.DEBUG)) Log.d(PlayerControls.TAG, "HINT $text")
        hintText.text = text
        hintBar.visibility = if (level == null) GONE else VISIBLE
        level?.let { hintBar.progress = (it * 100).toInt() }
        hint.visibility = VISIBLE
        main.removeCallbacks(hideHint)
        if (!stay) main.postDelayed(hideHint, 1100)
    }

    fun hideHint() {
        main.removeCallbacks(hideHint)
        hideHint.run()
    }

    /** [size]: of the pictures that will come, null if there are none. [x]: middle, in the window. */
    fun preview(text: String, x: Float?, size: Pair<Int, Int>?) {
        previewText.text = text
        if (size == null) {
            picture.visibility = GONE
        } else if (picture.visibility != VISIBLE) {
            // As tall as fits well above the bar on a phone, larger on a tablet.
            val h = (height * 0.3f).coerceIn(90 * dp, 200 * dp)
            picture.layoutParams = LinearLayout.LayoutParams((h * size.first / size.second).toInt(), h.toInt())
            picture.setImageDrawable(null)
            picture.setBackgroundColor(0xFF101116.toInt())
            picture.visibility = VISIBLE
        }
        preview.visibility = VISIBLE
        preview.measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED)
        val room = (width - preview.measuredWidth - px(20)).coerceAtLeast(px(20)).toFloat()
        preview.translationX = ((x ?: (width / 2f)) - preview.measuredWidth / 2f).coerceIn(px(20).toFloat(), room) - paddingLeft
        preview.translationY = -(PlayerControls.BAR + 34) * dp
    }

    fun picture(b: Bitmap?) {
        if (b != null) picture.setImageBitmap(b)
    }

    fun hidePreview() {
        preview.visibility = GONE
        picture.visibility = GONE
    }

    /** Null: nothing to skip. */
    fun skip(text: String?) {
        val now = if (text == null) GONE else VISIBLE
        if (text != null) skip.text = text
        skip.visibility = now
    }

    fun offerUnlock() {
        unlock.visibility = VISIBLE
        main.removeCallbacks(hideUnlock)
        main.postDelayed(hideUnlock, 3000)
    }

    fun hideUnlock() {
        main.removeCallbacks(hideUnlock)
        hideUnlock.run()
    }

    fun controlsShown(on: Boolean) {
        controls = on
        place()
    }

    private fun place() {
        val up = if (controls) 20 + PlayerControls.BAR + 6 + PlayerControls.TOOLS + 8 else 28
        skip.translationY = -up * dp
    }

    fun release() = main.removeCallbacksAndMessages(null)
}
