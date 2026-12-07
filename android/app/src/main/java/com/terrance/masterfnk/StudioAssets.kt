package com.terrance.masterfnk

import android.content.Context
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream

/**
 * Serves the bundled web studio (assets/web, built from dist-web) with correct MIME types
 * for ES modules, WASM and ONNX models. The service worker is not served: assets are already
 * local, and a cached shell would go stale across app updates.
 */
class StudioAssets(context: Context) : WebViewAssetLoader.PathHandler {
    companion object {
        val ISOLATION = mapOf(
            "Cross-Origin-Opener-Policy" to "same-origin",
            "Cross-Origin-Embedder-Policy" to "require-corp",
            "Cross-Origin-Resource-Policy" to "same-origin",
        )
    }

    private val assets = WebViewAssetLoader.AssetsPathHandler(context)

    override fun handle(path: String): WebResourceResponse? {
        val clean = path.substringBefore('?').substringBefore('#').trimStart('/')
        val file = if (clean.isEmpty() || clean.endsWith("/")) clean + "index.html" else clean
        if (file == "sw.js") return notFound()
        val response = assets.handle("web/$file") ?: return notFound()
        if (response.data == null) return notFound()
        mime(file)?.let { response.mimeType = it }
        // Cross-origin isolation unlocks SharedArrayBuffer, so the on-device models run on
        // several CPU threads. Everything is same-origin, so nothing else is affected.
        response.responseHeaders = (response.responseHeaders ?: emptyMap()) + ISOLATION
        return response
    }

    private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun mime(file: String): String? = when (file.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html"
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "wasm" -> "application/wasm"
        "onnx" -> "application/octet-stream"
        "json" -> "application/json"
        "webmanifest" -> "application/manifest+json"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "svg" -> "image/svg+xml"
        else -> null
    }
}
