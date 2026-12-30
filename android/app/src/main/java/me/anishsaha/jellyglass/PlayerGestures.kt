package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.content.Context
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import kotlin.math.abs

/**
 * Touches that no button took, on the whole picture:
 * tap, double tap (left, middle, right third), swipe up and down (left and right half), swipe
 * sideways, hold, pinch.
 */
class PlayerGestures(context: Context, private val to: Target) : View.OnTouchListener {
    interface Target {
        /** Only taps then. */
        val locked: Boolean

        fun tap()

        /** [side]: -1 left, 0 middle, 1 right. [times]: how many in a row. */
        fun doubleTap(side: Int, times: Int)

        /** [by]: share of the height since the last call, up is positive. */
        fun swipeUp(left: Boolean, by: Float)

        /** [share]: of the width since the start, right is positive. */
        fun scrub(share: Float)
        fun scrubEnd(commit: Boolean)

        /** False if holding means nothing now. */
        fun hold(): Boolean
        fun holdEnd()
        fun pinch(larger: Boolean)
    }

    private enum class Mode { NONE, UP, SIDE, HOLD, PINCH, IGNORE }

    private val edge = 24 * context.resources.displayMetrics.density
    private var mode = Mode.NONE
    private var width = 1
    private var height = 1
    private var left = false

    // A series of taps after a double tap: each one counts.
    private var side = 0
    private var times = 0
    private var seriesUntil = 0L
    private var counted = false

    private val taps = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent) = true

            override fun onSingleTapUp(e: MotionEvent): Boolean {
                counted = !to.locked && e.eventTime < seriesUntil && sideOf(e) == side && side != 0
                if (counted) again(e)
                return true
            }

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (!counted) to.tap()
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (to.locked) {
                    to.tap()
                } else {
                    if (e.eventTime >= seriesUntil || sideOf(e) != side) times = 0
                    side = sideOf(e)
                    again(e)
                }
                return true
            }

            override fun onLongPress(e: MotionEvent) {
                if (mode == Mode.NONE && !to.locked && to.hold()) mode = Mode.HOLD
            }

            override fun onScroll(start: MotionEvent?, now: MotionEvent, dx: Float, dy: Float): Boolean {
                if (start == null || to.locked) return true
                if (mode == Mode.NONE) {
                    // From the edge: that is Android's, for its bars and for "back".
                    val outside = start.x < edge || start.y < edge || start.x > width - edge || start.y > height - edge
                    mode = if (outside) Mode.IGNORE else if (abs(now.x - start.x) > abs(now.y - start.y)) Mode.SIDE else Mode.UP
                    left = start.x < width / 2
                    return true // the step that started it would make a jump
                }
                when (mode) {
                    Mode.UP -> to.swipeUp(left, dy / height)
                    Mode.SIDE -> to.scrub((now.x - start.x) / width)
                    else -> Unit
                }
                return true
            }
        },
    )

    private val pinch = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            private var total = 1f

            override fun onScaleBegin(d: ScaleGestureDetector): Boolean {
                total = 1f
                return mode == Mode.PINCH
            }

            override fun onScale(d: ScaleGestureDetector): Boolean {
                total *= d.scaleFactor
                if (total > 1.15f || total < 0.87f) {
                    to.pinch(total > 1)
                    total = 1f
                }
                return true
            }
        },
    )

    private fun sideOf(e: MotionEvent) = if (e.x < width / 3f) -1 else if (e.x > width * 2 / 3f) 1 else 0

    private fun again(e: MotionEvent) {
        seriesUntil = e.eventTime + 700
        times++
        to.doubleTap(side, times)
    }

    @SuppressLint("ClickableViewAccessibility") // every gesture has a button that does the same
    override fun onTouch(v: View, e: MotionEvent): Boolean {
        width = v.width.coerceAtLeast(1)
        height = v.height.coerceAtLeast(1)
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> mode = Mode.NONE
            MotionEvent.ACTION_POINTER_DOWN -> if (!to.locked) {
                finish(false)
                mode = Mode.PINCH
            }
        }
        if (!to.locked) pinch.onTouchEvent(e)
        if (mode != Mode.PINCH || e.actionMasked == MotionEvent.ACTION_POINTER_DOWN) taps.onTouchEvent(e)
        when (e.actionMasked) {
            MotionEvent.ACTION_UP -> finish(true)
            MotionEvent.ACTION_CANCEL -> finish(false)
        }
        return true
    }

    private fun finish(commit: Boolean) {
        val was = mode
        mode = Mode.NONE
        if (was == Mode.SIDE) to.scrubEnd(commit)
        if (was == Mode.HOLD) to.holdEnd()
    }
}
