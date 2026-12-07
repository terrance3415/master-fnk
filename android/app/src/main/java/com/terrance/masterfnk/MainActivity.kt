package com.terrance.masterfnk

import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * The full Master FNK studio (import, enhance, edit, stitch, export, vault, v17 UI),
 * served offline from APK assets at https://appassets.androidplatform.net/.
 * Nothing is fetched from the network; the app has no INTERNET permission.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingExport: Export? = null
    private lateinit var gallery: GalleryStore

    private val askGallery = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val status = gallery.status()
        web.evaluateJavascript("window.__fnkGallery && window.__fnkGallery(${JSONObject.quote(status)})", null)
    }

    private val pickOneMedia = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        deliver(listOfNotNull(uri))
    }
    private val pickManyMedia = registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
        deliver(uris)
    }
    private val openOne = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        deliver(listOfNotNull(uri))
    }
    private val openMany = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        deliver(uris)
    }
    private val saveAs = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val export = pendingExport
        pendingExport = null
        val dest = result.data?.data
        if (export == null) return@registerForActivityResult
        if (dest == null) {
            export.file.delete()
            return@registerForActivityResult
        }
        try {
            contentResolver.openOutputStream(dest)?.use { out -> export.file.inputStream().use { it.copyTo(out) } }
            toast("Saved ${export.name}")
        } catch (error: Throwable) {
            toast("Could not save: ${error.message ?: "unknown error"}")
        } finally {
            export.file.delete()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        sweepExports()
        gallery = GalleryStore(this)
        web = WebView(this)
        web.setBackgroundColor(0xFF130D19.toInt())
        setContentView(web)
        Insets.pad(web)

        val loader = WebViewAssetLoader.Builder()
            .setDomain(HOST)
            .addPathHandler("/", StudioAssets(this))
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true // localStorage + IndexedDB (vault, drafts, films)
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(false)
            setSupportZoom(false)
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(web.settings, false)
        }
        web.addJavascriptInterface(Bridge(), "FnkAndroid")
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, SHIM, setOf(ORIGIN))
        }

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val scheme = request.url.scheme
                if ((scheme == "http" || scheme == "https") && request.url.host != HOST) return blocked()
                val path = request.url.path.orEmpty()
                if (path.startsWith("/gallery/")) {
                    val range = request.requestHeaders.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value
                    return gallery.serve(path, range)
                }
                return loader.shouldInterceptRequest(request.url)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                request.url.host != HOST // stay inside the bundled studio

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                    view.evaluateJavascript(SHIM, null)
                }
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                launchPicker(params)
                return true
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        if (web.url == null) web.loadUrl("$ORIGIN/index.html")
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        web.destroy()
        super.onDestroy()
    }

    /** System Photo Picker for photos/videos (no storage permission), document picker for anything else. */
    private fun launchPicker(params: WebChromeClient.FileChooserParams) {
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val visualOnly = types.isNotEmpty() && types.all { it.startsWith("image/") || it.startsWith("video/") }
        try {
            if (visualOnly) {
                val images = types.any { it.startsWith("image/") }
                val videos = types.any { it.startsWith("video/") }
                val kind = when {
                    images && videos -> ActivityResultContracts.PickVisualMedia.ImageAndVideo
                    videos -> ActivityResultContracts.PickVisualMedia.VideoOnly
                    else -> ActivityResultContracts.PickVisualMedia.ImageOnly
                }
                val request = PickVisualMediaRequest(kind)
                if (multiple) pickManyMedia.launch(request) else pickOneMedia.launch(request)
            } else {
                val mimes = types.filter { it.contains('/') }.ifEmpty { listOf("*/*") }.toTypedArray()
                if (multiple) openMany.launch(mimes) else openOne.launch(mimes)
            }
        } catch (error: Throwable) {
            deliver(emptyList())
            toast("No file picker is available on this phone.")
        }
    }

    private fun deliver(uris: List<Uri>) {
        val callback = fileCallback ?: return
        fileCallback = null
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private class Export(val name: String, val mime: String, val file: File)

    /** Receives finished films, captions and .nenc files from the page (see SHIM). Runs on the JS bridge thread. */
    private inner class Bridge {
        private val next = AtomicInteger(1)
        private val open = ConcurrentHashMap<Int, Pair<Export, FileOutputStream>>()

        @JavascriptInterface
        fun begin(name: String, mime: String): Int {
            val id = next.getAndIncrement()
            val safe = name.replace(Regex("[^A-Za-z0-9._ -]"), "_").take(80).ifBlank { "film.mp4" }
            val dir = File(cacheDir, "exports").apply { mkdirs() }
            val file = File(dir, "$id-$safe")
            open[id] = Export(safe, mime.ifBlank { guessMime(safe) }, file) to FileOutputStream(file)
            return id
        }

        @JavascriptInterface
        fun chunk(id: Int, base64: String) {
            val entry = open[id] ?: return
            entry.second.write(Base64.decode(base64, Base64.DEFAULT))
        }

        @JavascriptInterface
        fun finish(id: Int) {
            val (export, stream) = open.remove(id) ?: return
            stream.close()
            runOnUiThread { if (!isDestroyed) offer(export) }
        }

        @JavascriptInterface
        fun fail(id: Int) {
            open.remove(id)?.let { (export, stream) ->
                stream.close()
                export.file.delete()
            }
        }

        /** "full", "partial" or "denied". */
        @JavascriptInterface
        fun galleryStatus(): String = gallery.status()

        /** Shows the system video-access prompt; the answer arrives via window.__fnkGallery(status). */
        @JavascriptInterface
        fun galleryRequest() {
            runOnUiThread { if (!isDestroyed) askGallery.launch(gallery.permissions()) }
        }

        /** JSON array of {id,name,duration,size,modified,taken,mime,width,height,bucket}. */
        @JavascriptInterface
        fun galleryList(): String = gallery.listJson()

        /** Keeps the screen on during long renders, gallery scans and imports. */
        @JavascriptInterface
        fun keepAwake(on: Boolean) {
            runOnUiThread {
                if (on) window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }

        @JavascriptInterface
        fun openAppSettings() {
            runOnUiThread {
                startActivity(
                    Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)),
                )
            }
        }

        @JavascriptInterface
        fun openLockedFile() {
            runOnUiThread { startActivity(Intent(this@MainActivity, NencActivity::class.java)) }
        }
    }

    private fun offer(export: Export) {
        val media = export.mime.startsWith("video/") || export.mime.startsWith("image/")
        val builder = MaterialAlertDialogBuilder(this)
            .setTitle(export.name)
            .setMessage(
                if (export.name.endsWith(".nenc")) "Locked file ready. Share it or save a copy."
                else "Ready. Save it to this phone or share it."
            )
            .setNeutralButton("Cancel") { _, _ -> export.file.delete() }
            .setNegativeButton("Share") { _, _ -> share(export) }
        if (media && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            builder.setPositiveButton("Save to Gallery") { _, _ -> saveToGallery(export) }
        } else {
            builder.setPositiveButton("Save as…") { _, _ ->
                pendingExport = export
                saveAs.launch(
                    Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = export.mime
                        putExtra(Intent.EXTRA_TITLE, export.name)
                    },
                )
            }
        }
        builder.setCancelable(false).show()
    }

    /** API 29+: MediaStore insert into Movies/Pictures needs no storage permission. */
    private fun saveToGallery(export: Export) {
        val video = export.mime.startsWith("video/")
        val collection = if (video) {
            MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, export.name)
            put(MediaStore.MediaColumns.MIME_TYPE, export.mime)
            put(
                MediaStore.MediaColumns.RELATIVE_PATH,
                (if (video) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES) + "/Master FNK",
            )
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        Thread {
            var item: Uri? = null
            try {
                item = contentResolver.insert(collection, values) ?: error("Gallery refused the file")
                contentResolver.openOutputStream(item)?.use { out -> export.file.inputStream().use { it.copyTo(out) } }
                contentResolver.update(item, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                runOnUiThread { toast("Saved to Gallery › Master FNK") }
            } catch (error: Throwable) {
                item?.let { contentResolver.delete(it, null, null) }
                runOnUiThread { toast("Could not save: ${error.message ?: "unknown error"}") }
            } finally {
                export.file.delete()
            }
        }.start()
    }

    private fun share(export: Export) {
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", export.file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = export.mime
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(Intent.createChooser(send, "Share ${export.name}"))
        // The cache copy is swept on the next launch so the receiving app can finish reading it.
    }

    private fun sweepExports() {
        File(cacheDir, "exports").listFiles()?.forEach { it.delete() }
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val ORIGIN = "https://$HOST"

        fun guessMime(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
            "mp4" -> "video/mp4"
            "webm" -> "video/webm"
            "vtt" -> "text/vtt"
            "srt" -> "application/x-subrip"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            else -> "application/octet-stream"
        }

        private fun blocked() = WebResourceResponse("text/plain", "utf-8", 403, "Offline", emptyMap(), ByteArrayInputStream(ByteArray(0)))

        /**
         * Runs before the studio's own scripts. Android WebView has no <a download> for blob: URLs
         * and no navigator.share for files, so downloads are streamed to the native side in chunks.
         * Also hides the "install this web app" card, which makes no sense inside the app.
         */
        val SHIM = """
            (function () {
              if (window.__fnkAndroid || !window.FnkAndroid) return;
              window.__fnkAndroid = true;
              try { localStorage.setItem("fnk-install-hide", "1"); } catch (e) {}
              var blobs = new Map();
              var create = URL.createObjectURL.bind(URL);
              URL.createObjectURL = function (obj) {
                var url = create(obj);
                if (obj instanceof Blob) blobs.set(url, obj);
                return url;
              };
              var revoke = URL.revokeObjectURL.bind(URL);
              URL.revokeObjectURL = function (url) { setTimeout(function () { blobs.delete(url); }, 60000); revoke(url); };
              function piece(blob) {
                return new Promise(function (resolve, reject) {
                  var reader = new FileReader();
                  reader.onload = function () { var s = String(reader.result); resolve(s.slice(s.indexOf(",") + 1)); };
                  reader.onerror = function () { reject(reader.error); };
                  reader.readAsDataURL(blob);
                });
              }
              async function save(blob, name) {
                var id = FnkAndroid.begin(name || "film.mp4", blob.type || "");
                try {
                  var size = 768 * 1024;
                  for (var at = 0; at < blob.size; at += size) {
                    FnkAndroid.chunk(id, await piece(blob.slice(at, at + size)));
                  }
                  FnkAndroid.finish(id);
                } catch (e) {
                  FnkAndroid.fail(id);
                  alert("Could not hand the file to Android: " + (e && e.message || e));
                }
              }
              var click = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function () {
                var blob = this.hasAttribute("download") && blobs.get(this.href);
                if (blob) { save(blob, this.getAttribute("download")); return; }
                return click.apply(this, arguments);
              };
              document.addEventListener("click", function (event) {
                var link = event.target && event.target.closest && event.target.closest("a[download]");
                var blob = link && blobs.get(link.href);
                if (!blob) return;
                event.preventDefault();
                save(blob, link.getAttribute("download"));
              }, true);
            })();
        """.trimIndent()
    }
}
