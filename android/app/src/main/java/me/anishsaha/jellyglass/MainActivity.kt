package me.anishsaha.jellyglass

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.lang.ref.WeakReference

/** A window for Rust to draw in. Holds no state of its own. */
class MainActivity : ComponentActivity() {
    private lateinit var view: RustView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val clear = SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(clear, clear)
        if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
        view = RustView(this)
        setContentView(view)
        ViewCompat.setOnApplyWindowInsetsListener(view) { _, all ->
            val bars = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = all.getInsets(WindowInsetsCompat.Type.ime()).bottom
            Native.insets(bars.top, bars.bottom, keyboard, bars.left, bars.right)
            all
        }
        onBackPressedDispatcher.addCallback(this) { Native.back() }
        Bridge.activity = WeakReference(this)
        SelfUpdate.opened(this)
        view.requestFocus()
    }

    fun keyboard(kind: Int, restart: Boolean) = view.keyboard(kind, restart)
}

private class RustView(context: Context) : SurfaceView(context), SurfaceHolder.Callback {
    private val imm = context.getSystemService(InputMethodManager::class.java)
    private var field = -1
    private var input: RustInput? = null

    init {
        holder.addCallback(this)
        isFocusable = true
        isFocusableInTouchMode = true
    }

    // ---- surface

    override fun surfaceCreated(holder: SurfaceHolder) = Unit

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        Native.surfaceChanged(holder.surface, width, height, resources.displayMetrics.density)
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) = Native.surfaceDestroyed()

    /**
     * The display's fastest rate while something is being moved, otherwise Android's choice. Never
     * its rate of the moment: a display that rests at 60 Hz would be held there.
     */
    private fun fast(on: Boolean) {
        if (Build.VERSION.SDK_INT < 30 || !holder.surface.isValid) return
        val screen = display ?: return
        val now = screen.mode
        val rates = screen.supportedModes.filter { it.physicalWidth == now.physicalWidth && it.physicalHeight == now.physicalHeight }
        val best = rates.maxOfOrNull { it.refreshRate } ?: return
        holder.surface.setFrameRate(if (on) best else 0f, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT)
    }

    private val rest = Runnable { fast(false) }

    // ---- touch: one finger

    /** Sees every position between two frames, with its time. */
    private var tracker: VelocityTracker? = null
    private val fastest = ViewConfiguration.get(context).scaledMaximumFlingVelocity.toFloat()

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        val t = tracker ?: VelocityTracker.obtain().also { tracker = it }
        if (e.actionMasked == MotionEvent.ACTION_DOWN) t.clear()
        t.addMovement(e)
        val action = when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> 0
            MotionEvent.ACTION_MOVE -> 1
            MotionEvent.ACTION_UP -> 2
            MotionEvent.ACTION_CANCEL -> 3
            else -> return true
        }
        if (action == 2) t.computeCurrentVelocity(1000, fastest)
        Native.touch(action, e.x, e.y, if (action == 2) t.xVelocity else 0f, if (action == 2) t.yVelocity else 0f)
        if (action == 0) {
            removeCallbacks(rest)
            fast(true)
        } else if (action >= 2) {
            t.recycle()
            tracker = null
            postDelayed(rest, 3500) // the longest fling is over
        }
        return true
    }

    // ---- keyboard

    /** [kind]: -1 none, 0 plain, 1 address, 2 password, 3 search. */
    fun keyboard(kind: Int, restart: Boolean) {
        field = kind
        // Android lets the old connection finish its composition after the focus has moved in Rust.
        // That text is already in the old field and must not be typed into the new one.
        if (restart || kind < 0) input?.detached = true
        if (kind < 0) {
            imm.hideSoftInputFromWindow(windowToken, 0)
            return
        }
        requestFocus()
        if (restart) imm.restartInput(this)
        imm.showSoftInput(this, 0)
    }

    override fun onCheckIsTextEditor() = field >= 0

    override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
        if (field < 0) return null
        info.inputType = InputType.TYPE_CLASS_TEXT or when (field) {
            1 -> InputType.TYPE_TEXT_VARIATION_URI
            2 -> InputType.TYPE_TEXT_VARIATION_PASSWORD
            0 -> InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            else -> InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        info.imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_EXTRACT_UI or when (field) {
            1 -> EditorInfo.IME_ACTION_GO
            2 -> EditorInfo.IME_ACTION_DONE
            0 -> EditorInfo.IME_ACTION_NEXT
            else -> EditorInfo.IME_ACTION_SEARCH
        }
        info.initialSelStart = 0
        info.initialSelEnd = 0
        input?.detached = true
        return RustInput(this).also { input = it }
    }

    /** Hardware keys, and soft keyboards that send keys instead of text. */
    override fun onKeyDown(code: Int, e: KeyEvent): Boolean {
        when (code) {
            KeyEvent.KEYCODE_DEL -> Native.key(0)
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> Native.key(1)
            KeyEvent.KEYCODE_DPAD_LEFT -> Native.key(2)
            KeyEvent.KEYCODE_DPAD_RIGHT -> Native.key(3)
            else -> {
                val c = e.unicodeChar
                if (field < 0 || c == 0 || c and android.view.KeyCharacterMap.COMBINING_ACCENT != 0) return super.onKeyDown(code, e)
                Native.text(0, String(Character.toChars(c)))
            }
        }
        return true
    }
}

/**
 * Passes the keyboard's edits on to Rust. The base class keeps its own copy of what was typed since
 * the field got focus, because keyboards ask for the text around the cursor.
 */
private class RustInput(view: RustView) : BaseInputConnection(view, true) {
    /** Belongs to a field that no longer has the focus. */
    var detached = false

    private fun composing(): String {
        val e = editable ?: return ""
        val (a, b) = getComposingSpanStart(e) to getComposingSpanEnd(e)
        return if (a in 0..<b) e.substring(a, b) else ""
    }

    override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
        if (!detached) Native.text(0, text.toString())
        return super.commitText(text, newCursorPosition)
    }

    override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
        if (!detached) Native.text(1, text.toString())
        return super.setComposingText(text, newCursorPosition)
    }

    override fun finishComposingText(): Boolean {
        composing().takeIf { it.isNotEmpty() && !detached }?.let { Native.text(0, it) }
        return super.finishComposingText()
    }

    /** Take back text that Rust considers final, if it ends at the cursor. */
    override fun setComposingRegion(start: Int, end: Int): Boolean {
        val e = editable ?: return false
        if (detached || composing().isNotEmpty() || start !in 0..<end || end != e.length) return false
        val text = e.substring(start, end)
        Native.deleteText(text.codePointCount(0, text.length), 0)
        Native.text(1, text)
        return super.setComposingRegion(start, end)
    }

    override fun deleteSurroundingText(before: Int, after: Int): Boolean {
        if (!detached) Native.deleteText(before, after)
        return super.deleteSurroundingText(before, after)
    }

    override fun sendKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_DEL && event.action == KeyEvent.ACTION_DOWN) {
            super.deleteSurroundingText(1, 0)
        }
        return super.sendKeyEvent(event)
    }

    override fun performEditorAction(action: Int): Boolean {
        if (detached) return true
        finishComposingText()
        Native.key(1)
        return true
    }
}
