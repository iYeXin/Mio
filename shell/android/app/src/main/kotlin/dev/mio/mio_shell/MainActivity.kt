package dev.mio.mio_shell

import android.Manifest
import android.app.UiModeManager
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.graphics.Color
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Environment
import android.os.Build
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.window.OnBackInvokedDispatcher
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import cl.puntito.simple_pip_mode.PipCallbackHelperActivityWrapper
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : PipCallbackHelperActivityWrapper() {
    private val executor = Executors.newSingleThreadExecutor()
    private lateinit var channel: MethodChannel
    private lateinit var pipExitChannel: MethodChannel

    private var pendingStorage: MethodChannel.Result? = null
    private var pendingTree: MethodChannel.Result? = null
    private var pendingStorageType: String = "images"

    /**
     * Permission requests waiting for the system dialog, in call order.
     *
     * Android shows one permission dialog at a time; without a queue a second
     * request either steals the callback or is silently dropped.
     */
    private val permissionQueue = ArrayDeque<Pair<String, MethodChannel.Result>>()
    private var permissionRequestInFlight = false

    private var insetsWatcherInstalled = false
    private var lastReportedBars: Map<String, Any?>? = null
    private var desiredStatusIcons: String? = null
    private var desiredNavigationIcons: String? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        channel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "mio/runtime",
        )
        // The app fills the window; pages decide whether to respect safe areas
        // (the shell exposes insets via `platform.insets` and CSS variables).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility =
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT

        // Toggling decor-fits does not re-dispatch window insets on its own.
        // Without this request Flutter's viewPadding stays zero until some other
        // event (for example the IME) triggers an insets pass, which made
        // `platform.insets()` report zeros during startup.
        window.decorView.post { window.decorView.requestApplyInsets() }
        // Report bar visibility changes (the user can swipe a hidden bar back
        // in) to Dart, which forwards them as `app.systemBars`.
        window.decorView.post { installInsetsWatcher() }

        // PiP entry/configuration is handled by simple_pip_mode. Android has no
        // reliable "exit PiP" primitive, so bring the singleTop activity back
        // to the front to expand it; this channel is the only Mio-side hook.
        pipExitChannel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "mio/pip",
        )
        pipExitChannel.setMethodCallHandler { call, result ->
            when (call.method) {
                "exit" -> {
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
                        !isInPictureInPictureMode
                    ) {
                        result.success(false)
                    } else {
                        try {
                            startActivity(
                                Intent(this, MainActivity::class.java).apply {
                                    addFlags(
                                        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                                            Intent.FLAG_ACTIVITY_SINGLE_TOP,
                                    )
                                },
                            )
                            result.success(true)
                        } catch (error: Exception) {
                            result.error("pip_exit_failed", error.message, null)
                        }
                    }
                }
                else -> result.notImplemented()
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
            ) { handleBack() }
        }

        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "getLaunchConfig" -> {
                    val config = mutableMapOf<String, Any?>(
                        "devUrl" to intent?.getStringExtra("mio.devUrl"),
                        "appId" to intent?.getStringExtra("mio.appId"),
                        "appName" to intent?.getStringExtra("mio.appName"),
                        "appVersion" to intent?.getStringExtra("mio.appVersion"),
                        "windowWidth" to intent?.getIntExtra("mio.windowWidth", 0),
                        "windowHeight" to intent?.getIntExtra("mio.windowHeight", 0),
                    )
                    intent?.getStringExtra("mio.appConfig")?.let { encoded ->
                        try {
                            val json = JSONObject(
                                String(Base64.decode(encoded, Base64.NO_WRAP), Charsets.UTF_8),
                            )
                            config["appId"] = json.optString("id", null)
                            config["appName"] = json.optString("name", null)
                            config["appVersion"] = json.optString("version", null)
                            config["windowWidth"] = json.optInt("width", 0)
                            config["windowHeight"] = json.optInt("height", 0)
                        } catch (_: Exception) {
                            // Keep the individual extras as a fallback.
                        }
                    }
                    result.success(config)
                }

                "copyAsset" -> {
                    val asset = call.argument<String>("asset")
                    val dest = call.argument<String>("dest")
                    if (asset == null || dest == null) {
                        result.error("bad_args", "asset and dest are required", null)
                        return@setMethodCallHandler
                    }
                    executor.execute {
                        try {
                            val output = File(dest)
                            // The CLI writes the archive hash next to the asset.
                            // Reuse the extracted copy only when it matches that
                            // hash; versionName is not enough because a rebuild
                            // can change the content without changing the version.
                            val expected = try {
                                assets.open("mio/app.asar.sha256").bufferedReader().use {
                                    it.readText().trim()
                                }
                            } catch (_: Exception) {
                                ""
                            }
                            val marker = File("$dest.sha256")
                            val cached = expected.isNotEmpty() &&
                                output.isFile &&
                                output.length() > 0 &&
                                runCatching { marker.readText().trim() }.getOrNull() == expected
                            if (!cached) {
                                output.parentFile?.mkdirs()
                                assets.open(asset).use { input ->
                                    output.outputStream().use { stream ->
                                        input.copyTo(stream, 64 * 1024)
                                    }
                                }
                                if (expected.isNotEmpty()) marker.writeText(expected)
                            }
                            runOnUiThread { result.success(dest) }
                        } catch (error: Exception) {
                            runOnUiThread {
                                result.error("asset_copy_failed", error.message, null)
                            }
                        }
                    }
                }

                "setKeepScreenOn" -> {
                    val enabled = call.argument<Boolean>("enabled") ?: false
                    runOnUiThread {
                        if (enabled) {
                            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                        } else {
                            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                        }
                    }
                    result.success(null)
                }

                "setOrientation" -> {
                    val value = when (call.argument<String>("mode")) {
                        "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                        "landscape" -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
                        else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                    }
                    runOnUiThread { requestedOrientation = value }
                    result.success(null)
                }

                // -------------------------------------------------- permissions
                "permissions.status" -> {
                    val name = call.argument<String>("name") ?: ""
                    result.success(mapOf("state" to permissionState(name)))
                }

                "permissions.request" -> {
                    val name = call.argument<String>("name")
                    if (name == null) {
                        result.error("bad_args", "name is required", null)
                        return@setMethodCallHandler
                    }
                    val state = permissionState(name)
                    if (state == "granted" || state == "notApplicable" ||
                        state == "permanentlyDenied"
                    ) {
                        // Nothing to ask: answer immediately instead of opening
                        // a dialog the system would dismiss on its own.
                        result.success(mapOf("state" to state))
                    } else {
                        permissionQueue.addLast(name to result)
                        startNextPermissionRequest()
                    }
                }

                "permissions.openSettings" -> {
                    try {
                        val intent = Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", packageName, null),
                        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        startActivity(intent)
                        result.success(null)
                    } catch (error: Exception) {
                        result.error("settings_failed", error.message, null)
                    }
                }

                // -------------------------------------------- theme and bars
                "applyTheme" -> {
                    val theme = call.argument<String>("theme") ?: "system"
                    result.success(mapOf("theme" to theme, "applied" to applyTheme(theme)))
                }

                "systemBars" -> result.success(systemBarsState())

                "setSystemBars" -> {
                    val statusMode = call.argument<String>("statusBar")
                    val navigationMode = call.argument<String>("navigationBar")
                    val statusIcons = call.argument<String>("statusBarIcons")
                    val navIcons = call.argument<String>("navigationBarIcons")
                    val statusColor = call.argument<String>("statusBarColor")
                    val navColor = call.argument<String>("navigationBarColor")
                    runOnUiThread {
                        try {
                            applyBarModes(statusMode, navigationMode)
                            applyIconAppearance(statusIcons, navIcons)
                            applyBarColors(statusColor, navColor)
                            result.success(barsState(statusMode, navigationMode))
                        } catch (error: Exception) {
                            result.error("system_bars_failed", error.message, null)
                        }
                    }
                }
                // ------------------------------------------ foreground service
                "foreground.start" -> {
                    val title = call.argument<String>("title") ?: "Mio"
                    val text = call.argument<String>("text") ?: "Running"
                    val type = call.argument<String>("type") ?: "dataSync"
                    try {
                        MioForegroundService.start(this, title, text, type)
                        // This means the system accepted the start request; the
                        // service publishes its real state once startForeground succeeds.
                        result.success(mapOf("running" to true, "requested" to true))
                    } catch (error: Exception) {
                        MioForegroundService.running = false
                        result.error("foreground_failed", error.message, null)
                    }
                }

                "foreground.stop" -> {
                    MioForegroundService.stop(this)
                    MioForegroundService.running = false
                    result.success(mapOf("running" to false))
                }

                "foreground.isRunning" -> {
                    result.success(mapOf("running" to MioForegroundService.isRunning(this)))
                }

                // ------------------------------------------------------- storage
                "storage.status" -> {
                    val type = call.argument<String>("type") ?: "images"
                    result.success(storageStatus(type))
                }

                "storage.request" -> requestStorage(call, result)

                // --------------------------------------------------------- media
                "media.saveImage" -> saveImageToGallery(call, result)

                // -------------------------------------------------------- files
                "files.mediaStore.list", "files.mediaStore.export",
                "files.mediaStore.insert", "files.mediaStore.stat",
                "files.mediaStore.remove" -> handleMediaStore(call, result)

                "files.saf.request" -> requestDocuments(result)
                "files.saf.hasGrant" -> result.success(SafFacade(applicationContext).hasGrant())
                "files.saf.treeUri" -> result.success(SafFacade(applicationContext).treeUriString())
                "files.saf.list", "files.saf.export", "files.saf.insert",
                "files.saf.stat", "files.saf.remove" -> handleSaf(call, result)

                else -> result.notImplemented()
            }
        }

    }

    /**
     * Forced light/dark through the application night mode (Android 12+).
     *
     * Older versions have no per-app switch outside AppCompat, so the shell
     * only themes its own chrome there; the page keeps the system brightness.
     */
    private fun applyTheme(theme: String): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        val manager = getSystemService(UiModeManager::class.java) ?: return false
        val mode = when (theme) {
            "light" -> UiModeManager.MODE_NIGHT_NO
            "dark" -> UiModeManager.MODE_NIGHT_YES
            else -> UiModeManager.MODE_NIGHT_AUTO
        }
        manager.setApplicationNightMode(mode)
        return true
    }

    private fun applyBarModes(status: String?, navigation: String?) {
        applyBarMode(status, navigationBars = false)
        applyBarMode(navigation, navigationBars = true)
    }

    /**
     * `visible` shows the bar; `hidden` hides it and a swipe brings it back for
     * good; `immersive` hides it and a swipe only peeks.
     */
    private fun applyBarMode(mode: String?, navigationBars: Boolean) {
        if (mode == null) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val controller = window.insetsController ?: return
            val type = if (navigationBars) {
                WindowInsets.Type.navigationBars()
            } else {
                WindowInsets.Type.statusBars()
            }
            when (mode) {
                "visible" -> controller.show(type)
                "immersive" -> {
                    controller.systemBarsBehavior =
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    controller.hide(type)
                }
                else -> {
                    controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_DEFAULT
                    controller.hide(type)
                }
            }
            return
        }
        @Suppress("DEPRECATION")
        var flags = window.decorView.systemUiVisibility
        @Suppress("DEPRECATION")
        val hide = if (navigationBars) {
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
        } else {
            View.SYSTEM_UI_FLAG_FULLSCREEN
        }
        @Suppress("DEPRECATION")
        val immersive = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        flags = when (mode) {
            "visible" -> flags and hide.inv() and immersive.inv()
            "immersive" -> flags or hide or immersive
            else -> (flags or hide) and immersive.inv()
        }
        window.decorView.systemUiVisibility = flags
    }

    /** `light` is light icons for a dark background, `dark` is the inverse. */
    private fun applyIconAppearance(statusIcons: String?, navIcons: String?) {
        if (statusIcons != null) desiredStatusIcons = statusIcons
        if (navIcons != null) desiredNavigationIcons = navIcons
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val controller = window.insetsController ?: return
            val lightStatus = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            val lightNavigation = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            var appearance = controller.systemBarsAppearance and (lightStatus or lightNavigation)
            if (statusIcons == "dark") {
                appearance = appearance or lightStatus
            } else if (statusIcons == "light") {
                appearance = appearance and lightStatus.inv()
            }
            if (navIcons == "dark") {
                appearance = appearance or lightNavigation
            } else if (navIcons == "light") {
                appearance = appearance and lightNavigation.inv()
            }
            controller.setSystemBarsAppearance(appearance, lightStatus or lightNavigation)
            return
        }
        @Suppress("DEPRECATION")
        var flags = window.decorView.systemUiVisibility
        if (statusIcons != null) {
            flags = if (statusIcons == "dark") {
                flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
            } else {
                flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv()
            }
        }
        if (navIcons != null) {
            flags = if (navIcons == "dark") {
                flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            } else {
                flags and View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv()
            }
        }
        window.decorView.systemUiVisibility = flags
    }

    /** Android 15+ ignores bar colours; the page paints that area instead. */
    private fun applyBarColors(status: String?, navigation: String?) {
        if (Build.VERSION.SDK_INT >= 35) return
        @Suppress("DEPRECATION")
        if (status != null) window.statusBarColor = Color.parseColor(status)
        @Suppress("DEPRECATION")
        if (navigation != null) window.navigationBarColor = Color.parseColor(navigation)
    }

    private fun systemBarsState(
        insets: WindowInsets? = window.decorView.rootWindowInsets,
    ): Map<String, Any?> {
        val statusVisible = statusBarVisible(insets)
        val navigationVisible = navigationBarVisible(insets)
        return mapOf(
            "statusBar" to mapOf(
                "visible" to statusVisible,
                "mode" to barMode(statusVisible, navigationBars = false),
                "icons" to currentIcons(navigationBars = false),
            ),
            "navigationBar" to mapOf(
                "visible" to navigationVisible,
                "mode" to barMode(navigationVisible, navigationBars = true),
                "icons" to currentIcons(navigationBars = true),
            ),
            "colors" to (Build.VERSION.SDK_INT < 35),
            // Kept from the 0.2.5 result shape: icon contrast is always applied.
            "icons" to (Build.VERSION.SDK_INT < Build.VERSION_CODES.R ||
                window.insetsController != null),
        )
    }

    private fun statusBarVisible(insets: WindowInsets?): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return insets?.isVisible(WindowInsets.Type.statusBars()) ?: true
        }
        @Suppress("DEPRECATION")
        return (window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_FULLSCREEN) == 0
    }

    private fun navigationBarVisible(insets: WindowInsets?): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return insets?.isVisible(WindowInsets.Type.navigationBars()) ?: true
        }
        @Suppress("DEPRECATION")
        return (window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0
    }

    private fun barMode(visible: Boolean, navigationBars: Boolean): String {
        if (visible) return "visible"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val behavior = window.insetsController?.systemBarsBehavior
            return if (behavior == WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE) {
                "immersive"
            } else {
                "hidden"
            }
        }
        @Suppress("DEPRECATION")
        val flags = window.decorView.systemUiVisibility
        @Suppress("DEPRECATION")
        val immersive = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        return if (flags and immersive != 0) "immersive" else "hidden"
    }

    private fun currentIcons(navigationBars: Boolean): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val appearance = window.insetsController?.systemBarsAppearance ?: 0
            val bit = if (navigationBars) {
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            } else {
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            }
            return if (appearance and bit != 0) "dark" else "light"
        }
        @Suppress("DEPRECATION")
        val flags = window.decorView.systemUiVisibility
        val bit = if (navigationBars) {
            View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        } else {
            View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        }
        return if (flags and bit != 0) "dark" else "light"
    }

    /**
     * State after a change.
     *
     * Insets only report a freshly hidden bar on the next dispatch, so the bars
     * this call touched are reported from the request itself; everything else
     * comes from the window.
     */
    private fun barsState(statusMode: String?, navigationMode: String?): Map<String, Any?> {
        val state = systemBarsState().toMutableMap()
        if (statusMode != null) {
            state["statusBar"] = mapOf(
                "visible" to (statusMode == "visible"),
                "mode" to statusMode,
                "icons" to currentIcons(navigationBars = false),
            )
        }
        if (navigationMode != null) {
            state["navigationBar"] = mapOf(
                "visible" to (navigationMode == "visible"),
                "mode" to navigationMode,
                "icons" to currentIcons(navigationBars = true),
            )
        }
        return state
    }

    /**
     * Watches the decor view for inset changes, so a bar the user swiped back
     * in is reported to the page.
     *
     * The listener forwards to `onApplyWindowInsets`, which is DecorView's own
     * implementation: it still dispatches the insets to the content, so Flutter
     * keeps its padding.
     */
    private fun installInsetsWatcher() {
        if (insetsWatcherInstalled) return
        insetsWatcherInstalled = true
        val decor = window.decorView
        decor.setOnApplyWindowInsetsListener { view, insets ->
            reportSystemBars(insets)
            view.onApplyWindowInsets(insets)
        }
        // Produce one dispatch even when nothing changes by itself, so the page
        // gets the initial state.
        decor.post { decor.requestApplyInsets() }
    }

    private fun reportSystemBars(insets: WindowInsets) {
        // Some ROMs drop the icon appearance when a bar is hidden; put the
        // page's choice back once the bar is visible again.
        applyIconAppearance(
            desiredStatusIcons.takeIf { statusBarVisible(insets) },
            desiredNavigationIcons.takeIf { navigationBarVisible(insets) },
        )
        val state = systemBarsState(insets)
        if (state == lastReportedBars) return
        lastReportedBars = state
        channel.invokeMethod("systemBarsChanged", state)
    }

    /// Back is decided in Dart (page handler, history, double-press exit);
    /// native only finishes the activity when Dart reports it is not handled.
    private fun handleBack() {
        channel.invokeMethod("backPressed", null, object : MethodChannel.Result {
            override fun success(result: Any?) {
                if (result != true) finish()
            }

            override fun error(code: String, message: String?, details: Any?) {
                finish()
            }

            override fun notImplemented() {
                finish()
            }
        })
    }

    // Android 15+ uses predictive back and never calls onBackPressed().
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        handleBack()
    }


    private fun storagePermissions(type: String): Array<String> {
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                if (type == "video") arrayOf(Manifest.permission.READ_MEDIA_VIDEO)
                else arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
            else -> arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE,
            )
        }
    }

    /**
     * Read access for one media type.
     *
     * API 33 split the old storage permission into per-type ones; asking for
     * images when the caller wanted video reported the wrong answer.
     */
    private fun requestDocuments(result: MethodChannel.Result) {
        if (pendingTree != null) {
            result.error("BUSY", "A folder picker is already open", null)
            return
        }
        pendingTree = result
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
            )
        }
        startActivityForResult(intent, REQUEST_DOCUMENTS_TREE)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQUEST_DOCUMENTS_TREE) {
            val pending = pendingTree
            pendingTree = null
            val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
            if (uri == null) {
                pending?.success(null)
                return
            }
            try {
                val facade = SafFacade(applicationContext)
                facade.accept(uri)
                pending?.success(facade.info())
            } catch (error: Exception) {
                pending?.error("FS_ERROR", error.message ?: "Could not keep the grant", null)
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    private fun handleSaf(call: MethodCall, result: MethodChannel.Result) {
        executor.execute {
            try {
                val facade = SafFacade(applicationContext)
                val value: Any? = when (call.method) {
                    "files.saf.list" -> facade.list(call.argument<String>("subpath"))
                    "files.saf.export" -> facade.export(
                        call.argument<String>("name") ?: "",
                        call.argument<String>("cacheDir") ?: cacheDir.absolutePath,
                    )
                    "files.saf.insert" -> facade.insert(
                        call.argument<String>("name") ?: "",
                        call.argument<String>("sourcePath") ?: "",
                        call.argument<String>("mimeType"),
                    )
                    "files.saf.stat" -> facade.stat(call.argument<String>("name") ?: "")
                    else -> facade.remove(call.argument<String>("name") ?: "")
                }
                runOnUiThread { result.success(value) }
            } catch (error: SafException) {
                runOnUiThread { result.error(error.code, error.message, null) }
            } catch (error: Exception) {
                runOnUiThread {
                    result.error("FS_ERROR", error.message ?: "SAF failed", null)
                }
            }
        }
    }


    /**
     * MediaStore work runs off the main thread: inserting a file copies its
     * bytes into the collection and can take a while for large documents.
     */
    private fun handleMediaStore(call: MethodCall, result: MethodChannel.Result) {
        val collection = call.argument<String>("collection")
        if (collection == null) {
            result.error("BAD_REQUEST", "collection is required", null)
            return
        }
        executor.execute {
            try {
                val facade = MediaStoreFacade(applicationContext)
                val value: Any? = when (call.method) {
                    "files.mediaStore.list" -> facade.list(
                        collection,
                        call.argument<String>("subpath"),
                    )
                    "files.mediaStore.export" -> facade.export(
                        collection,
                        call.argument<String>("name") ?: "",
                        call.argument<String>("cacheDir") ?: cacheDir.absolutePath,
                    )
                    "files.mediaStore.insert" -> facade.insert(
                        collection,
                        call.argument<String>("name") ?: "",
                        call.argument<String>("sourcePath") ?: "",
                        call.argument<String>("mimeType"),
                    )
                    "files.mediaStore.stat" -> facade.stat(
                        collection,
                        call.argument<String>("name") ?: "",
                    )
                    else -> facade.remove(
                        collection,
                        call.argument<String>("name") ?: "",
                    )
                }
                runOnUiThread { result.success(value) }
            } catch (error: MediaStoreException) {
                runOnUiThread { result.error(error.code, error.message, null) }
            } catch (error: Exception) {
                runOnUiThread {
                    result.error("FS_ERROR", error.message ?: "MediaStore failed", null)
                }
            }
        }
    }
    private fun storageStatus(type: String): Map<String, Any?> {
        val permissions = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                arrayOf(
                    if (type == "video") Manifest.permission.READ_MEDIA_VIDEO
                    else Manifest.permission.READ_MEDIA_IMAGES,
                )
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        val granted = permissions.all {
            checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
        }
        return mapOf(
            "granted" to granted,
            "scoped" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q),
        )
    }

    private fun requestStorage(call: MethodCall, result: MethodChannel.Result) {
        val type = call.argument<String>("type") ?: "images"
        val missing = storagePermissions(type).filter {
            checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            result.success(storageStatus(type))
            return
        }
        pendingStorage = result
        pendingStorageType = type
        requestPermissions(missing.toTypedArray(), REQUEST_STORAGE)
    }

    /**
     * Copies a sandbox image into the system gallery.
     *
     * The MIME type comes from the caller when it knows better (a picker does),
     * otherwise from the file extension; `DISPLAY_NAME` keeps the source name,
     * extension included, so the gallery shows the real format.
     */
    private fun saveImageToGallery(call: MethodCall, result: MethodChannel.Result) {
        val source = call.argument<String>("path")
        if (source == null) {
            result.error("bad_args", "path is required", null)
            return
        }
        val album = (call.argument<String>("album") ?: "Mio")
            .replace(Regex("[^A-Za-z0-9._ -]"), "_")
        val requestedMime = call.argument<String>("mimeType")
        executor.execute {
            // A pending MediaStore row is invisible but still owns the file name;
            // remember it so a failed copy can delete its own orphan.
            var pending: Uri? = null
            try {
                val file = File(source)
                if (!file.exists()) throw IllegalArgumentException("file not found: $source")
                val mime = resolveMimeType(requestedMime, file)
                val name = "${System.currentTimeMillis()}-" +
                    file.name.replace(Regex("[^A-Za-z0-9._-]"), "_")

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                        put(MediaStore.MediaColumns.MIME_TYPE, mime)
                        put(MediaStore.MediaColumns.RELATIVE_PATH, "Pictures/$album")
                        put(MediaStore.MediaColumns.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        values,
                    ) ?: throw IllegalStateException("MediaStore refused the insert")
                    pending = uri
                    contentResolver.openOutputStream(uri)?.use { output ->
                        file.inputStream().use { input -> input.copyTo(output) }
                    } ?: throw IllegalStateException("cannot open $uri")
                    contentResolver.update(
                        uri,
                        ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                        null,
                        null,
                    )
                    pending = null // published, no longer an orphan candidate
                    runOnUiThread {
                        result.success(
                            mapOf("uri" to uri.toString(), "name" to name, "album" to album),
                        )
                    }
                    return@execute
                }

                if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
                    PackageManager.PERMISSION_GRANTED
                ) {
                    runOnUiThread {
                        result.error(
                            "storage_denied",
                            "WRITE_EXTERNAL_STORAGE is not granted",
                            null,
                        )
                    }
                    return@execute
                }
                val directory = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                    album,
                )
                directory.mkdirs()
                val target = File(directory, name)
                file.inputStream().use { input ->
                    target.outputStream().use { output -> input.copyTo(output) }
                }
                MediaScannerConnection.scanFile(this, arrayOf(target.absolutePath), null, null)
                runOnUiThread {
                    result.success(
                        mapOf(
                            "uri" to target.toURI().toString(),
                            "name" to name,
                            "album" to album,
                            "path" to target.absolutePath,
                        ),
                    )
                }
            } catch (error: Exception) {
                pending?.let { uri -> runCatching { contentResolver.delete(uri, null, null) } }
                runOnUiThread { result.error("save_failed", error.message, null) }
            }
        }
    }

    /** An explicit MIME type wins; otherwise the extension decides. */
    private fun resolveMimeType(requested: String?, file: File): String {
        val explicit = requested?.trim().orEmpty()
        if (explicit.isNotEmpty()) return explicit
        return when (file.extension.lowercase()) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "bmp" -> "image/bmp"
            "heic", "heif" -> "image/heic"
            "avif" -> "image/avif"
            "svg" -> "image/svg+xml"
            else -> "application/octet-stream"
        }
    }

    // ------------------------------------------------------------- permissions

    /**
     * Runtime permissions behind one capability name.
     *
     * Version-aware on purpose: the page asks for "video", not for whichever
     * permission Android happened to require in this release.
     */
    private fun permissionNames(name: String): Array<String> = when (name) {
        "notifications" ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                arrayOf(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                emptyArray()
            }
        "microphone" -> arrayOf(Manifest.permission.RECORD_AUDIO)
        "media.images" ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
            } else {
                arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
            }
        "media.video" ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                arrayOf(Manifest.permission.READ_MEDIA_VIDEO)
            } else {
                arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
            }
        // Scoped storage made the write permission unnecessary from API 29.
        "media.save" ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                emptyArray()
            } else {
                arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        else -> emptyArray()
    }

    private fun permissionGranted(permission: String): Boolean =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** Permissions the merged APK manifest really declares. */
    private val requestedPermissions: Set<String> by lazy {
        packageManager.getPackageInfo(packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions?.toSet() ?: emptySet()
    }

    private fun permissionDeclared(permissions: Array<String>): Boolean =
        permissions.all { it in requestedPermissions }

    private fun permissionPrefs() =
        getSharedPreferences("mio.permissions", MODE_PRIVATE)

    /**
     * A previous request produced "don't ask again". `status` can now report
     * `permanentlyDenied` across page reloads and process restarts without
     * guessing that every never-asked permission is permanent.
     */
    private fun permissionWasPermanentlyDenied(name: String): Boolean =
        permissionPrefs().getBoolean("permanentlyDenied.$name", false)

    private fun rememberPermissionOutcome(name: String, state: String) {
        val prefs = permissionPrefs()
        if (state == "permanentlyDenied") {
            prefs.edit().putBoolean("permanentlyDenied.$name", true).apply()
        } else if (state == "granted" || state == "limited" || state == "denied") {
            prefs.edit().remove("permanentlyDenied.$name").apply()
        }
    }

    /**
     * Android 14+ can grant selected photos/videos through the system picker.
     * READ_MEDIA_IMAGES/VIDEO is then denied while
     * READ_MEDIA_VISUAL_USER_SELECTED is granted: report the partial grant
     * instead of claiming the user denied access altogether.
     */
    private fun isLimitedMediaAccess(name: String, permissions: Array<String>): Boolean {
        if (name != "media.images" && name != "media.video") return false
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return false
        if (permissions.all { permissionGranted(it) }) return false
        return permissionGranted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
    }

    /**
     * Current state without asking.
     */
    private fun permissionState(name: String): String {
        if (name !in PERMISSION_NAMES) return "notApplicable"
        val permissions = permissionNames(name)
        if (permissions.isEmpty()) return "granted"
        if (!permissionDeclared(permissions)) return "notApplicable"
        val missing = permissions.filterNot { permissionGranted(it) }
        if (missing.isEmpty()) {
            rememberPermissionOutcome(name, "granted")
            return "granted"
        }
        if (isLimitedMediaAccess(name, permissions)) {
            rememberPermissionOutcome(name, "limited")
            return "limited"
        }
        if (permissionWasPermanentlyDenied(name) &&
            missing.all { !shouldShowRequestPermissionRationale(it) }
        ) {
            return "permanentlyDenied"
        }
        return "denied"
    }

    /**
     * State right after the dialog closed.
     *
     * Android does not expose "don't ask again"; the signal is the system
     * refusing to show the dialog, which is what
     * `shouldShowRequestPermissionRationale` reports as false while the
     * permission is still denied.
     */
    private fun permissionStateAfterRequest(name: String): String {
        val permissions = permissionNames(name)
        if (permissions.isEmpty()) return "granted"
        if (!permissionDeclared(permissions)) return "notApplicable"
        val missing = permissions.filterNot { permissionGranted(it) }
        if (missing.isEmpty()) return "granted"
        if (isLimitedMediaAccess(name, permissions)) return "limited"
        return if (missing.all { !shouldShowRequestPermissionRationale(it) }) {
            "permanentlyDenied"
        } else {
            "denied"
        }
    }

    private fun startNextPermissionRequest() {
        if (permissionRequestInFlight) return
        val head = permissionQueue.firstOrNull() ?: return
        val state = permissionState(head.first)
        if (state != "denied" && state != "limited") {
            // Already granted, permanently denied, pruned from the manifest,
            // or not a runtime permission: answer without another dialog.
            permissionQueue.removeFirst()
            head.second.success(mapOf("state" to state))
            startNextPermissionRequest()
            return
        }
        val missing = permissionNames(head.first).filterNot { permissionGranted(it) }
        permissionRequestInFlight = true
        try {
            requestPermissions(missing.toTypedArray(), REQUEST_PERMISSION)
        } catch (error: Exception) {
            permissionRequestInFlight = false
            permissionQueue.removeFirst()
            head.second.error(
                "request_failed",
                error.message ?: "Could not show the permission dialog",
                null,
            )
            startNextPermissionRequest()
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_PERMISSION) {
            permissionRequestInFlight = false
            val head = permissionQueue.removeFirstOrNull()
            if (head != null) {
                val state = permissionStateAfterRequest(head.first)
                rememberPermissionOutcome(head.first, state)
                head.second.success(mapOf("state" to state))
                startNextPermissionRequest()
            }
            return
        }
        if (requestCode == REQUEST_STORAGE) {
            val pending = pendingStorage
            val type = pendingStorageType
            pendingStorage = null
            pendingStorageType = "images"
            pending?.success(storageStatus(type))
        }
    }

    override fun onDestroy() {
        // A MethodChannel result cannot survive the Activity. Fail queued
        // requests instead of leaving page Promises pending forever.
        permissionRequestInFlight = false
        while (permissionQueue.isNotEmpty()) {
            val pending = permissionQueue.removeFirst()
            try {
                pending.second.error(
                    "activity_destroyed",
                    "The Activity was destroyed before the permission request finished",
                    null,
                )
            } catch (_: Exception) {
                // The engine may already be detached.
            }
        }
        executor.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val REQUEST_DOCUMENTS_TREE = 4711
        private const val REQUEST_STORAGE = 7003
        private const val REQUEST_PERMISSION = 7004

        /** Names the permission broker accepts; anything else is notApplicable. */
        private val PERMISSION_NAMES =
            setOf(
                "notifications",
                "microphone",
                "media.images",
                "media.video",
                "media.save",
            )
    }
}
