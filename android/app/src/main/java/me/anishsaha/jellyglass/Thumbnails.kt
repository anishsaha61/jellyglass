package me.anishsaha.jellyglass

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.LruCache
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceUtil
import androidx.media3.datasource.DataSpec
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Pictures for scrubbing ("trickplay"): the server keeps them as sheets of many. Loads one sheet at
 * a time, through the player's own connections, and only while somebody scrubs.
 */
@OptIn(UnstableApi::class)
class Thumbnails(private val from: JSONObject, private val sources: DataSource.Factory) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val interval = from.getInt("intervalMs")
    private val columns = from.getInt("columns")
    private val rows = from.getInt("rows")
    private val count = from.getInt("count")
    private val failed = mutableSetOf<Int>()

    /** Whole sheets, two bytes per pixel: the usual 3200 x 1800 takes 11 MB. */
    private val sheets = LruCache<Int, Bitmap>(2)

    @Volatile private var wanted = -1

    /** Calls back on the main thread, at once if the sheet is there. Older questions are dropped. */
    fun at(ms: Long, show: (Bitmap?) -> Unit) {
        val n = (ms / interval).toInt().coerceIn(0, count - 1)
        val sheet = n / (columns * rows)
        wanted = n
        sheets.get(sheet)?.let { return show(cut(it, n)) }
        if (sheet in failed) return show(null)
        worker.execute {
            if (wanted / (columns * rows) != sheet || sheets.get(sheet) != null) {
                main.post { if (wanted == n) show(sheets.get(sheet)?.let { cut(it, n) }) }
                return@execute
            }
            val loaded = load(sheet)
            main.post {
                if (loaded == null) failed += sheet else sheets.put(sheet, loaded)
                if (wanted == n) show(loaded?.let { cut(it, n) })
            }
        }
    }

    private fun load(sheet: Int): Bitmap? {
        val source = sources.createDataSource()
        return try {
            source.open(DataSpec(Uri.parse("${from.getString("urlStart")}$sheet${from.getString("urlEnd")}")))
            val bytes = DataSourceUtil.readToEnd(source)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.RGB_565 })
        } catch (e: IOException) {
            Log.w("Jellyglass", "thumbnails: ${e.javaClass.simpleName}")
            null
        } finally {
            DataSourceUtil.closeQuietly(source)
        }
    }

    private fun cut(sheet: Bitmap, n: Int): Bitmap? {
        val (w, h) = sheet.width / columns to sheet.height / rows
        val i = n % (columns * rows)
        val (x, y) = i % columns * w to i / columns * h
        return if (w == 0 || h == 0) null else Bitmap.createBitmap(sheet, x, y, w, h)
    }

    fun release() {
        worker.shutdownNow()
        main.removeCallbacksAndMessages(null)
    }
}
