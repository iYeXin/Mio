package dev.mio.mio_shell

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.util.UUID

/** A SAF failure the Dart side maps to a stable symbolic code. */
class SafException(val code: String, message: String) : Exception(message)

/**
 * The `documents` location: a folder tree the user picked once.
 *
 * Android gives an app no path into shared storage, but it can hold a persisted
 * grant on a directory the user chose. The grant survives restarts, so the
 * folder behaves like `downloads`/`pictures` from the page's point of view —
 * a collection addressed by name, not a path.
 */
class SafFacade(private val context: Context) {
    private val resolver get() = context.contentResolver
    private val prefs = context.getSharedPreferences("mio.files", Context.MODE_PRIVATE)

    fun hasGrant(): Boolean = treeUri() != null

    /** The granted tree URI, for restoring the location on startup. */
    fun treeUriString(): String? = treeUri()?.toString()

    fun info(): Map<String, Any?>? {
        val tree = treeUri() ?: return null
        return mapOf(
            "name" to "documents",
            "kind" to "collection",
            "uri" to tree.toString(),
            "readable" to true,
            "writable" to true,
        )
    }

    /** Stores a freshly picked tree and keeps the grant across restarts. */
    fun accept(uri: Uri) {
        resolver.takePersistableUriPermission(
            uri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
        prefs.edit().putString(KEY_TREE, uri.toString()).apply()
    }

    fun list(subpath: String?): List<Map<String, Any?>> {
        val tree = requireTree()
        val parent = documentId(tree, subpath)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent)
        val rows = mutableListOf<Map<String, Any?>>()
        resolver.query(
            children,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0) ?: continue
                rows.add(
                    mapOf(
                        "name" to cursor.getString(1),
                        "uri" to DocumentsContract.buildDocumentUriUsingTree(tree, id).toString(),
                        "size" to cursor.getLong(3),
                        "mimeType" to cursor.getString(2),
                        "modified" to cursor.getLong(4),
                    ),
                )
            }
        }
        return rows
    }

    fun export(name: String, cacheDir: String): String {
        val tree = requireTree()
        val id = documentIdOrNull(tree, name)
            ?: throw SafException("FS_NOT_FOUND", "Not in the granted folder: $name")
        val target = File(cacheDir, "saf-${UUID.randomUUID()}-${name.substringAfterLast('/')}")
        target.parentFile?.mkdirs()
        resolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, id))?.use { input ->
            target.outputStream().use { output -> input.copyTo(output, 64 * 1024) }
        } ?: throw SafException("FS_ERROR", "Could not read $name")
        return target.absolutePath
    }

    fun insert(name: String, sourcePath: String, mimeType: String?): Map<String, Any?> {
        val tree = requireTree()
        val (directory, fileName) = splitName(name)
        val parent = documentId(tree, directory)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent)
        val uri = DocumentsContract.createDocument(
            resolver,
            children,
            mimeType ?: guessMime(fileName),
            fileName,
        ) ?: throw SafException("FS_ERROR", "The provider refused to create $fileName")
        try {
            resolver.openOutputStream(uri)?.use { output ->
                File(sourcePath).inputStream().use { input -> input.copyTo(output, 64 * 1024) }
            } ?: throw SafException("FS_ERROR", "Could not open the new document")
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, uri) }
            throw error
        }
        return mapOf(
            "name" to fileName,
            "uri" to uri.toString(),
            "size" to File(sourcePath).length(),
            "mimeType" to (mimeType ?: guessMime(fileName)),
        )
    }

    fun stat(name: String): Map<String, Any?>? {
        val tree = treeUri() ?: return null
        val id = documentIdOrNull(tree, name) ?: return null
        resolver.query(
            DocumentsContract.buildDocumentUriUsingTree(tree, id),
            arrayOf(
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                return mapOf(
                    "name" to name.substringAfterLast('/'),
                    "uri" to DocumentsContract.buildDocumentUriUsingTree(tree, id).toString(),
                    "size" to cursor.getLong(0),
                    "mimeType" to cursor.getString(1),
                    "modified" to cursor.getLong(2),
                )
            }
        }
        return null
    }

    fun remove(name: String): Boolean {
        val tree = treeUri() ?: return false
        val id = documentIdOrNull(tree, name) ?: return false
        return DocumentsContract.deleteDocument(
            resolver,
            DocumentsContract.buildDocumentUriUsingTree(tree, id),
        )
    }

    private fun requireTree(): Uri =
        treeUri() ?: throw SafException("UNSUPPORTED", "No folder has been granted yet")

    private fun treeUri(): Uri? {
        val stored = prefs.getString(KEY_TREE, null) ?: return null
        val uri = Uri.parse(stored)
        val granted = resolver.persistedUriPermissions.any {
            it.uri == uri && it.isReadPermission
        }
        return if (granted) uri else null
    }

    private fun documentId(tree: Uri, subpath: String?): String {
        if (subpath.isNullOrBlank() || subpath == ".") {
            return DocumentsContract.getTreeDocumentId(tree)
        }
        var id = DocumentsContract.getTreeDocumentId(tree)
        for (segment in subpath.trim('/').split('/')) {
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
            var found: String? = null
            resolver.query(
                children,
                arrayOf(
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                ),
                null,
                null,
                null,
            )?.use { cursor ->
                while (cursor.moveToNext()) {
                    if (cursor.getString(1) == segment) {
                        found = cursor.getString(0)
                        break
                    }
                }
            }
            id = found ?: throw SafException("FS_NOT_FOUND", "No such folder: $segment")
        }
        return id
    }

    private fun documentIdOrNull(tree: Uri, name: String): String? {
        return try {
            documentId(tree, name)
        } catch (_: SafException) {
            null
        }
    }

    private fun splitName(name: String): Pair<String, String> {
        val trimmed = name.trim('/')
        if (trimmed.isEmpty()) {
            throw SafException("BAD_REQUEST", "A file name is required")
        }
        val index = trimmed.lastIndexOf('/')
        return if (index < 0) "" to trimmed else trimmed.substring(0, index) to trimmed.substring(index + 1)
    }

    private fun guessMime(fileName: String): String {
        val extension = fileName.substringAfterLast('.', "").lowercase()
        return android.webkit.MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(extension)
            ?: "application/octet-stream"
    }

    companion object {
        private const val KEY_TREE = "documents.tree"
    }
}
