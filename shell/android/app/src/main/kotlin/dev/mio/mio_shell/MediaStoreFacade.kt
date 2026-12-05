package dev.mio.mio_shell

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import java.io.File
import java.util.UUID

/** A failure the Dart side maps to a stable symbolic code. */
class MediaStoreException(val code: String, message: String) : Exception(message)

/**
 * The MediaStore half of `files`.
 *
 * Android has no folder an app may freely write to (scoped storage), but it does
 * let an app insert its own rows into the shared collections without any
 * dangerous permission on API 29+. That is what `downloads` and `pictures` map
 * to: rows under `<Downloads|Pictures>/<app>`, owned by this package, so the
 * query below only ever sees files the app created itself.
 */
class MediaStoreFacade(private val context: Context) {
    private val resolver get() = context.contentResolver

    fun list(collection: String, subpath: String?): List<Map<String, Any?>> {
        ensureSupported()
        val prefix = prefixFor(collection, subpath)
        val projection = arrayOf(
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.DATE_MODIFIED,
        )
        val rows = mutableListOf<Map<String, Any?>>()
        resolver.query(
            baseUri(collection),
            projection,
            "${MediaStore.MediaColumns.RELATIVE_PATH} LIKE ?",
            arrayOf("$prefix%"),
            "${MediaStore.MediaColumns.DISPLAY_NAME} ASC",
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val name = cursor.getString(0) ?: continue
                rows.add(
                    mapOf(
                        "name" to name,
                        "uri" to "${baseUri(collection)}/$name",
                        "size" to cursor.getLong(1),
                        "mimeType" to cursor.getString(2),
                        "modified" to cursor.getLong(3) * 1000L,
                    ),
                )
            }
        }
        return rows
    }

    fun export(collection: String, name: String, cacheDir: String): String {
        ensureSupported()
        val uri = findUri(collection, name)
            ?: throw MediaStoreException("FS_NOT_FOUND", "Not in the collection: $name")
        val target = File(cacheDir, "export-${UUID.randomUUID()}-${File(name).name}")
        target.parentFile?.mkdirs()
        resolver.openInputStream(uri)?.use { input ->
            target.outputStream().use { output -> input.copyTo(output, 64 * 1024) }
        } ?: throw MediaStoreException("FS_ERROR", "Could not read $name")
        return target.absolutePath
    }

    fun insert(
        collection: String,
        name: String,
        sourcePath: String,
        mimeType: String?,
    ): Map<String, Any?> {
        ensureSupported()
        val source = File(sourcePath)
        if (!source.isFile) {
            throw MediaStoreException("FS_NOT_FOUND", "Staged upload is missing")
        }
        val (directory, fileName) = splitName(name)
        val relative = prefixFor(collection, directory).trimEnd('/')
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType ?: guessMime(fileName))
            put(MediaStore.MediaColumns.RELATIVE_PATH, relative)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(baseUri(collection), values)
            ?: throw MediaStoreException("FS_ERROR", "MediaStore refused the insert")
        try {
            resolver.openOutputStream(uri)?.use { output ->
                source.inputStream().use { input -> input.copyTo(output, 64 * 1024) }
            } ?: throw MediaStoreException("FS_ERROR", "Could not open the new row")
            resolver.update(
                uri,
                ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                null,
                null,
            )
        } catch (error: Exception) {
            // A pending row that never became visible would leak; drop it.
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
        return mapOf(
            "name" to fileName,
            "uri" to uri.toString(),
            "size" to source.length(),
            "mimeType" to (mimeType ?: guessMime(fileName)),
        )
    }

    fun stat(collection: String, name: String): Map<String, Any?>? {
        ensureSupported()
        val (directory, fileName) = splitName(name)
        val prefix = prefixFor(collection, directory)
        resolver.query(
            baseUri(collection),
            arrayOf(
                MediaStore.MediaColumns.SIZE,
                MediaStore.MediaColumns.MIME_TYPE,
                MediaStore.MediaColumns.DATE_MODIFIED,
            ),
            "${MediaStore.MediaColumns.RELATIVE_PATH} LIKE ? AND " +
                "${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
            arrayOf("$prefix%", fileName),
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                return mapOf(
                    "name" to fileName,
                    "uri" to "${baseUri(collection)}/$fileName",
                    "size" to cursor.getLong(0),
                    "mimeType" to cursor.getString(1),
                    "modified" to cursor.getLong(2) * 1000L,
                )
            }
        }
        return null
    }

    fun remove(collection: String, name: String): Boolean {
        ensureSupported()
        val uri = findUri(collection, name) ?: return false
        return resolver.delete(uri, null, null) > 0
    }

    private fun findUri(collection: String, name: String): Uri? {
        val (directory, fileName) = splitName(name)
        val prefix = prefixFor(collection, directory)
        resolver.query(
            baseUri(collection),
            arrayOf(MediaStore.MediaColumns._ID),
            "${MediaStore.MediaColumns.RELATIVE_PATH} LIKE ? AND " +
                "${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
            arrayOf("$prefix%", fileName),
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                return Uri.withAppendedPath(baseUri(collection), cursor.getLong(0).toString())
            }
        }
        return null
    }

    private fun ensureSupported() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            throw MediaStoreException(
                "UNSUPPORTED",
                "Media collections need Android 10 (API 29) or newer",
            )
        }
    }

    private fun baseUri(collection: String): Uri = when (collection) {
        "pictures" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        "downloads" -> MediaStore.Downloads.EXTERNAL_CONTENT_URI
        else -> throw MediaStoreException("UNKNOWN_LOCATION", "Unknown collection: $collection")
    }

    private fun prefixFor(collection: String, subpath: String?): String {
        val base = when (collection) {
            "pictures" -> Environment.DIRECTORY_PICTURES
            "downloads" -> Environment.DIRECTORY_DOWNLOADS
            else -> throw MediaStoreException("UNKNOWN_LOCATION", "Unknown collection: $collection")
        }
        val parts = mutableListOf(base, appFolder())
        if (!subpath.isNullOrBlank() && subpath != ".") {
            parts.addAll(subpath.trim('/').split('/'))
        }
        return parts.joinToString("/") + "/"
    }

    /** A stable folder name: the app label, sanitised, with a package fallback. */
    private fun appFolder(): String {
        val label = runCatching {
            context.applicationInfo.loadLabel(context.packageManager).toString()
        }.getOrNull()
        val sanitised = label
            ?.replace(Regex("[^A-Za-z0-9 _.-]"), "")
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        return sanitised ?: context.packageName.substringAfterLast('.')
    }

    /** Splits `dir/name.ext` into a relative directory and a file name. */
    private fun splitName(name: String): Pair<String, String> {
        val trimmed = name.trim('/')
        if (trimmed.isEmpty()) {
            throw MediaStoreException("BAD_REQUEST", "A file name is required")
        }
        val index = trimmed.lastIndexOf('/')
        return if (index < 0) {
            "" to trimmed
        } else {
            trimmed.substring(0, index) to trimmed.substring(index + 1)
        }
    }

    private fun guessMime(fileName: String): String {
        val extension = fileName.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(extension)
            ?: "application/octet-stream"
    }
}
