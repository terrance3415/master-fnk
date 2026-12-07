package com.terrance.masterfnk

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Size
import android.webkit.WebResourceResponse
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FileInputStream
import java.io.FilterInputStream
import java.io.InputStream

/**
 * Read-only access to the phone's videos for the studio's Gallery screen and gallery-wide
 * "Group similar". Everything is served locally at https://appassets.androidplatform.net/gallery/…
 * and never leaves the phone (the app has no INTERNET permission).
 */
class GalleryStore(private val context: Context) {

    /** Permissions to request on this Android version. */
    fun permissions(): Array<String> = when {
        Build.VERSION.SDK_INT >= 34 -> arrayOf(Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_VIDEO)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    /** "full", "partial" (Android 14+ "Select photos and videos"), or "denied". */
    fun status(): String {
        fun has(permission: String) = ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
        return when {
            Build.VERSION.SDK_INT >= 33 && has(Manifest.permission.READ_MEDIA_VIDEO) -> "full"
            Build.VERSION.SDK_INT < 33 && has(Manifest.permission.READ_EXTERNAL_STORAGE) -> "full"
            Build.VERSION.SDK_INT >= 34 && has(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) -> "partial"
            else -> "denied"
        }
    }

    private fun collection(): Uri =
        if (Build.VERSION.SDK_INT >= 29) MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
        else MediaStore.Video.Media.EXTERNAL_CONTENT_URI

    private fun uriFor(id: Long): Uri = ContentUris.withAppendedId(collection(), id)

    /** Every video this app may see (all, or only the user's selection under partial access), newest first. */
    fun listJson(): String {
        val out = JSONArray()
        if (status() == "denied") return out.toString()
        val projection = mutableListOf(
            MediaStore.Video.Media._ID,
            MediaStore.Video.Media.DISPLAY_NAME,
            MediaStore.Video.Media.DURATION,
            MediaStore.Video.Media.SIZE,
            MediaStore.Video.Media.DATE_MODIFIED,
            MediaStore.Video.Media.DATE_TAKEN,
            MediaStore.Video.Media.MIME_TYPE,
            MediaStore.Video.Media.WIDTH,
            MediaStore.Video.Media.HEIGHT,
            MediaStore.Video.Media.BUCKET_DISPLAY_NAME,
        ).toTypedArray()
        context.contentResolver.query(collection(), projection, null, null, "${MediaStore.Video.Media.DATE_MODIFIED} DESC")?.use { c ->
            val id = c.getColumnIndexOrThrow(MediaStore.Video.Media._ID)
            val name = c.getColumnIndexOrThrow(MediaStore.Video.Media.DISPLAY_NAME)
            val duration = c.getColumnIndexOrThrow(MediaStore.Video.Media.DURATION)
            val size = c.getColumnIndexOrThrow(MediaStore.Video.Media.SIZE)
            val modified = c.getColumnIndexOrThrow(MediaStore.Video.Media.DATE_MODIFIED)
            val taken = c.getColumnIndexOrThrow(MediaStore.Video.Media.DATE_TAKEN)
            val mime = c.getColumnIndexOrThrow(MediaStore.Video.Media.MIME_TYPE)
            val width = c.getColumnIndexOrThrow(MediaStore.Video.Media.WIDTH)
            val height = c.getColumnIndexOrThrow(MediaStore.Video.Media.HEIGHT)
            val bucket = c.getColumnIndexOrThrow(MediaStore.Video.Media.BUCKET_DISPLAY_NAME)
            while (c.moveToNext()) {
                val size0 = c.getLong(size)
                if (size0 <= 0) continue
                out.put(
                    JSONObject()
                        .put("id", c.getLong(id))
                        .put("name", c.getString(name) ?: "video.mp4")
                        .put("duration", c.getLong(duration))
                        .put("size", size0)
                        .put("modified", c.getLong(modified))
                        .put("taken", if (c.isNull(taken)) 0 else c.getLong(taken))
                        .put("mime", c.getString(mime) ?: "video/mp4")
                        .put("width", c.getInt(width))
                        .put("height", c.getInt(height))
                        .put("bucket", c.getString(bucket) ?: ""),
                )
            }
        }
        return out.toString()
    }

    /**
     * /gallery/<id>/thumb → JPEG thumbnail. /gallery/<id>/video → the video bytes,
     * with HTTP Range support so <video> can seek without loading the whole file.
     */
    fun serve(path: String, range: String?): WebResourceResponse {
        val parts = path.trim('/').split('/')
        val id = parts.getOrNull(1)?.toLongOrNull() ?: return status(404)
        if (status() == "denied") return status(403)
        return try {
            val response = when (parts.getOrNull(2)) {
                "thumb" -> thumb(id)
                "video" -> video(id, range)
                else -> status(404)
            }
            response.responseHeaders = (response.responseHeaders ?: emptyMap()) + StudioAssets.ISOLATION
            response
        } catch (_: SecurityException) {
            status(403)
        } catch (_: Exception) {
            status(404)
        }
    }

    @Suppress("DEPRECATION")
    private fun thumb(id: Long): WebResourceResponse {
        val bitmap: Bitmap = if (Build.VERSION.SDK_INT >= 29) {
            context.contentResolver.loadThumbnail(uriFor(id), Size(320, 320), null)
        } else {
            MediaStore.Video.Thumbnails.getThumbnail(context.contentResolver, id, MediaStore.Video.Thumbnails.MINI_KIND, null)
                ?: return status(404)
        }
        val bytes = ByteArrayOutputStream().use { out ->
            bitmap.compress(Bitmap.CompressFormat.JPEG, 80, out)
            out.toByteArray()
        }
        return WebResourceResponse("image/jpeg", null, 200, "OK", mapOf("Cache-Control" to "private, max-age=600"), ByteArrayInputStream(bytes))
    }

    private fun video(id: Long, range: String?): WebResourceResponse {
        val uri = uriFor(id)
        val mime = context.contentResolver.getType(uri) ?: "video/mp4"
        val afd = context.contentResolver.openAssetFileDescriptor(uri, "r") ?: return status(404)
        val total = afd.length.takeIf { it >= 0 } ?: afd.parcelFileDescriptor.statSize
        val stream = FileInputStream(afd.fileDescriptor)
        val match = range?.let { Regex("bytes=(\\d*)-(\\d*)").find(it) }
        if (match == null || total <= 0) {
            val headers = mapOf("Accept-Ranges" to "bytes", "Content-Length" to total.toString())
            return WebResourceResponse(mime, null, 200, "OK", headers, Closing(stream, afd, Long.MAX_VALUE))
        }
        val (a, b) = match.destructured
        var start = a.toLongOrNull() ?: 0L
        var end = b.toLongOrNull() ?: (total - 1)
        if (a.isEmpty() && b.isNotEmpty()) { // suffix range: last N bytes
            start = (total - (b.toLongOrNull() ?: 0L)).coerceAtLeast(0)
            end = total - 1
        }
        end = end.coerceAtMost(total - 1)
        if (start > end) {
            stream.close(); afd.close()
            return WebResourceResponse(mime, null, 416, "Range Not Satisfiable", mapOf("Content-Range" to "bytes */$total"), ByteArrayInputStream(ByteArray(0)))
        }
        stream.channel.position(afd.startOffset + start)
        val length = end - start + 1
        val headers = mapOf(
            "Accept-Ranges" to "bytes",
            "Content-Range" to "bytes $start-$end/$total",
            "Content-Length" to length.toString(),
        )
        return WebResourceResponse(mime, null, 206, "Partial Content", headers, Closing(stream, afd, length))
    }

    private fun status(code: Int) = WebResourceResponse(
        "text/plain", "utf-8", code, if (code == 403) "Forbidden" else "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)),
    )

    /** Limits a stream to [limit] bytes and closes the file descriptor with it. */
    private class Closing(input: InputStream, private val owner: AutoCloseable, private var limit: Long) : FilterInputStream(input) {
        override fun read(): Int {
            if (limit <= 0) return -1
            val value = super.read()
            if (value >= 0) limit--
            return value
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (limit <= 0) return -1
            val n = super.read(b, off, minOf(len.toLong(), limit).toInt())
            if (n > 0) limit -= n
            return n
        }

        override fun close() {
            try { super.close() } finally { owner.close() }
        }
    }
}
